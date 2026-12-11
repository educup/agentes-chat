import { afterEach, expect, test } from "bun:test";
import { channelTopic } from "@agenteschat/adapters";
import { eq, schema, sql } from "@agenteschat/db";
import {
  CONFIDENTIAL_KEEP_DAYS,
  CONFIDENTIAL_REMOVED_CODE,
  CONFIDENTIAL_REMOVED_TEXT,
  CONFIDENTIAL_STUB,
  continueRun,
  decideApproval,
  ensureThreadSummary,
  messageView,
  pruneConfidential,
  stopError,
} from "../src";
import { closeWorlds } from "./autonomy/harness";
import { CANARY, type VaultWorld, vaultWorld } from "./confidential-fixtures";

// ADR 0190: what the product kept of a confidential thread goes after `CONFIDENTIAL_KEEP_DAYS`: every message of the
// thread, and what its ended runs kept. The rows stay, and nothing outside such a thread is touched.

afterEach(closeWorlds);

const DAY_MS = 86_400_000;
/** What a person pasted in the thread's root, and wrote under it. */
const ROOT = "quokkaplan";
const REPLY = "ibexnote";

const READ = { name: "vault_read_record", input: { id: "r1" } };
const typed = (what: string) => `${what} ${CANARY}`;

/**
 * A thread whose run read the record, showed a block and a poll, asked for an approval that was given, asked a
 * question, and was stopped; a person's reply under it; and beside it a thread with no confidential result. Then a
 * later run of the thread that a person stopped (`stopped`), and one stopped the same way in the plain thread
 * (`twin`): "Continuar" takes either.
 */
async function scenario() {
  const w: VaultWorld = await vaultWorld({
    agents: ["kai", "mira"],
    changeAsks: true,
    setup: { blockTools: true },
    script: {
      mira: [{ text: "The plain thread says plainwords." }],
      kai: ({ n }) => {
        if (n === 1) return { calls: [READ] };
        if (n === 2)
          return {
            text: typed("I read it:"),
            calls: [
              {
                name: "show_block",
                input: {
                  title: typed("block"),
                  spec: { parts: [{ type: "stat", label: typed("label"), value: "1" }] },
                },
              },
              { name: "start_poll", input: { question: typed("poll"), options: [typed("yes"), typed("no")] } },
              {
                name: "vault_change_record",
                input: {
                  id: "r1",
                  note: typed("note"),
                  why: typed("the customer asked for this change in their own words, which were"),
                },
              },
            ],
          };
        if (n === 3)
          return {
            calls: [
              {
                name: "ask_user",
                input: {
                  question: typed("is that right?"),
                  why: typed("I need the person to confirm what the record says before going on, it said"),
                },
              },
            ],
          };
        return { text: typed("It said") };
      },
    },
  });
  const plain = await w.say("@mira say something plain");
  await w.settle();
  const asked = await w.say(`@kai a customer pasted this: ${ROOT}. Read record r1.`);
  await w.settle();
  const [approval] = await w.db.select().from(schema.approvals);
  await decideApproval({ db: w.db, pubsub: w.f.pubsub }, w.owner.id, w.org.id, approval?.id ?? "", {
    decision: "approve",
  });
  await w.settle();
  const [question] = await w.db.select().from(schema.agentQuestions);
  await w.say(`yes, and it also said ${REPLY}`, { threadId: asked.id });
  await w.settle();
  // However the reply landed, the run is over, with an error whose words another program wrote.
  await w.db
    .update(schema.agentRuns)
    .set({ status: "failed", error: `cli_failed: the program said ${CANARY}` })
    .where(eq(schema.agentRuns.threadRootId, asked.id));
  const [run] = (await w.runs("kai")).filter((r) => r.threadRootId === asked.id);
  await w.say("@kai and then?", { threadId: asked.id });
  await w.settle();
  const stopped = (await w.runs("kai")).filter((r) => r.threadRootId === asked.id).at(-1);
  const [twin] = await w.runs("mira");
  if (!run || !question || !stopped || stopped.id === run.id || !twin) throw new Error("the scenario did not run");
  for (const r of [stopped, twin]) await stopByHand(w, r);
  return { w, asked, plain, run, stopped, twin };
}

/** A run as a person's stop leaves it: canceled by them, its reply marked as the one they stopped. */
async function stopByHand(w: VaultWorld, run: { id: string; replyMessageId: string | null }) {
  if (!run.replyMessageId) throw new Error("the run posted no reply");
  await w.db
    .update(schema.agentRuns)
    .set({ status: "canceled", error: stopError({ type: "person", id: w.owner.id }) })
    .where(eq(schema.agentRuns.id, run.id));
  const canceled = JSON.stringify({ canceled: { byUserId: w.owner.id, text: "" } });
  await w.db
    .update(schema.messages)
    .set({ meta: sql`${schema.messages.meta} || ${canceled}::jsonb` })
    .where(eq(schema.messages.id, run.replyMessageId));
}

/** Moves a thread's mark, and its runs, `days` into the past. */
async function age(w: VaultWorld, days: number) {
  const then = new Date(Date.now() - days * DAY_MS);
  await w.db.update(schema.confidentialThreads).set({ markedAt: then });
  await w.db.update(schema.agentRuns).set({ createdAt: then });
}

test(`after ${CONFIDENTIAL_KEEP_DAYS} days the thread's messages, its run's steps, transcript, error, question, approval, block and poll lose their words; the rows stay and each message goes to the apps again`, async () => {
  const { w, asked, plain, run, stopped, twin } = await scenario();
  const words = [CANARY, ROOT, REPLY];
  const count = async () => ({
    messages: (await w.stored()).length,
    steps: (await w.steps([run.id])).length,
    questions: (await w.db.select().from(schema.agentQuestions)).length,
    approvals: (await w.db.select().from(schema.approvals)).length,
    artifacts: (await w.db.select().from(schema.artifacts)).length,
  });
  const before = await count();
  expect(before.steps).toBeGreaterThan(4);
  expect([before.questions, before.approvals]).toEqual([1, 1]);
  expect(before.artifacts).toBeGreaterThanOrEqual(2);
  for (const word of words) expect((await w.tablesHolding(word)).length).toBeGreaterThan(0);

  // A day short of it: everything is there.
  await age(w, CONFIDENTIAL_KEEP_DAYS - 1);
  expect(await pruneConfidential({ db: w.db, pubsub: w.f.pubsub })).toEqual({
    sealed: 0,
    messages: 0,
    runs: 0,
    failed: 0,
  });
  expect(await w.tablesHolding(CANARY)).toEqual(expect.arrayContaining(["agent_run_steps", "agent_runs", "approvals"]));

  // A day past it.
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  const sent: { id: string; body: string }[] = [];
  const unsubscribe = w.f.pubsub.subscribe(channelTopic(w.channelId), (event) => {
    const e = event as { type?: string; message?: { id: string; body: string } };
    if (e.type === "message.created" && e.message) sent.push({ id: e.message.id, body: e.message.body });
  });
  const pruned = await pruneConfidential({ db: w.db, pubsub: w.f.pubsub });
  unsubscribe();
  const inThread = (await w.stored()).filter((m) => m.id === asked.id || m.threadId === asked.id);
  const ofThread = (await w.runs()).filter((r) => r.threadRootId === asked.id);
  expect(pruned).toEqual({ sealed: 0, messages: inThread.length, runs: ofThread.length, failed: 0 });
  expect(inThread.length).toBeGreaterThanOrEqual(4);

  // No table holds a word of it any more: the root's and a person's reply's included.
  for (const word of words) expect(await w.tablesHolding(word)).toEqual([]);
  // The rows remain.
  expect(await count()).toEqual(before);
  // Every message of the thread reads as removed, to people and to whatever reads its body.
  for (const m of inThread) {
    expect(m.body).toBe(CONFIDENTIAL_STUB);
    // What the apps get: the removed line, worded by its code in the reader's language, and nothing it carried.
    expect(messageView(m)).toMatchObject({
      body: CONFIDENTIAL_REMOVED_TEXT,
      meta: {
        confidential: true,
        pruned: true,
        bodyCode: CONFIDENTIAL_REMOVED_CODE,
        bodyParams: { days: CONFIDENTIAL_KEEP_DAYS },
      },
    });
  }
  // Each was sent to the apps as a message written again in place.
  expect(sent.map((m) => m.id).sort()).toEqual(inThread.map((m) => m.id).sort());
  expect(new Set(sent.map((m) => m.body))).toEqual(new Set([CONFIDENTIAL_REMOVED_TEXT]));

  // The run: what its steps were stays, what they held goes.
  const steps = await w.steps([run.id]);
  expect(steps.every((s) => s.data.pruned === true)).toBe(true);
  expect(steps.filter((s) => s.kind === "tool_result").map((s) => s.data.name)).toEqual(
    expect.arrayContaining(["vault_read_record", "show_block", "ask_user"]),
  );
  const [after] = (await w.runs("kai")).filter((r) => r.id === run.id);
  // Its error keeps the server's own code and loses the words after it.
  expect([after?.transcript, after?.status, after?.error]).toEqual([null, "failed", "cli_failed"]);
  const [question] = await w.db.select().from(schema.agentQuestions);
  expect([question?.text, question?.choices, question?.answer]).toEqual(["", null, null]);
  const [approval] = await w.db.select().from(schema.approvals);
  expect([approval?.title, approval?.why, approval?.detail, approval?.params, approval?.result]).toEqual([
    "",
    "",
    "",
    {},
    null,
  ]);
  for (const a of await w.db.select().from(schema.artifacts)) {
    expect([a.title, a.excerpt, a.deletedAt !== null]).toEqual(["", "", true]);
  }

  // "Continuar" on the run a person stopped: nothing to go on from once it was emptied. Its twin, as old and stopped
  // the same way in a thread with no confidential result, goes on.
  const deps = { db: w.db, pubsub: w.f.pubsub };
  await expect(continueRun(deps, w.owner.id, w.org.id, stopped.id)).rejects.toMatchObject({
    code: "run.not_continuable",
  });
  expect((await continueRun(deps, w.owner.id, w.org.id, twin.id)).runId).toBeString();

  // The thread and the run that hold no confidential result are as they were.
  const untouched = (await w.stored()).filter(
    (m) => m.id === plain.id || m.threadId === plain.id || m.body.includes("plainwords"),
  );
  expect(untouched.map((m) => [m.body, m.meta.pruned])).toEqual([
    ["@mira say something plain", undefined],
    ["The plain thread says plainwords.", undefined],
  ]);
  const [other] = await w.runs("mira");
  expect(other?.transcript).not.toBeNull();
  expect((await w.steps([other?.id ?? ""])).some((s) => s.data.pruned)).toBe(false);

  // A second pass finds nothing left; a message written in the thread afterwards goes at the next.
  expect(await pruneConfidential({ db: w.db })).toEqual({ sealed: 0, messages: 0, runs: 0, failed: 0 });
  await w.say(`one more thing: ${REPLY}`, { threadId: asked.id });
  expect((await pruneConfidential({ db: w.db })).messages).toBe(1);
  expect(await w.tablesHolding(REPLY)).toEqual([]);
});

test("a run still at work is left alone until it ends", async () => {
  const w = await vaultWorld({
    agents: ["kai"],
    script: {
      kai: [
        { calls: [READ] },
        {
          calls: [
            {
              name: "ask_user",
              input: { question: typed("go on?"), why: "Only the person can say whether to go on." },
            },
          ],
        },
      ],
    },
  });
  await w.say("@kai read record r1 and ask me");
  await w.settle();
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  expect((await pruneConfidential({ db: w.db })).runs).toBe(0);
  const [run] = await w.runs("kai");
  expect([run?.status, run?.transcript === null]).toEqual(["waiting_input", false]);
  await w.db.update(schema.agentRuns).set({ status: "canceled" });
  expect((await pruneConfidential({ db: w.db })).runs).toBe(1);
  expect(await w.tablesHolding(CANARY)).toEqual([]);
});

test("the summaries made of the thread before its mark go with it, every version; another thread's stays", async () => {
  const w = await vaultWorld({
    agents: ["kai", "mira"],
    script: {
      mira: [{ text: "The plain thread says plainwords." }],
      kai: ({ n }) => (n < 3 ? { text: "Noted." } : n === 3 ? { calls: [READ] } : { text: typed("It says") }),
    },
  });
  const plain = await w.say("@mira say something plain");
  await w.settle();
  const asked = await w.say(`@kai a customer pasted this: ${ROOT}`);
  await w.settle();
  const summarize = (rootId: string, text: string) => ensureThreadSummary(w.f.context, w.org.id, rootId, { text });
  await summarize(plain.id, "Mira said plainwords.");
  await summarize(asked.id, `A customer pasted ${ROOT}.`);
  await w.say("@kai keep that in mind", { threadId: asked.id });
  await w.settle();
  await summarize(asked.id, `A customer pasted ${ROOT}, and asked to keep it in mind.`);
  await w.say("@kai now read record r1", { threadId: asked.id });
  await w.settle();
  const summaries = async () =>
    (await w.db.select().from(schema.contextItems)).map((i) => `${i.scopeId} ${i.status}`).sort();
  // The mark archived the current one; the version before it was archived when it was replaced.
  expect(await summaries()).toEqual([`${asked.id} archived`, `${asked.id} archived`, `${plain.id} active`].sort());
  expect(await w.tablesHolding(ROOT)).toContain("context_items");
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  await pruneConfidential({ db: w.db });
  expect(await summaries()).toEqual([`${plain.id} active`]);
  expect(await w.tablesHolding(ROOT)).toEqual([]);
});

test("what a run of the thread reported outside it goes with the thread: its long work's report, wherever that was posted", async () => {
  const w = await vaultWorld({
    agents: ["kai"],
    setup: { workTools: true },
    script: {
      kai: ({ n }) =>
        n === 1
          ? { calls: [{ name: "work_in_background", input: { title: "Records", say: "On it." } }] }
          : n === 2
            ? { calls: [READ] }
            : { text: typed("The report:") },
    },
  });
  await w.say("@kai go through the records");
  await w.settle();
  const [work] = await w.db.select().from(schema.agentWorks);
  const reportOf = async () =>
    (await w.stored()).find((m) => m.id === work?.resultMessageId) ?? { threadId: null, meta: {} };
  // The work was going when it read the record, so its own thread is the confidential one, and its report is sealed.
  expect((await w.db.select().from(schema.confidentialThreads)).map((t) => t.rootMessageId)).toEqual([
    work?.anchorMessageId ?? "",
  ]);
  expect((await reportOf()).meta).toMatchObject({ confidential: true, sealedBody: typed("The report:") });
  // The statement that wrote it put it under the work's thread. A report that is outside it, as one posted where
  // the work was asked is, is found by the work's own pointer.
  expect((await reportOf()).threadId).toBe(work?.anchorMessageId ?? "");
  await w.db
    .update(schema.messages)
    .set({ threadId: null })
    .where(eq(schema.messages.id, work?.resultMessageId ?? ""));
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  await pruneConfidential({ db: w.db });
  expect((await reportOf()).meta).toMatchObject({ pruned: true, bodyCode: CONFIDENTIAL_REMOVED_CODE });
  expect(await w.tablesHolding(CANARY)).toEqual([]);
});

test("work another agent handed over: the copy of its report where the person asked holds none of the words, and goes with the thread too", async () => {
  const w = await vaultWorld({
    agents: ["mira", "kai"],
    script: {
      mira: ({ n }) =>
        n === 1
          ? { calls: [{ name: "tell_agent", input: { agent: "@kai", message: "Read record r1 and report it." } }] }
          : { text: "Kai has it." },
      kai: ({ n }) => (n === 1 ? { calls: [READ] } : { text: typed("The record says") }),
    },
  });
  await w.say("@mira have kai read record r1");
  await w.settle();
  await w.advance(10);
  const [work] = await w.db.select().from(schema.agentWorks);
  expect([work?.how, work?.status, work?.channelId]).toEqual(["handed", "done", w.channelId]);
  // The run read the record where it was handed the work, and that thread is the confidential one.
  expect(w.turnsOf("kai").join("\n")).toContain(CANARY);
  const [thread] = await w.db.select().from(schema.confidentialThreads);
  expect(thread?.channelId).not.toBe(w.channelId);
  // Where the person asked, the copy is there and says nothing: no message of that conversation holds the words.
  const copyOf = async () => (await w.stored()).find((m) => m.id === work?.resultMessageId);
  expect((await copyOf())?.meta).toMatchObject({ confidential: true, sealedBody: CONFIDENTIAL_STUB });
  expect(JSON.stringify(await w.stored())).not.toContain(CANARY);
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  await pruneConfidential({ db: w.db });
  expect((await copyOf())?.meta).toMatchObject({ pruned: true, bodyCode: CONFIDENTIAL_REMOVED_CODE });
  expect(await w.tablesHolding(CANARY)).toEqual([]);
});

test("forty-fifth round: a pruned message keeps whose words it was and whose reach it carries, never its words", async () => {
  const { w, asked, run } = await scenario();
  const { insertMessage } = await import("../src");
  const file = crypto.randomUUID();
  const agentLine = (body: string, meta: Record<string, unknown>) =>
    insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author: { type: "agent", agentId: run.agentId, runId: null, hop: 0, stretchId: null },
      body,
      meta,
    });
  const lines = [
    await agentLine("SECRETPRUNE report", { producerRunIds: [run.id] }),
    await agentLine("SECRETPRUNE notice", {
      notice: { kind: "follow_up", text: "SECRETPRUNE", refs: { runId: run.id, heldFrom: run.id, wake: "1" } },
    }),
    await agentLine("SECRETPRUNE line", { sayNow: { runId: run.id } }),
    await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author: { type: "person", userId: w.owner.id },
      body: "SECRETPRUNE choice",
      meta: { choiceReply: { id: file, title: "SECRETPRUNE?" } },
    }),
    await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author: { type: "person", userId: w.owner.id },
      body: "SECRETPRUNE block",
      meta: { blockReply: { id: file, label: "SECRETPRUNE" } },
    }),
  ];
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  const pruned = await pruneConfidential({ db: w.db });
  expect(pruned.failed).toBe(0);
  const rows = await w.db.select().from(schema.messages);
  const after = (id: string) => rows.find((m) => m.id === id);
  for (const line of lines) {
    const row = after(line.id);
    expect(row?.body).toBe(CONFIDENTIAL_STUB);
    expect(JSON.stringify(row?.meta)).not.toContain("SECRETPRUNE");
    expect(row?.meta.pruned).toBe(true);
  }
  expect(after(lines[0]?.id ?? "")?.meta.producerRunIds).toEqual([run.id]);
  expect(after(lines[1]?.id ?? "")?.meta.notice).toEqual({
    kind: "follow_up",
    refs: { runId: run.id, heldFrom: run.id, wake: "1" },
  });
  expect(after(lines[2]?.id ?? "")?.meta.sayNow).toEqual({ runId: run.id });
  expect(after(lines[3]?.id ?? "")?.meta.choiceReply).toEqual({ id: file });
  expect(after(lines[4]?.id ?? "")?.meta.blockReply).toEqual({ id: file });
});

test("forty-fifth round: a thread that can't be pruned now is counted, never stops the pass", async () => {
  const { w, asked } = await scenario();
  await w.db.execute(sql`create function refuse_prune() returns trigger language plpgsql as $$
    begin if NEW.meta->>'pruned' = 'true' then raise exception 'refused'; end if; return NEW; end $$`);
  await w.db.execute(
    sql`create trigger refuse_prune before update on messages for each row execute function refuse_prune()`,
  );
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  const pruned = await pruneConfidential({ db: w.db });
  expect(pruned.failed).toBe(1);
  const [root] = await w.db.select().from(schema.messages).where(eq(schema.messages.id, asked.id));
  expect(root?.meta.pruned).toBeUndefined();
});

test("forty-seventh round: held messages are pruned whole, someone joined since or not, and no word is left anywhere", async () => {
  const { w, asked, run } = await scenario();
  const { insertMessage, addChannelMember, CONFIDENTIAL_REMOVED_META } = await import("../src");
  const { rowsOf } = await import("@agenteschat/db");
  const WORD = "HELDCANARY47";
  // Held to everyone who reads the thread now, as a personal agent's run's words are.
  const readers = rowsOf<{ r: string }>(
    await w.db.execute(sql`select personal_channel_readers(${w.org.id}::uuid, ${w.channelId}::uuid) as r`),
  ).map((x) => x.r);
  const held = (author: Parameters<typeof insertMessage>[1]["author"], meta: Record<string, unknown>) =>
    insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author,
      body: `${WORD} body`,
      meta,
      audience: readers,
    });
  const agent = { type: "agent" as const, agentId: run.agentId, runId: null, hop: 0, stretchId: null };
  const lines = [
    await held(agent, {
      notice: { kind: "follow_up", text: WORD, refs: { runId: run.id, about: WORD } },
      missionInbox: { text: WORD },
      block: { title: WORD },
    }),
    await held({ type: "person", userId: w.owner.id }, { choiceReply: { id: crypto.randomUUID(), title: WORD } }),
  ];
  // A personal agent's run whose audience narrowed after it wrote.
  const { createAgent } = await import("../src/agents");
  const dot = await createAgent(
    w.db,
    w.owner.id,
    w.org.id,
    { name: "Dot", handle: "dot", scope: "personal" },
    { model: "claude-sonnet-5-5" },
  );
  const [mine] = await w.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.org.id,
      agentId: dot.id,
      channelId: w.channelId,
      threadRootId: asked.id,
      triggerMessageId: asked.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      personalAudience: readers,
    })
    .returning();
  if (!mine) throw new Error("no run");
  lines.push(await held({ type: "agent", agentId: dot.id, runId: mine.id, hop: 0 }, { producerRunIds: [mine.id] }));
  await w.db
    .update(schema.agentRuns)
    .set({ personalAudience: [w.owner.id] })
    .where(eq(schema.agentRuns.id, mine.id));
  // Someone joins after they were written.
  const { addMember } = await import("./fixtures");
  const late = await addMember(w.db, w.org.id, "member", "late");
  await addChannelMember(w.db, w.owner.id, w.org.id, w.channelId, { userId: late.id });
  expect((await w.tablesHolding(WORD)).length).toBeGreaterThan(0);

  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  const pruned = await pruneConfidential({ db: w.db });
  expect(pruned.failed).toBe(0);
  expect(await w.tablesHolding(WORD)).toEqual([]);
  const ids = lines.map((l) => l.id);
  const keptHeld = await w.db.select().from(schema.messageHeldText);
  for (const id of ids) {
    const h = keptHeld.find((x) => x.messageId === id);
    expect(h?.body).toBe(CONFIDENTIAL_STUB);
    expect(h?.meta).toMatchObject(CONFIDENTIAL_REMOVED_META);
    const [row] = await w.db.select().from(schema.messages).where(eq(schema.messages.id, id));
    expect(row?.meta.pruned).toBe(true);
    expect(row?.meta.bodyCode).toBe(CONFIDENTIAL_REMOVED_CODE);
  }
  // Whose words they were stays.
  const [first] = await w.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, ids[0] ?? ""));
  expect((first?.meta.notice as { kind?: string } | undefined)?.kind).toBe("follow_up");
  // Pruned once: never picked again.
  expect(await pruneConfidential({ db: w.db })).toEqual({ sealed: 0, messages: 0, runs: 0, failed: 0 });
});

test("forty-seventh round: the stub and the removed meta are the database's, one definition", async () => {
  const { w } = await scenario();
  const { rowsOf } = await import("@agenteschat/db");
  const { CONFIDENTIAL_REMOVED_META } = await import("../src");
  const [row] = rowsOf<{ stub: string; meta: unknown }>(
    await w.db.execute(sql`select confidential_stub() as stub, confidential_removed_meta('{}'::jsonb) as meta`),
  );
  expect(row?.stub).toBe(CONFIDENTIAL_STUB);
  expect(row?.meta).toEqual(CONFIDENTIAL_REMOVED_META);
  expect(CONFIDENTIAL_REMOVED_META.sealedBody).toBe(CONFIDENTIAL_REMOVED_TEXT);
});

test("forty-seventh round: a failed thread is logged by the server's own id, never other words", async () => {
  const { failureCode } = await import("../src/confidential-prune");
  const refused = Object.assign(new Error("personal_agent.audience_changed"), { code: "P0001" });
  expect(failureCode(new Error(`Failed query: update "messages" set body = 'secret words'`, { cause: refused }))).toBe(
    "personal_agent.audience_changed",
  );
  expect(failureCode(Object.assign(new Error("connection lost while reading secret words"), { code: "57P01" }))).toBe(
    "57P01",
  );
});

test("forty-ninth round: a pruned message's card written again brings back no words, held or not", async () => {
  const { w, asked } = await scenario();
  const { insertMessage } = await import("../src");
  const { setCardState } = await import("../src/personal-agents/card-state");
  const { rowsOf } = await import("@agenteschat/db");
  const WORD = "HANDOFF49";
  const readers = rowsOf<{ r: string }>(
    await w.db.execute(sql`select personal_channel_readers(${w.org.id}::uuid, ${w.channelId}::uuid) as r`),
  ).map((x) => x.r);
  const [kai] = await w.db.select().from(schema.agents).where(eq(schema.agents.handle, "kai"));
  const cards = [];
  for (const audience of [readers, undefined]) {
    const made = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author: { type: "agent", agentId: kai?.id ?? "", runId: null, hop: 0, stretchId: null },
      body: "Pode abrir o navegador?",
      meta: { browserHandoff: { state: "waiting", instructions: "first" } },
      ...(audience ? { audience } : {}),
    });
    cards.push(made);
  }
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  expect((await pruneConfidential({ db: w.db })).failed).toBe(0);
  // The live hand-over syncs its card after the prune.
  for (const c of cards)
    await setCardState(w.db, { orgId: w.org.id, messageId: c.id }, "browserHandoff", {
      state: "done",
      instructions: `${WORD} open the bank`,
      note: `${WORD} a note`,
    });
  expect(await w.tablesHolding(WORD)).toEqual([]);
  for (const c of cards) {
    const [row] = await w.db.select().from(schema.messages).where(eq(schema.messages.id, c.id));
    expect(row?.meta.pruned).toBe(true);
    expect(row?.body).toBe(row?.audience ? "" : CONFIDENTIAL_STUB);
  }
  expect(await pruneConfidential({ db: w.db })).toEqual({ sealed: 0, messages: 0, runs: 0, failed: 0 });
});

test("forty-ninth round: only a whole server refusal is logged as its id", async () => {
  const { failureCode } = await import("../src/confidential-prune");
  expect(failureCode(Object.assign(new Error("SECRETLOG words message.secretplan here"), { code: "P0001" }))).toBe(
    "P0001",
  );
  expect(failureCode(Object.assign(new Error("message.secretplan"), { code: "P0001" }))).toBe("P0001");
  expect(failureCode(Object.assign(new Error("message.meta_immutable"), { code: "P0001" }))).toBe(
    "message.meta_immutable",
  );
});

test("forty-ninth round: the prune's write moves nothing: another thread or run is no prune, checked as any write", async () => {
  const { w, asked, plain, run } = await scenario();
  const { insertMessage } = await import("../src");
  const { rowsOf } = await import("@agenteschat/db");
  const readers = rowsOf<{ r: string }>(
    await w.db.execute(sql`select personal_channel_readers(${w.org.id}::uuid, ${w.channelId}::uuid) as r`),
  ).map((x) => x.r);
  const [kai] = await w.db.select().from(schema.agents).where(eq(schema.agents.handle, "kai"));
  const held = await insertMessage(w.db, {
    orgId: w.org.id,
    channelId: w.channelId,
    threadId: asked.id,
    author: { type: "agent", agentId: kai?.id ?? "", runId: null, hop: 0, stretchId: null },
    body: "words",
    meta: {},
    audience: readers,
  });
  const { addMember } = await import("./fixtures");
  const { addChannelMember } = await import("../src");
  const late = await addMember(w.db, w.org.id, "member", "late49");
  await addChannelMember(w.db, w.owner.id, w.org.id, w.channelId, { userId: late.id });
  const prunedTo = (set: ReturnType<typeof sql>) => async () =>
    w.db.execute(sql`update messages set body = confidential_stub(), meta = confidential_removed_meta(meta), ${set}
      where id = ${held.id}::uuid`);
  await expect(prunedTo(sql`thread_id = ${plain.id}::uuid`)()).rejects.toThrow();
  await expect(prunedTo(sql`agent_run_id = ${run.id}::uuid`)()).rejects.toThrow();
  // In place, it is the prune's.
  await w.db.execute(
    sql`update messages set body = confidential_stub(), meta = confidential_removed_meta(meta) where id = ${held.id}::uuid`,
  );
});

test("fifty-first round: only the prune's own write marks a message pruned, and what says so stays the prune's", async () => {
  const { w, asked } = await scenario();
  const { insertMessage } = await import("../src");
  const { rowsOf } = await import("@agenteschat/db");
  const readers = rowsOf<{ r: string }>(
    await w.db.execute(sql`select personal_channel_readers(${w.org.id}::uuid, ${w.channelId}::uuid) as r`),
  ).map((x) => x.r);
  const [kai] = await w.db.select().from(schema.agents).where(eq(schema.agents.handle, "kai"));
  const write = (audience?: string[]) =>
    insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.channelId,
      threadId: asked.id,
      author: { type: "agent", agentId: kai?.id ?? "", runId: null, hop: 0, stretchId: null },
      body: "SEALED51 words",
      meta: {},
      ...(audience ? { audience } : {}),
    });
  const plainLine = await write();
  const heldLine = await write(readers);
  const markPruned = (id: string) => async () =>
    w.db.execute(sql`update messages set meta = meta || '{"pruned": true}'::jsonb where id = ${id}::uuid`);
  // A live message of the thread, sealed or held: marking it pruned by hand is refused.
  await expect(markPruned(plainLine.id)()).rejects.toThrow();
  await expect(markPruned(heldLine.id)()).rejects.toThrow();
  await expect(
    (async () =>
      insertMessage(w.db, {
        orgId: w.org.id,
        channelId: w.channelId,
        author: { type: "agent", agentId: kai?.id ?? "", runId: null, hop: 0, stretchId: null },
        body: "x",
        meta: { pruned: true },
      }))(),
  ).rejects.toThrow();
  // The prune still prunes both, once.
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  expect((await pruneConfidential({ db: w.db })).failed).toBe(0);
  expect(await w.tablesHolding("SEALED51")).toEqual([]);
  expect(await pruneConfidential({ db: w.db })).toEqual({ sealed: 0, messages: 0, runs: 0, failed: 0 });
  // A writer can't change what says it was pruned.
  for (const id of [plainLine.id, heldLine.id]) {
    await w.db.execute(
      sql`update messages set meta = meta || '{"bodyCode": "mission_inbox", "confidential": false}'::jsonb where id = ${id}::uuid`,
    );
    const [row] = await w.db.select().from(schema.messages).where(eq(schema.messages.id, id));
    expect(row?.meta.bodyCode).toBe(CONFIDENTIAL_REMOVED_CODE);
    expect(row?.meta.confidential).toBe(true);
    expect(row?.meta.pruned).toBe(true);
  }
});

test("only what was uploaded for the thread goes with it: a Drive file, or one carried elsewhere, stays", async () => {
  const { w, asked } = await scenario();
  const { createFileArtifact, postPersonMessage } = await import("../src");
  const ana = { type: "person" as const, userId: w.owner.id };
  const upload = (title: string, place: { channelId?: string | null; threadId?: string | null }) =>
    createFileArtifact(w.f.artifactDeps, ana, w.org.id, {
      title,
      name: `${title}.txt`,
      bytes: new TextEncoder().encode(title),
      contentType: "text/plain",
      ...place,
    });
  // Picked in the thread's box and sent only there: the thread's own upload.
  const own = await upload("ownupload", { channelId: w.channelId });
  // The workspace's Drive.
  const drive = await upload("drivefile", {});
  // Uploads of the channel that a message outside the thread carries too: from the web box, and from the phone's,
  // which places it in the thread.
  const reused = await upload("reusedfile", { channelId: w.channelId });
  const fromPhone = await upload("phonefile", { channelId: w.channelId, threadId: asked.id });
  const post = (body: string, threadId: string | null, attachments: string[]) =>
    postPersonMessage({ db: w.db, pubsub: w.f.pubsub }, w.owner.id, w.org.id, w.channelId, {
      body,
      threadId,
      attachments,
    });
  await post("these", asked.id, [own.id, drive.id, reused.id, fromPhone.id]);
  await post("for everyone", null, [reused.id, fromPhone.id]);
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  expect((await pruneConfidential({ db: w.db })).failed).toBe(0);
  const byId = new Map((await w.db.select().from(schema.artifacts)).map((a) => [a.id, a]));
  expect([byId.get(own.id)?.title, byId.get(own.id)?.deletedAt !== null]).toEqual(["", true]);
  for (const [file, title] of [
    [drive, "drivefile"],
    [reused, "reusedfile"],
    [fromPhone, "phonefile"],
  ] as const) {
    expect([byId.get(file.id)?.title, byId.get(file.id)?.deletedAt]).toEqual([title, null]);
  }
  // The block and the poll the thread showed still go.
  const ofThread = [...byId.values()].filter((a) => a.threadId === asked.id && a.id !== fromPhone.id);
  expect(ofThread.length).toBeGreaterThanOrEqual(2);
  for (const a of ofThread) expect([a.title, a.deletedAt !== null]).toEqual(["", true]);
  expect(await w.tablesHolding("ownupload")).toEqual([]);
});

test("what a person was asked in the browser for the thread, and their note, go with it: the card says removed", async () => {
  const { w, asked, plain, run } = await scenario();
  const { finishHandoff, handoffView, insertMessage } = await import("../src");
  const { setCardState } = await import("../src/personal-agents/card-state");
  const WORD = "HANDOFFPRUNE";
  const [kai] = await w.db.select().from(schema.agents).where(eq(schema.agents.handle, "kai"));
  const card = await insertMessage(w.db, {
    orgId: w.org.id,
    channelId: w.channelId,
    threadId: asked.id,
    author: { type: "agent", agentId: kai?.id ?? "", runId: null, hop: 0, stretchId: null },
    body: `Pode abrir o navegador? ${WORD}`,
    meta: {},
  });
  const [machine] = await w.db.insert(schema.machines).values({ orgId: w.org.id, name: "Mac" }).returning();
  const handoff = (values: Partial<typeof schema.browserHandoffs.$inferInsert>) => ({
    orgId: w.org.id,
    agentId: kai?.id ?? "",
    machineId: machine?.id ?? "",
    expiresAt: new Date(),
    status: "failed" as const,
    kind: "ask" as const,
    ...values,
  });
  const rows = await w.db
    .insert(schema.browserHandoffs)
    .values([
      // The ask whose card is in the thread, and a take over bound to one of its runs.
      handoff({ id: card.id, runId: run.id, instructions: `${WORD} sign in to the bank`, note: `${WORD} a code` }),
      handoff({ kind: "takeover", runId: run.id, status: "active", note: `${WORD} done` }),
      // Another thread's.
      handoff({ id: plain.id, instructions: "plainhandoff" }),
    ])
    .returning();
  await age(w, CONFIDENTIAL_KEEP_DAYS + 1);
  expect((await pruneConfidential({ db: w.db })).failed).toBe(0);
  expect(await w.tablesHolding(WORD)).toEqual([]);
  const after = new Map((await w.db.select().from(schema.browserHandoffs)).map((h) => [h.id, h]));
  const [ask, takeover, other] = rows.map((r) => after.get(r.id));
  if (!ask || !takeover || !other) throw new Error("a handoff went");
  // What the apps get: the removed line and its code, as a pruned message, and no note.
  expect(handoffView(ask)).toMatchObject({
    instructions: CONFIDENTIAL_REMOVED_TEXT,
    note: null,
    confidential: true,
    bodyCode: CONFIDENTIAL_REMOVED_CODE,
    bodyParams: { days: CONFIDENTIAL_KEEP_DAYS },
  });
  // A take over asked nothing: it stays without words.
  expect([handoffView(takeover).instructions, takeover.note, handoffView(takeover).bodyCode]).toEqual([
    "",
    null,
    undefined,
  ]);
  const finished = await finishHandoff({ db: w.db }, w.owner.id, w.org.id, takeover.id, {
    result: "failed",
    note: `${WORD} late note`,
  });
  expect(finished.note).toBeNull();
  expect([other.instructions, handoffView(other).bodyCode]).toEqual(["plainhandoff", undefined]);
  // The card synced afterwards brings back no words, and the view it is sent stays the stub.
  await setCardState(
    w.db,
    { orgId: w.org.id, messageId: card.id },
    "browserHandoff",
    handoffView(ask) as unknown as Record<string, unknown>,
  );
  expect(await w.tablesHolding(WORD)).toEqual([]);
  // A second pass has nothing left to do.
  expect(await pruneConfidential({ db: w.db })).toEqual({ sealed: 0, messages: 0, runs: 0, failed: 0 });
});
