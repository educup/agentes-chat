import { afterEach, beforeEach, expect, test } from "bun:test";
import { channelTopic } from "@agenteschat/adapters";
import { and, eq, rowsOf, schema, sql } from "@agenteschat/db";
import {
  addRunStep,
  cleanDeletedMessage,
  createFileArtifact,
  insertMessage,
  learnRun,
  listMessages,
  notify,
  recordRunMessageSources,
  recordToolMessageSources,
  transitionRun,
} from "@agenteschat/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

const userId = async (b: ReturnType<typeof browser>) =>
  ((await (await b("/api/app/me")).json()) as { user: { id: string } }).user.id;

test("only readers with deletion rights can delete, leaving one audit record and the thread", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");
  const base = `/api/app/organizations/${orgId}`;
  const post = async (b: typeof owner, json: object) =>
    (await (await b(`${base}/channels/${channelId}/messages`, { json })).json()) as { id: string };
  const root = await post(member, { body: "privatefixture root" });
  const reply = await post(member, { body: "the reply stays", threadId: root.id, replyTo: root.id });
  const agent = await insertMessage(t.db, {
    orgId,
    channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "agent result",
  });
  const remove = (b: typeof owner, id: string) => b(`${base}/messages/${id}`, { method: "DELETE" });
  expect((await remove(outsider, root.id)).status).toBe(403);
  expect((await remove(member, agent.id)).status).toBe(403);
  expect((await remove(owner, agent.id)).status).toBe(200);
  const events: unknown[] = [];
  t.adapters.pubsub.subscribe(channelTopic(channelId), (event) => {
    events.push(event);
  });
  const gone = await remove(member, root.id);
  expect(gone.status).toBe(200);
  const tombstone = await gone.json();
  expect(tombstone).toMatchObject({ id: root.id, body: "", meta: {}, deletedAt: expect.any(String) });
  expect(await (await remove(member, root.id)).json()).toEqual(tombstone);
  const recovered = await (
    await member(`${base}/channels/${channelId}/messages?deletedIds=${root.id},${reply.id}`)
  ).json();
  expect(recovered).toEqual({ messages: [tombstone] });
  expect((await outsider(`${base}/channels/${channelId}/messages?deletedIds=${root.id}`)).status).toBe(403);
  expect(events).toContainEqual(expect.objectContaining({ type: "message.deleted", message: tombstone }));
  const thread = await (await member(`${base}/channels/${channelId}/messages?threadId=${root.id}`)).json();
  expect(thread).toMatchObject({ messages: [tombstone, { id: reply.id, body: "the reply stays", meta: {} }] });
  const details = await member(`${base}/threads/${root.id}`);
  expect(details.status).toBe(200);
  expect(await details.json()).toMatchObject({ id: root.id, rootText: "", replyCount: 1 });
  const threads = await (await member(`${base}/channels/${channelId}/threads`)).json();
  expect(threads).toMatchObject({
    threads: expect.arrayContaining([expect.objectContaining({ id: root.id, rootText: "", replyCount: 1 })]),
  });
  const hidden = await post(member, { body: "legacy hidden row" });
  await t.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, hidden.id));
  const timeline = (await (await member(`${base}/channels/${channelId}/messages`)).json()) as {
    messages: { id: string }[];
  };
  expect(timeline.messages.map((m) => m.id)).not.toContain(hidden.id);
  expect(
    (await listMessages(t.db, await userId(member), orgId, channelId, { threadId: root.id })).map((m) => m.id),
  ).toEqual([reply.id]);
  const audit = await t.db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, "message.deleted"), eq(schema.auditLog.targetId, root.id)));
  expect(audit).toEqual([expect.objectContaining({ actorId: await userId(member), details: { files: 0 } })]);
});

test("deletion strips the quoted Markdown and reindexes the surviving author's words", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const post = async (json: object) =>
    (await (await owner(`${base}/channels/${channelId}/messages`, { json })).json()) as { id: string };
  const quoted = await post({ body: "confidentialquote first\n\nsecond line" });
  const other = await post({ body: "different source" });
  const reply = await post({
    body: "My introduction\n\n> confidentialquote first\n>\n> second line\nMy comment\n\n> different source",
    quotes: [
      { text: "confidentialquote first\n\nsecond line", messageId: quoted.id },
      { text: "different source", messageId: other.id },
    ],
  });
  await t.drain();
  expect((await owner(`${base}/messages/${quoted.id}`, { method: "DELETE" })).status).toBe(200);
  await t.drain();
  const [row] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
  expect(row?.body).toBe("My introduction\n\nMy comment\n\n> different source");
  expect(row?.meta.quotes).toEqual([expect.objectContaining({ text: "different source" })]);
  const [index] = await t.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, reply.id));
  expect(index?.body).toBe(row?.body);
});

test("deletion only removes the recorded occurrence, and legacy matching skips fenced code", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const post = async (json: object) =>
    (await (await owner(`${base}/channels/${channelId}/messages`, { json })).json()) as { id: string };
  const removed = await post({ body: "identical passage" });
  const kept = await post({ body: "identical passage" });
  const twice = await post({
    body: "notes\r\n\r\n   > identical passage\r\n\r\n> identical passage\r\n\r\n```text\r\n> identical passage\r\n```",
    quotes: [
      { text: "identical passage", messageId: removed.id, line: 2 },
      { text: "identical passage", messageId: kept.id, line: 4 },
    ],
  });
  const legacy = await post({ body: "legacy" });
  await t.db
    .update(schema.messages)
    .set({
      body: "```text\r\n> identical passage\r\n```\r\n\r\n   > identical passage\r\nmy words",
      meta: { quotes: [{ text: "identical passage", source: { kind: "message", messageId: removed.id } }] },
    })
    .where(eq(schema.messages.id, legacy.id));
  expect((await owner(`${base}/messages/${removed.id}`, { method: "DELETE" })).status).toBe(200);
  const read = async (id: string) => (await t.db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0];
  expect((await read(twice.id))?.meta.quotes).toMatchObject([{ source: { messageId: kept.id }, line: 3 }]);
  expect((await read(legacy.id))?.body).toBe("```text\n> identical passage\n```\n\nmy words");
  expect((await owner(`${base}/messages/${kept.id}`, { method: "DELETE" })).status).toBe(200);
  expect((await read(twice.id))?.body).toMatch(/notes\s+```text\n> identical passage\n```$/);
});

test("only recorded sources redact ended history and live runs retain their session until they finish", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const send = async (body: string) =>
    (await (await owner(`${base}/channels/${channelId}/messages`, { json: { body } })).json()) as { id: string };
  const first = await send("first removed source");
  const second = await send("second removed source");
  const channel = await owner(`${base}/channels`, { json: { name: "other-context" } });
  expect(channel.status).toBe(201);
  const elsewhere = (await channel.json()) as { id: string };
  const secret = "stored tool content";
  const make = async (fields: Partial<typeof schema.agentRuns.$inferInsert> = {}) => {
    const anchor = await send("another run's trigger");
    const [row] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        channelId: elsewhere.id,
        agentId,
        triggerMessageId: anchor.id,
        threadRootId: anchor.id,
        trigger: "mention",
        hop: 0,
        status: "done",
        transcript: { messages: [secret] },
        brainSessionId: "session",
        ...fields,
      })
      .returning();
    if (!row) throw new Error("expected a run");
    return row;
  };
  const done = await make();
  const active = await make({ status: "running" });
  const unrelated = await make({ channelId });
  const legacy = await make({ channelId, contextMessageIds: null });
  await recordRunMessageSources(t.db, { orgId, runId: done.id }, [first.id, first.id]);
  await t.db.insert(schema.agentScopes).values({ orgId, agentId, scope: "context:read" }).onConflictDoNothing();
  const quoting = (await (
    await owner(`${base}/channels/${channelId}/messages`, {
      json: {
        body: "> second removed source\nA surviving message",
        quotes: [{ text: "second removed source", messageId: second.id, line: 0 }],
      },
    })
  ).json()) as { id: string };
  const toolContext = {
    db: t.db,
    orgId,
    agentId,
    runId: active.id,
    channelId: elsewhere.id,
    threadRootId: active.threadRootId,
    triggerMessageId: active.triggerMessageId,
  };
  const [expanded, conversation] = await Promise.all([
    t.engine.tools.invoke(toolContext, {
      toolUseId: "cross-channel-expand",
      name: "expand",
      input: { item_id: quoting.id },
    }),
    t.engine.tools.invoke(toolContext, {
      toolUseId: "cross-channel-read",
      name: "read_conversation",
      input: { channel: "general", limit: 1 },
    }),
  ]);
  for (const result of [expanded, conversation]) {
    expect(result).toMatchObject({
      type: "result",
      output: {
        content: expect.stringContaining("second removed source"),
        messageSourceIds: expect.arrayContaining([quoting.id, second.id]),
      },
    });
  }
  const detail = await owner(`${base}/runs/${active.id}`);
  expect(detail.status).toBe(200);
  const detailJson = await detail.json();
  expect(detailJson).toMatchObject({
    steps: expect.arrayContaining([
      expect.objectContaining({
        kind: "tool_result",
        data: expect.objectContaining({ toolUseId: "cross-channel-read" }),
      }),
    ]),
  });
  expect(JSON.stringify(detailJson)).not.toContain("messageSourceIds");
  await recordRunMessageSources(t.db, { orgId, runId: legacy.id }, [first.id]);
  await addRunStep(t.db, done, "tool_call", { name: "read_conversation", input: { secret } });
  await addRunStep(t.db, active, "tool_result", { name: "read_conversation", content: secret });
  const [item] = await t.db
    .insert(schema.contextItems)
    .values({
      orgId,
      kind: "fact",
      scopeType: "channel",
      scopeId: channelId,
      content: secret,
      evidence: [done, active].map((r) => ({
        type: "self" as const,
        ref: r.id,
        agentId,
        at: new Date().toISOString(),
      })),
    })
    .returning();
  if (!item) throw new Error("expected an item");
  const read = async (id: string) => (await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  const remove = async (id: string) => {
    expect((await owner(`${base}/messages/${id}`, { method: "DELETE" })).status).toBe(200);
    await cleanDeletedMessage({ db: t.db }, orgId, { id, files: [] });
  };
  await remove(first.id);
  await addRunStep(t.db, done, "tool_result", { name: "read_conversation", content: secret });
  expect(await read(done.id)).toMatchObject({
    status: "done",
    contextMessageIds: [first.id],
    contextRedactedAt: expect.any(Date),
    transcript: null,
    brainSessionId: null,
  });
  expect(await read(unrelated.id)).toMatchObject({ contextRedactedAt: null, brainSessionId: "session" });
  expect(await read(legacy.id)).toMatchObject({
    contextMessageIds: null,
    contextRedactedAt: null,
    transcript: { messages: [secret] },
  });
  expect(await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, item.id))).toHaveLength(1);
  await remove(second.id);
  expect(await read(active.id)).toMatchObject({
    status: "running",
    contextMessageIds: expect.arrayContaining([quoting.id, second.id]),
    contextRedactedAt: null,
    transcript: { messages: [secret] },
    brainSessionId: "session",
  });
  await transitionRun(t.db, active.id, "running", "done");
  expect(await read(active.id)).toMatchObject({
    status: "done",
    contextRedactedAt: expect.any(Date),
    transcript: null,
  });
  const steps = await t.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, done.id));
  expect(steps).toHaveLength(2);
  expect(steps.every((step) => step.data.name === "read_conversation" && step.data.pruned)).toBe(true);
  expect(JSON.stringify(steps)).not.toContain(secret);
  expect(await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, item.id))).toEqual([]);
  expect((await learnRun(t.engine.context, { orgId, runId: done.id })).skipped).toBe("deleted");
});

test("provenance batches the append, caps exact IDs and redacts overflow only in source conversations", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const channel = async (name: string) =>
    (await (await owner(`${base}/channels`, { json: { name } })).json()) as { id: string };
  const source = await channel("read-during-run");
  const unrelated = await channel("unrelated-conversation");
  const personId = await userId(owner);
  const send = (place: string) =>
    insertMessage(t.db, {
      orgId,
      channelId: place,
      author: { type: "person", userId: personId },
      body: "source text",
    });
  const trigger = await send(channelId);
  const omitted = await send(source.id);
  const unseen = await send(unrelated.id);
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      channelId,
      agentId,
      triggerMessageId: trigger.id,
      threadRootId: trigger.id,
      trigger: "mention",
      hop: 0,
      status: "running",
      transcript: { messages: ["prior context"] },
    })
    .returning();
  if (!run) throw new Error("expected a run");
  const ids = rowsOf<{ id: string }>(
    await t.db.execute(sql`
    insert into messages (id, org_id, channel_id, author_type, author_user_id, body)
    select gen_random_uuid(), ${orgId}::uuid, ${channelId}::uuid, 'person', ${personId}, 'history'
    from generate_series(1, 1999) returning id
  `),
  ).map((row) => row.id);
  const ref = { orgId, runId: run.id };
  await recordRunMessageSources(t.db, ref, ids);
  const first = recordToolMessageSources(t.db, ref, [trigger.id, trigger.id]);
  const second = recordToolMessageSources(t.db, ref, [omitted.id]);
  expect(first).toBe(second);
  await Promise.all([first, second]);
  const read = async () => (await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id)))[0];
  expect(await read()).toMatchObject({
    contextMessageIds: [...ids, trigger.id],
    contextOverflowChannels: expect.arrayContaining([channelId, source.id]),
    contextRedactedAt: null,
  });
  await transitionRun(t.db, run.id, "running", "done");
  const remove = async (id: string) => {
    expect((await owner(`${base}/messages/${id}`, { method: "DELETE" })).status).toBe(200);
    await cleanDeletedMessage({ db: t.db }, orgId, { id, files: [] });
  };
  await remove(unseen.id);
  expect((await read())?.contextRedactedAt).toBeNull();
  await remove(omitted.id);
  expect(await read()).toMatchObject({ contextRedactedAt: expect.any(Date), transcript: null });
});

// The embedded database serves one connection, so run the lock regression on PostgreSQL.
test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent step never deadlocks a reply saving the run transcript",
  async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const trigger = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "person", userId: await userId(owner) },
      body: "start the run",
    });
    const [run] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        channelId,
        agentId,
        triggerMessageId: trigger.id,
        threadRootId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("expected a run");
    const replyHasStep = Promise.withResolvers<void>();
    const otherSession = Promise.withResolvers<number>();
    const reply = t.db.transaction(async (tx) => {
      await addRunStep(tx, run, "context", {});
      replyHasStep.resolve();
      const pid = await otherSession.promise;
      // Wait until the other insert is waiting on this transaction, not just queued in JavaScript.
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = rowsOf<{ blocked: boolean }>(
          await tx.execute(sql`select pg_backend_pid() = any(pg_blocking_pids(${pid}::int)) as blocked`),
        );
        if (row?.blocked) {
          await tx
            .update(schema.agentRuns)
            .set({ transcript: { messages: [] } })
            .where(eq(schema.agentRuns.id, run.id));
          return;
        }
        await Bun.sleep(10);
      }
      throw new Error("the concurrent step never reached the run lock");
    });
    const other = t.db.transaction(async (tx) => {
      await replyHasStep.promise;
      const [row] = rowsOf<{ pid: number }>(await tx.execute(sql`select pg_backend_pid() as pid`));
      if (!row) throw new Error("expected a PostgreSQL session");
      otherSession.resolve(row.pid);
      await addRunStep(tx, run, "context", {});
    });
    await Promise.all([reply, other]);
    const steps = await t.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, run.id));
    expect(steps.map((step) => step.seq).sort()).toEqual([1, 2]);
  },
);

test("surviving inbox rows lose labels from a deleted root and late writes cannot restore the excerpt", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const personId = await userId(owner);
  const base = `/api/app/organizations/${orgId}`;
  const post = async (body: string, threadId?: string, quoteSource?: string) =>
    (await (
      await owner(`${base}/channels/${channelId}/messages`, {
        json: {
          body,
          threadId,
          replyTo: threadId,
          ...(quoteSource ? { quotes: [{ text: "private inbox label", messageId: quoteSource }] } : {}),
        },
      })
    ).json()) as {
      id: string;
    };
  const root = await post("private inbox label");
  const reply = await post("a visible reply", root.id);
  const quoting = await post("> private inbox label\nA separate reply", root.id, root.id);
  const quotingRoot = await post("> private inbox label", undefined, root.id);
  const underQuote = await post("reply under the quoting root", quotingRoot.id);
  const deps = { db: t.db, pubsub: t.adapters.pubsub };
  const input = {
    orgId,
    userIds: [personId],
    kind: "mention" as const,
    groupKey: "test-label",
    source: { channelId, threadId: root.id, messageId: reply.id, labelMessageId: root.id, label: "general" },
    latest: { text: "a visible reply" },
  };
  expect((await notify(deps, input))[0]?.source.label).toBe("private inbox label");
  const citingLabel = {
    ...input,
    groupKey: "quoting-root-label",
    source: { ...input.source, threadId: quotingRoot.id, messageId: underQuote.id, labelMessageId: quotingRoot.id },
  };
  const [citingNotice] = await notify(deps, citingLabel);
  expect(citingNotice?.source.label).toBe("private inbox label");
  const taskNotice = {
    ...input,
    kind: "issue_comment" as const,
    groupKey: "task-quote",
    source: { messageId: quoting.id, messageEditedAt: null },
    latest: { text: "private inbox label A separate reply" },
  };
  const [initial] = await notify(deps, taskNotice);
  expect((await owner(`${base}/messages/${root.id}`, { method: "DELETE" })).status).toBe(200);
  const rows = await t.db.select().from(schema.notifications).where(eq(schema.notifications.groupKey, input.groupKey));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.source.label).toBeUndefined();
  expect(rows[0]?.latest.text).toBe("a visible reply");
  const [revisedLabel] = await t.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, citingLabel.groupKey));
  expect(revisedLabel?.id).toBe(citingNotice?.id);
  expect(revisedLabel?.source.label).toBeUndefined();
  expect((await notify(deps, { ...citingLabel, groupKey: "late-quoted-root" }))[0]?.source.label).toBe("general");
  const [survivor] = await t.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, taskNotice.groupKey));
  expect(survivor).toMatchObject({ id: initial?.id, latest: { text: "A separate reply" } });
  expect(await notify(deps, { ...taskNotice, groupKey: "stale-task-quote" })).toEqual([]);
  expect(
    await notify(deps, {
      ...input,
      groupKey: "too-late",
      source: { messageId: root.id },
      latest: { text: "private inbox label" },
    }),
  ).toEqual([]);
  expect((await notify(deps, { ...input, groupKey: "late-reply" }))[0]?.source.label).toBe("general");
});

test("agent attachment references participate in both orders of deletion and sending", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const actor = { type: "person" as const, userId: await userId(owner) };
  const base = `/api/app/organizations/${orgId}`;
  const setup = async (title: string) => {
    const file = await createFileArtifact(t.engine.artifacts, actor, orgId, {
      channelId,
      title,
      name: `${title}.txt`,
      bytes: new TextEncoder().encode("bytes"),
    });
    const post = await owner(`${base}/channels/${channelId}/messages`, { json: { body: "", attachments: [file.id] } });
    expect(post.status).toBe(201);
    return { file, row: (await post.json()) as { id: string } };
  };
  const delivery = (id: string) =>
    insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
      body: "attachment",
      meta: { artifacts: [{ id, version: 1 }] },
    });
  const remove = (id: string) => owner(`${base}/messages/${id}`, { method: "DELETE" });
  const before = await setup("agent sends first");
  await delivery(before.file.id);
  expect((await remove(before.row.id)).status).toBe(200);
  expect((await owner(`${base}/artifacts/${before.file.id}/file`)).status).toBeLessThan(400);
  const after = await setup("deletion commits first");
  expect((await remove(after.row.id)).status).toBe(200);
  await expect(delivery(after.file.id)).rejects.toMatchObject({ code: "message.attachment_not_found" });
});

test("deletion hides downloads and removes source documents before the worker frees only eligible files", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const actor = { type: "person" as const, userId: await userId(owner) };
  const base = `/api/app/organizations/${orgId}`;
  const write = (name: string) =>
    createFileArtifact(t.engine.artifacts, actor, orgId, {
      channelId,
      title: name,
      name,
      bytes: new TextEncoder().encode("fixture bytes"),
    });
  const [exclusive, reused] = [await write("exclusive.txt"), await write("reused.txt")];
  const post = async (body: string, attachments: string[]) =>
    (await (await owner(`${base}/channels/${channelId}/messages`, { json: { body, attachments } })).json()) as {
      id: string;
    };
  const root = await post("uniqueprivacyfixture", [exclusive.id, reused.id]);
  await post("another message", [reused.id]);
  const [item] = await t.db
    .insert(schema.contextItems)
    .values({
      orgId,
      kind: "fact",
      scopeType: "channel",
      scopeId: channelId,
      content: "uniqueprivacyfixture",
      sourceIds: [root.id],
    })
    .returning();
  if (!item) throw new Error("no context item");
  await t.drain();
  const [file] = await t.db
    .select()
    .from(schema.artifactVersions)
    .where(eq(schema.artifactVersions.artifactId, exclusive.id));
  if (!file) throw new Error("no artifact version");
  expect(await t.platformBlobs.get(file.blobKey)).not.toBeNull();
  const erased = await owner(`${base}/messages/${root.id}`, { method: "DELETE" });
  expect(erased.status).toBe(200);
  expect((await owner(`${base}/artifacts/${exclusive.id}/file`)).status).toBe(404);
  expect((await owner(`${base}/artifacts/${reused.id}/file`)).status).toBeLessThan(400);
  expect(await t.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, item.id))).toEqual([]);
  expect(await t.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, root.id))).toEqual(
    [],
  );
  const deleteBlob = t.platformBlobs.delete;
  t.platformBlobs.delete = async () => {
    throw new Error("store unavailable");
  };
  try {
    await expect(
      cleanDeletedMessage({ db: t.db, blobs: t.engine.artifacts.blobs }, orgId, { id: root.id, files: [exclusive.id] }),
    ).rejects.toThrow("store unavailable");
    expect(
      await t.db.select().from(schema.artifactVersions).where(eq(schema.artifactVersions.artifactId, exclusive.id)),
    ).toHaveLength(1);
  } finally {
    t.platformBlobs.delete = deleteBlob;
  }
  await t.drain();
  expect(await t.platformBlobs.get(file.blobKey)).toBeNull();
  expect(
    await t.db.select().from(schema.artifactVersions).where(eq(schema.artifactVersions.artifactId, exclusive.id)),
  ).toEqual([]);
});

test("deleting a range source or reply scrubs the thread marker's derived text", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const post = async (body: string, threadId?: string) =>
    (await (await api(`/channels/${channelId}/messages`, { json: { body, threadId } })).json()) as { id: string };
  const first = await post("original source excerpt");
  const last = await post("another line");
  const range = { channelId, firstMessageId: first.id, lastMessageId: last.id };
  const makeThread = async (title?: string) => {
    const response = await api("/threads", { json: { ...range, title } });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string };
  };
  const thread = await makeThread();
  const manual = await makeThread("independent title");
  const reply = await post("words used in the inferred title", thread.id);
  const [marker] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, thread.id));
  if (!marker?.meta?.threadStart) throw new Error("expected the range marker");
  await t.db
    .update(schema.messages)
    .set({ meta: { ...marker.meta, threadStart: { ...(marker.meta.threadStart as object), title: "inferred reply" } } })
    .where(eq(schema.messages.id, thread.id));
  await t.db
    .update(schema.threads)
    .set({ title: "inferred reply", titleAuto: true })
    .where(eq(schema.threads.rootMessageId, thread.id));
  const readMarker = async (id: string) =>
    (await t.db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0];
  expect((await api(`/messages/${reply.id}`, { method: "DELETE" })).status).toBe(200);
  expect((await readMarker(thread.id))?.meta?.threadStart).not.toHaveProperty("title");
  expect((await readMarker(thread.id))?.body).toBe("original source excerpt");
  expect((await api(`/messages/${first.id}`, { method: "DELETE" })).status).toBe(200);
  expect(await (await api(`/threads/${thread.id}`)).json()).toMatchObject({ title: null, rootText: "" });
  expect((await readMarker(manual.id))?.body).toBe("independent title");
});

test("a DM reader can remove their agent's delivery but an administrator outside the DM cannot", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const base = `/api/app/organizations/${orgId}`;
  const opened = await member(`${base}/dms`, { json: { agentId } });
  expect(opened.status).toBe(200);
  const { channelId } = (await opened.json()) as { channelId: string };
  const delivery = await insertMessage(t.db, {
    orgId,
    channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "a delivery",
  });
  expect((await owner(`${base}/messages/${delivery.id}`, { method: "DELETE" })).status).toBe(403);
  expect((await member(`${base}/messages/${delivery.id}`, { method: "DELETE" })).status).toBe(200);
  const human = await member(`${base}/dms`, { json: { userId: await userId(owner) } });
  expect(human.status).toBe(200);
  const place = (await human.json()) as { channelId: string };
  const visitor = await insertMessage(t.db, {
    orgId,
    channelId: place.channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "an agent's message in a DM between people",
  });
  expect((await member(`${base}/messages/${visitor.id}`, { method: "DELETE" })).status).toBe(403);
});

test("a deleted trigger supplies no content to a waiting run or learning", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const marker = "removedrequestfixture";
  const posted = await owner(`${base}/channels/${channelId}/messages`, { json: { body: `@dev ${marker}` } });
  expect(posted.status).toBe(201);
  const { id } = (await posted.json()) as { id: string };
  const [run] = await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, id));
  if (!run) throw new Error("expected a queued run for the mention");
  expect((await owner(`${base}/messages/${id}`, { method: "DELETE" })).status).toBe(200);
  const calls = t.provider.calls.length;
  await t.drain();
  const [ended] = await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
  expect(ended?.status).not.toBe("canceled");
  expect(ended?.contextMessageIds).not.toContain(id);
  expect((await learnRun(t.engine.context, { orgId, runId: run.id })).skipped).toBe("deleted");
  expect(JSON.stringify(t.provider.calls.slice(calls))).not.toContain(marker);
});
