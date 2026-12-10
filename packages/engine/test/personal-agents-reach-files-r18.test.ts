import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createArtifact,
  createChannel,
  createToolGateway,
  drainOutbox,
  getMigration,
  insertMessage,
  saveStorage,
  startMigration,
  type ToolContext,
  type ToolSource,
  testStorage,
} from "../src";
import { createFileArtifact } from "../src/artifacts";
import { issueFromMessage, listIssueActivity, updateIssue } from "../src/issues";
import { createCommentToolSource } from "../src/live/comment-tools";
import { openFileConversation } from "../src/live/conversation";
import { createLiveFile } from "../src/live/create";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { instanceStoredBytes } from "../src/storage";
import { addMember, type Fixture, setup } from "./fixtures";

/*
 * Round 18, files and the Drive (ADR 0283 §13): the instance's stored bytes leave held files out as each workspace's
 * meters do; a migration uploads before it decides and deletes a copy it may not keep; a task's file events count the
 * files shown; a file's comments are numbered among the ones the run may read.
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

/** A table `title` in `channelId` whose version run `runId` wrote. */
async function fileBy(runId: string, channelId: string, title: string) {
  const file = await createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
    title,
    channelId,
    content: { kind: "table", columns: ["Mês"], rows: [["Março"]] },
  });
  await f.db.update(schema.artifactVersions).set({ runId }).where(eq(schema.artifactVersions.artifactId, file.id));
  return file;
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

const plainFile = (channelId: string, title: string) =>
  createArtifact(f.artifactDeps, person(f.owner.id), f.org.id, {
    title,
    channelId,
    content: { kind: "table", columns: ["Mês"], rows: [["Abril"]] },
  });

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

describe("round 18: files and the Drive", () => {
  test("the instance's stored bytes leave held files out: a workspace with only held bytes is not counted", async () => {
    f = await setup();
    const w = await world();
    const before = await instanceStoredBytes(f.db);
    await fileBy(w.held.runId, f.general.id, "Relatório");
    expect(await instanceStoredBytes(f.db)).toEqual(before);
  });

  test("a migration that finds the file held after uploading deletes the copy it made", async () => {
    f = await setup();
    const w = await world();
    const producer = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(f.general.id) });
    const file = await fileBy(producer.runId, f.general.id, "Plano");
    expect((await testStorage(f.storage, f.owner.id, f.org.id, bucket)).ok).toBe(true);
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: bucket });
    const realGet = f.platformBlobs.get;
    f.platformBlobs.get = async (key) => {
      const got = await realGet(key);
      if (key.includes(file.id)) await absorb(f.db, f.org.id, producer.runId, { reached: true });
      return got;
    };
    await startMigration(f.storage, f.owner.id, f.org.id);
    await drainOutbox(f.db, f.handlers);
    f.platformBlobs.get = realGet;
    expect(await getMigration(f.db, f.owner.id, f.org.id)).toMatchObject({ status: "done" });
    const [v] = await f.db
      .select()
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, file.id));
    expect(v?.storageConfigId ?? null).toBeNull();
    expect(f.s3.buckets.get("acme-files")?.size ?? 0).toBe(0);
  });

  test("a task's file event counts the files shown to its reader", async () => {
    f = await setup();
    const w = await world();
    const held = await fileBy(w.held.runId, f.general.id, "Relatório segredo-191");
    const open = await plainFile(f.general.id, "Ata aberta");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "Tarefa",
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const issue = await issueFromMessage(deps, w.carla.id, f.org.id, said.id);
    await updateIssue(deps, person(w.carla.id), f.org.id, issue.id, { addFiles: [held.id, open.id] });
    const erin = await member("erin");
    const linked = (await listIssueActivity(f.db, person(erin.id), f.org.id, issue.id)).find(
      (a) => a.event === "artifact_linked",
    );
    expect(linked?.text).toBe("attached a file");
  });

  test("a file's comments are numbered among the ones the run may read; a withheld one shows nothing", async () => {
    f = await setup();
    const w = await world();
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
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: at.channelId,
      threadId: at.rootId,
      author: { type: "person", userId: w.carla.id },
      body: "segredo-192",
      audience: await everyoneIn(f.general.id),
      meta: pin("1", 0.123),
    });
    // A held comment whose row still names its pin (as a row from before the meta allowlist could): past the gate's
    // trigger for that one statement.
    await f.db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(schema.messages)
        .set({ meta: pin("1", 0.123) })
        .where(eq(schema.messages.id, held.id));
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: at.channelId,
      threadId: at.rootId,
      author: { type: "person", userId: w.carla.id },
      body: "aberto-193",
      meta: pin("2", 0.456),
    });
    const ctx = { ...(await runOf(f.agent.id, f.owner.id, at.channelId, "@dev?")), threadRootId: at.rootId };
    const tools = [createCommentToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub })];
    const first = await use(tools, ctx, "look_at_comment", { comment: "1" });
    expect(first.content).toContain("aberto-193");
    expect(first.content).not.toContain("12.3%");
    expect((await use(tools, ctx, "look_at_comment", { comment: "2" })).isError).toBe(true);
  });
});
