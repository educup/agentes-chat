import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createArtifact,
  createChannel,
  createToolGateway,
  insertMessage,
  saveStorage,
  startMigration,
  type ToolContext,
  type ToolSource,
  testStorage,
} from "../src";
import { createFileArtifact } from "../src/artifacts";
import { putAsset } from "../src/live/assets";
import { createCommentToolSource } from "../src/live/comment-tools";
import { openFileConversation } from "../src/live/conversation";
import { createLiveFile } from "../src/live/create";
import { resolveComment } from "../src/live/resolve";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { runMigration } from "../src/storage";
import { addMember, type Fixture, setup } from "./fixtures";

/*
 * Round 19, files and the Drive (ADR 0283 §13): resolving a comment is bound by a reached run's audience, a new pin is
 * numbered among the comments the run reads, and a storage migration says nothing of a file that became held.
 */

let f: Fixture;
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await f?.close();
});

const MODEL = { model: "claude-sonnet-5-5" };
const person = (userId: string) => ({ type: "person" as const, userId });

async function member(name: string) {
  const user = await addMember(f.db, f.org.id, "member", name);
  await assignHandle(f.db, f.org.id, user.id);
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: user.id });
  return user;
}

async function runOf(agentId: string, userId: string, channelId: string, body = "x"): Promise<ToolContext> {
  const trigger = await insertMessage(f.db, { orgId: f.org.id, channelId, author: { type: "person", userId }, body });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
}

const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);
const _runRow = async (id: string) =>
  (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
const _codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

/**
 * Bruno with a personal agent Dot, a private #finance he and Carla read, and a run of Dot's that reached something
 * private and kept #general's readers of now as its audience (`held`).
 */
async function world() {
  const bruno = await member("bruno");
  const carla = await member("carla");
  const dot = await createAgent(f.db, bruno.id, f.org.id, { name: "Dot", handle: "dot", scope: "personal" }, MODEL);
  const finance = await createChannel(f.db, bruno.id, f.org.id, { name: "finance", visibility: "private" });
  await addChannelMember(f.db, bruno.id, f.org.id, finance.id, { userId: carla.id });
  const held = await runOf(dot.id, bruno.id, f.general.id);
  await absorb(f.db, f.org.id, held.runId, { audience: await everyoneIn(f.general.id), reached: true });
  return { bruno, carla, dot, finance, held };
}

/** A live canvas `title` in `channelId` with changes run `runId` made, compacted into its document since. */
async function _liveBy(runId: string, channelId: string, title: string, by = f.owner.id) {
  const file = await createLiveFile(f.artifactDeps, person(by), f.org.id, { kind: "canvas", title, channelId });
  await f.db
    .update(schema.liveDocs)
    .set({ foldedRunIds: [runId] })
    .where(eq(schema.liveDocs.artifactId, file.id));
  return file;
}

const _plainFile = (channelId: string, title: string) =>
  createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
    title,
    channelId,
    content: { kind: "table", columns: ["Mês"], rows: [["Abril"]] },
  });

const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const _agentRow = async (id: string) => (await f.db.select().from(schema.agents).where(eq(schema.agents.id, id)))[0];

async function use(sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown> = {}) {
  const res = await createToolGateway({ sources }).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
  return res.output as { content: string; isError?: boolean };
}

const bucket = {
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "acme-files",
  prefix: "agentes",
  pathStyle: true,
  accessKeyId: "AKIATEST",
  secretAccessKey: "secret-test-key-123456",
};

const codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

/** A picture in #general with its own conversation, and a pinned comment in it. */
async function pictureWithComment(by: string) {
  const picture = await createFileArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
    title: "logo",
    name: "logo.png",
    bytes: PNG,
    contentType: "image/png",
    channelId: f.general.id,
  });
  const at = await openFileConversation(f.artifactDeps, f.owner.id, f.org.id, picture.id);
  const pin = (label: string, x: number) => ({
    liveRef: { artifactId: picture.id, kind: "image", title: "logo", selection: { label, mark: { x, y: 0.5 } } },
  });
  const comment = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: at.channelId,
    threadId: at.rootId,
    author: { type: "person", userId: by },
    body: "olhem aqui",
    meta: pin("1", 0.2),
  });
  return { picture, at, pin, comment };
}

describe("round 19: files and the Drive", () => {
  test("a reached run resolves no comment where someone outside its audience reads", async () => {
    f = await setup();
    const w = await world();
    const { at, comment } = await pictureWithComment(w.carla.id);
    await member("erin");
    // Personal agents join no file's conversation today: the call is made directly, as the tool would.
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: at.channelId, agentId: w.dot.id });
    const actor = { type: "agent" as const, agentId: w.dot.id, runId: w.held.runId };
    expect(await codeOf(resolveComment({ db: f.db, pubsub: f.pubsub }, actor, f.org.id, comment.id, true))).not.toBe(
      "none",
    );
    const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, comment.id));
    expect((row?.meta as Record<string, unknown> | undefined)?.resolved).toBeUndefined();
  });

  test("a pin the run adds is numbered after the comments it may read", async () => {
    f = await setup();
    const w = await world();
    const { at, pin } = await pictureWithComment(w.carla.id);
    // The first pin is held, its row still naming its pin (past the gate's trigger for that one statement).
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: at.channelId,
      threadId: at.rootId,
      author: { type: "person", userId: w.carla.id },
      body: "segredo-201",
      audience: await everyoneIn(f.general.id),
      meta: pin("2", 0.4),
    });
    await f.db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(schema.messages)
        .set({ meta: pin("2", 0.4) })
        .where(eq(schema.messages.id, held.id));
    });
    const ctx = { ...(await runOf(f.agent.id, f.owner.id, at.channelId, "@dev?")), threadRootId: at.rootId };
    const tools = [createCommentToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub })];
    const out = await use(tools, ctx, "comment_on_file", { text: "e aqui", x: 0.8, y: 0.8 });
    expect(out.isError).toBeFalsy();
    const [mine] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, at.channelId), eq(schema.messages.authorAgentId, f.agent.id)));
    const label = (mine?.meta as { liveRef?: { selection?: { label?: string } } } | undefined)?.liveRef?.selection
      ?.label;
    expect(label).toBe("2");
  });

  test("a migration says nothing of a file that became held, and goes on past a batch of them", async () => {
    f = await setup();
    const w = await world();
    const producer = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(f.general.id) });
    // Two canvases with a picture each; the first one's producer reaches something private as its bytes are read.
    const turned = await createLiveFile(f.artifactDeps, person(f.owner.id), f.org.id, {
      kind: "canvas",
      title: "A",
      channelId: f.general.id,
    });
    await f.db
      .update(schema.liveDocs)
      .set({ foldedRunIds: [producer.runId] })
      .where(eq(schema.liveDocs.artifactId, turned.id));
    const other = await createLiveFile(f.artifactDeps, person(f.owner.id), f.org.id, {
      kind: "canvas",
      title: "B",
      channelId: f.general.id,
    });
    for (const id of [turned.id, other.id]) {
      await putAsset(f.artifactDeps, person(f.owner.id), f.org.id, id, {
        bytes: PNG,
        contentType: "image/png",
        source: "upload",
      });
    }
    // Only the pictures are left to move: the versions are on the bucket already.
    expect((await testStorage(f.storage, f.owner.id, f.org.id, bucket)).ok).toBe(true);
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: bucket });
    const [config] = await f.db.select().from(schema.storageConfigs).where(eq(schema.storageConfigs.orgId, f.org.id));
    await f.db.update(schema.artifactVersions).set({ storageConfigId: config?.id ?? null });
    const realGet = f.platformBlobs.get;
    f.platformBlobs.get = async (key) => {
      const got = await realGet(key);
      if (key.includes(turned.id)) await absorb(f.db, f.org.id, producer.runId, { reached: true });
      return got;
    };
    await startMigration(f.storage, f.owner.id, f.org.id);
    const [m] = await f.db.select().from(schema.storageMigrations).where(eq(schema.storageMigrations.orgId, f.org.id));
    if (!m) throw new Error("no migration");
    await runMigration(f.storage, m.id, { batch: 1 });
    f.platformBlobs.get = realGet;
    const [done] = await f.db.select().from(schema.storageMigrations).where(eq(schema.storageMigrations.id, m.id));
    expect(done?.status).toBe("done");
    expect(done?.copied).toBe(done?.total);
    const assets = await f.db.select().from(schema.liveAssets);
    expect(assets.find((a) => a.artifactId === turned.id)?.storageConfigId ?? null).toBeNull();
    expect(assets.find((a) => a.artifactId === other.id)?.storageConfigId).toBe(config?.id);
  });
});
