import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, rowsOf, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  createChannel,
  deleteChannel,
  drainOutbox,
  ForbiddenError,
  indexSource,
  listChannels,
  NotFoundError,
  pinMessage,
  postPersonMessage,
  purgeChannel,
  unarchiveChannel,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/** Deleting a channel for good: owners and admins, by its name, never #general; a tombstone, then the purge job. */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const remove = (channelId: string, typed: string, actorId = f.owner.id) =>
  deleteChannel({ db: f.db, pubsub: f.pubsub }, actorId, f.org.id, channelId, typed);
const say = (channelId: string, body: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body });
const count = async (
  table: typeof schema.messages | typeof schema.messagePins | typeof schema.channelMembers,
  id: string,
) => (await f.db.select({ c: table.channelId }).from(table).where(eq(table.channelId, id))).length;

describe("who may delete which channel", () => {
  test("only owners and admins, typing its name; #general never", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    const room = await createChannel(f.db, member.id, f.org.id, { name: "lancamento" });
    // Its creator may archive it, not delete it.
    await expect(remove(room.id, "lancamento", member.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(remove(room.id, "lancamentos")).rejects.toBeInstanceOf(ValidationError);
    await expect(remove(f.general.id, "general")).rejects.toMatchObject({ code: "channel.general" });
    const admin = await addMember(f.db, f.org.id, "admin", "Caio");
    await remove(room.id, "#Lancamento ", admin.id);
    await expect(remove(room.id, "lancamento")).rejects.toBeInstanceOf(NotFoundError);
  });
});

test("gone at once: unlisted, its name free, never unarchived, audited, its routines deleted; then its contents purged", async () => {
  f = await setup();
  const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamento" });
  await addChannelMember(f.db, f.owner.id, f.org.id, room.id, { agentId: f.agent.id });
  const msg = await say(room.id, "Plano do lançamento");
  const kept = await say(f.general.id, "Bom dia");
  await pinMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, room.id, msg.id);
  await f.db.insert(schema.messageReactions).values({
    orgId: f.org.id,
    messageId: msg.id,
    userId: f.owner.id,
    reaction: "👍",
  });
  await f.db.insert(schema.contextItems).values({
    orgId: f.org.id,
    kind: "note",
    scopeType: "agent",
    scopeId: f.agent.id,
    agentId: f.agent.id,
    content: "O lançamento é dia 10.",
    channelIds: [room.id],
  });
  const [routine] = await f.db
    .insert(schema.routines)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      name: "Resumo",
      prompt: "Resuma",
      target: { type: "channel", channelId: room.id },
      triggerType: "schedule",
    })
    .returning();

  await remove(room.id, "lancamento");
  const [row] = await f.db.select().from(schema.channels).where(eq(schema.channels.id, room.id));
  expect(row?.deletedAt).not.toBeNull();
  expect(row?.archivedAt).not.toBeNull();
  expect(row?.name).toBe(`deleted-${room.id}`);
  expect((await listChannels(f.db, f.owner.id, f.org.id)).map((c) => c.id)).not.toContain(room.id);
  await expect(unarchiveChannel(f.db, f.owner.id, f.org.id, room.id)).rejects.toBeInstanceOf(NotFoundError);
  expect((await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamento" })).name).toBe("lancamento");
  const [audit] = await f.db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, "channel.deleted"), eq(schema.auditLog.targetId, room.id)));
  expect(audit?.details).toMatchObject({ name: "lancamento" });
  const [r] = await f.db
    .select()
    .from(schema.routines)
    .where(eq(schema.routines.id, routine?.id ?? ""));
  expect(r?.deletedAt).not.toBeNull();

  await drainOutbox(f.db, f.handlers);
  expect(await count(schema.messages, room.id)).toBe(0);
  expect(await count(schema.messagePins, room.id)).toBe(0);
  expect(await count(schema.channelMembers, room.id)).toBe(0);
  expect(
    await f.db.select().from(schema.messageReactions).where(eq(schema.messageReactions.messageId, msg.id)),
  ).toEqual([]);
  expect(
    (await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.orgId, f.org.id))).filter((c) =>
      c.channelIds.includes(room.id),
    ),
  ).toEqual([]);
  expect(
    (await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.orgId, f.org.id))).filter((d) =>
      d.channelIds.includes(room.id),
    ),
  ).toEqual([]);
  // Other channels keep theirs; the tombstone stays.
  expect((await f.db.select().from(schema.messages).where(eq(schema.messages.id, kept.id))).length).toBe(1);
  expect((await f.db.select().from(schema.channels).where(eq(schema.channels.id, room.id))).length).toBe(1);
});

test("a search job already reading the channel cannot put its documents back after purge", async () => {
  f = await setup();
  const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamento" });
  const msg = await say(room.id, "Plano do lançamento");
  const input = { orgId: f.org.id, kind: "message" as const, sourceId: msg.id };
  await indexSource(f.context, input);

  const embedding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const indexing = indexSource(
    {
      ...f.context,
      gateway: {
        async embed() {
          embedding.resolve();
          await release.promise;
          return null;
        },
      },
    },
    input,
  );
  try {
    await Promise.race([
      embedding.promise,
      indexing.then(() => {
        throw new Error("the indexer finished without reading the document");
      }),
    ]);
    await remove(room.id, "lancamento");
    await purgeChannel({ db: f.db }, f.org.id, room.id);
  } finally {
    release.resolve();
    await indexing;
  }
  expect(await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, msg.id))).toEqual(
    [],
  );
});

test("a private channel's tasks go with it, a public one's stay for everyone; its recordings leave storage", async () => {
  f = await setup();
  const open = await createChannel(f.db, f.owner.id, f.org.id, { name: "aberto" });
  const closed = await createChannel(f.db, f.owner.id, f.org.id, { name: "fechado", visibility: "private" });
  const task = (n: number, channelId: string) => ({
    orgId: f.org.id,
    number: n,
    title: `Tarefa ${n}`,
    channelId,
    createdByType: "person",
    createdById: f.owner.id,
  });
  const [publicTask, restrictedTask] = await f.db
    .insert(schema.issues)
    .values([task(1, open.id), { ...task(2, closed.id), restricted: true }])
    .returning();
  const [sharedFile] = await f.db
    .insert(schema.artifacts)
    .values({
      orgId: f.org.id,
      title: "Shared file from the closed channel",
      kind: "document",
      channelId: closed.id,
      share: "everyone",
      createdByType: "person",
      createdById: f.owner.id,
      updatedByType: "person",
      updatedById: f.owner.id,
    })
    .returning();
  if (!publicTask || !restrictedTask || !sharedFile) throw new Error("Missing search sources");
  const docs = () =>
    f.db
      .select({ channelIds: schema.searchDocuments.channelIds })
      .from(schema.searchDocuments)
      .where(inArray(schema.searchDocuments.sourceId, [restrictedTask.id, sharedFile.id]));
  await indexSource(f.context, { orgId: f.org.id, kind: "issue", sourceId: publicTask.id });
  await indexSource(f.context, { orgId: f.org.id, kind: "issue", sourceId: restrictedTask.id });
  await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: sharedFile.id });
  expect(await docs()).toEqual(expect.arrayContaining([{ channelIds: [restrictedTask.id] }, { channelIds: [] }]));
  const blobs = f.artifactDeps.blobs;
  await (await blobs.forConfig(f.org.id, null)).put("voice/clip-1", new Uint8Array([1]), { contentType: "audio/webm" });
  await f.db.insert(schema.voiceClips).values({
    orgId: f.org.id,
    channelId: closed.id,
    userId: f.owner.id,
    clientId: "clip-1",
    blobKey: "voice/clip-1",
    contentType: "audio/webm",
    size: 1,
    durationMs: 1000,
    peaks: [],
    status: "sent",
  });
  await remove(open.id, "aberto");
  await remove(closed.id, "fechado");
  await purgeChannel({ db: f.db, blobs }, f.org.id, open.id);
  await purgeChannel({ db: f.db, blobs }, f.org.id, closed.id);
  const left = await f.db.select().from(schema.issues).where(eq(schema.issues.orgId, f.org.id));
  expect(left.map((i) => [i.number, i.channelId])).toEqual([[1, null]]);
  expect(await docs()).toEqual([]);
  await drainOutbox(f.db, f.handlers);
  expect(
    await f.db
      .select({ channelIds: schema.searchDocuments.channelIds })
      .from(schema.searchDocuments)
      .where(eq(schema.searchDocuments.sourceId, publicTask.id)),
  ).toEqual([{ channelIds: [] }]);
  const [clip] = await f.db.select().from(schema.voiceClips).where(eq(schema.voiceClips.clientId, "clip-1"));
  expect(clip?.audioDeletedAt).not.toBeNull();
  expect(await (await blobs.forConfig(f.org.id, null)).get("voice/clip-1")).toBeNull();
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "channel purge removes a restricted task document committed while it waits for the task",
  async () => {
    f = await setup();
    const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "closed", visibility: "private" });
    const [task] = await f.db
      .insert(schema.issues)
      .values({
        orgId: f.org.id,
        number: 1,
        title: "Restricted task",
        channelId: room.id,
        restricted: true,
        createdByType: "person",
        createdById: f.owner.id,
      })
      .returning();
    if (!task) throw new Error("Missing restricted task");
    await remove(room.id, "closed");

    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const index = await f.search.forOrg(f.org.id);
    const indexing = indexSource(
      {
        ...f.context,
        search: {
          async forOrg() {
            return {
              ...index,
              async upsert(docs, validate) {
                await index.upsert(docs, async (tx, doc) => {
                  if (!validate || !(await validate(tx, doc))) return false;
                  const [writer] = rowsOf<{ pid: number }>(await tx.execute(sql`select pg_backend_pid() as pid`));
                  if (!writer) throw new Error("Missing index writer connection");
                  locked.resolve(writer.pid);
                  await release.promise;
                  return true;
                });
              },
            };
          },
        },
      },
      { orgId: f.org.id, kind: "issue", sourceId: task.id },
    );
    let purging: Promise<void> | undefined;
    try {
      const pid = await Promise.race([
        locked.promise,
        indexing.then(() => {
          throw new Error("Index writer did not lock the restricted task");
        }),
      ]);
      purging = purgeChannel({ db: f.db }, f.org.id, room.id);
      const deadline = Date.now() + 5000;
      let blocked = false;
      while (Date.now() < deadline && !blocked) {
        const [result] = rowsOf<{ blocked: boolean }>(
          await f.db.execute(sql`select exists (
            select 1 from pg_stat_activity
            where datname = current_database() and ${pid} = any(pg_blocking_pids(pg_stat_activity.pid))
          ) as blocked`),
        );
        blocked = result?.blocked === true;
        if (!blocked) await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([indexing, purging]);
    }
    expect(await f.db.select().from(schema.issues).where(eq(schema.issues.id, task.id))).toEqual([]);
    expect(
      await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, task.id)),
    ).toEqual([]);
  },
  20_000,
);
