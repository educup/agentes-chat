import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { agentOrigin } from "@agenteschat/live";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createArtifact,
  createChannel,
  createContextToolSource,
  createToolGateway,
  drainOutbox,
  getArtifact,
  getMigration,
  indexSource,
  insertMessage,
  openPersonAgentDm,
  postPersonMessage,
  saveStorage,
  startMigration,
  type ToolContext,
  type ToolSource,
  testStorage,
} from "../src";
import { duplicateLiveFile, renameArtifact } from "../src/artifacts";
import { requireChannelAccess } from "../src/channels";
import { issueWorkBrief } from "../src/issue-work";
import { issueFromMessage } from "../src/issues";
import { copyAssetFrom, putAsset } from "../src/live/assets";
import { ensureFileConversation, fileConversationBrief } from "../src/live/conversation";
import { createLiveFile } from "../src/live/create";
import { operatorAccess } from "../src/operator-people";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import { admitFile } from "../src/personal-agents/admit";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { addMember, type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile, openApp, setCell, until } from "./live-fixtures";

/*
 * Round 15, files and the Drive (ADR 0283 §13): one producer predicate, copies and derivatives carry their producers,
 * assets pass the gate before they are stored, held bytes stay in the platform's storage, and every secondary reader
 * (file conversations, attachments, tasks, events, live sockets, search, the operator) keeps a held file to its audience.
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

async function use(sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown> = {}) {
  const res = await createToolGateway({ sources }).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
  return res.output as { content: string; isError?: boolean };
}

const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);
const runRow = async (id: string) => (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
const codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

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
async function liveBy(runId: string, channelId: string, title: string, by = f.owner.id) {
  const file = await createLiveFile(f.artifactDeps, person(by), f.org.id, { kind: "canvas", title, channelId });
  await f.db
    .update(schema.liveDocs)
    .set({ foldedRunIds: [runId] })
    .where(eq(schema.liveDocs.artifactId, file.id));
  return file;
}

const plainFile = (channelId: string, title: string) =>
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

describe("round 15: one producer predicate (F9, F11)", () => {
  test("an unreached personal run's file reads as a workspace agent's; a reached one with no audience, as no one's", async () => {
    f = await setup();
    const w = await world();
    const unreached = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, unreached.runId, { audience: await everyoneIn(f.general.id) });
    expect((await runRow(unreached.runId))?.personalReached).toBe(false);
    const free = await fileBy(unreached.runId, f.general.id, "Plano livre");
    const shared = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev plano?");
    expect(await admitFile(f.db, f.org.id, shared.runId, free.id)).toBe(true);
    // Reached, keeping no audience: it holds no one.
    const bare = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, bare.runId, { reached: true });
    expect((await runRow(bare.runId))?.personalAudience ?? null).toBeNull();
    const closed = await fileBy(bare.runId, f.general.id, "Plano fechado");
    expect(await admitFile(f.db, f.org.id, shared.runId, closed.id)).toBe(false);
    expect(await codeOf(getArtifact(f.artifactDeps, person(w.carla.id), f.org.id, closed.id))).toBe("not_found");
  });

  test("a file lookup refused for a personal run marks it reached for nothing", async () => {
    f = await setup();
    const w = await world();
    const board = await createChannel(f.db, f.owner.id, f.org.id, { name: "board", visibility: "private" });
    const file = await plainFile(board.id, "Ata do conselho");
    const dm = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, w.dot.id);
    const ctx = await runOf(w.dot.id, w.bruno.id, dm.id, "a ata?");
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: dm.id, runId: ctx.runId };
    expect(await codeOf(getArtifact(f.artifactDeps, actor, f.org.id, file.id))).not.toBe("none");
    expect((await runRow(ctx.runId))?.personalReached).toBe(false);
  });
});

describe("round 15: secondary readers (F4, F5, F6, F10)", () => {
  test("a file's conversation is read only inside its audience, and a workspace run's brief names no held file", async () => {
    f = await setup();
    const w = await world();
    const file = await liveBy(w.held.runId, f.general.id, "Quadro segredo-161");
    const conversation = await ensureFileConversation(f.db, file.id);
    const erin = await member("erin");
    await requireChannelAccess(f.db, w.carla.id, f.org.id, conversation.channelId);
    expect(await codeOf(requireChannelAccess(f.db, erin.id, f.org.id, conversation.channelId))).not.toBe("none");
    const [root] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, conversation.rootId));
    const shared = await runOf(f.agent.id, f.owner.id, conversation.channelId, "@dev?");
    const brief = await fileConversationBrief(f.db, f.org.id, root?.meta, f.agent.id, shared.runId);
    expect(brief ?? "").not.toContain("segredo-161");
  });

  test("attachments, tasks and their briefs carry a held file's title only inside its audience", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-162");
    const erin = await member("erin");
    const deps = { db: f.db, pubsub: f.pubsub };
    // Erin isn't in its audience; Carla is, but Erin reads #general.
    for (const who of [erin.id, w.carla.id]) {
      expect(
        await codeOf(postPersonMessage(deps, who, f.org.id, f.general.id, { body: "olha", attachments: [file.id] })),
      ).toBe("message.attachment_not_found");
    }
    // A message that carries it already (written before Erin joined) becomes a task without it.
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "Tarefa do relatório",
      meta: { artifacts: [{ id: file.id, version: 1 }] },
    });
    const issue = await issueFromMessage(deps, w.carla.id, f.org.id, said.id);
    const [row] = await f.db.select().from(schema.issues).where(eq(schema.issues.id, issue.id));
    expect(row?.artifactIds ?? []).not.toContain(file.id);
    // A task that links it: a brief for no run names it not.
    await f.db
      .update(schema.issues)
      .set({ artifactIds: [file.id] })
      .where(eq(schema.issues.id, issue.id));
    expect(await issueWorkBrief(f.db, f.org.id, issue.id)).not.toContain("segredo-162");
  });

  test("a held file's card goes live only inside its audience, and its rename's audit names no title", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-163");
    const erin = await member("erin");
    const event = { type: "artifact.updated" as const, channelId: f.general.id, artifact: file };
    const view = await channelActivityForViewers(f.db, f.org.id, event);
    expect(view(erin.id)).toBeNull();
    expect(view(w.carla.id)).not.toBeNull();
    await renameArtifact(f.artifactDeps, person(w.carla.id), f.org.id, file.id, "Relatório segredo-164");
    const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "artifact.renamed"));
    expect(JSON.stringify(audit)).not.toContain("segredo-16");
  });

  test("the operator's access explanation finds no held file, not even for someone outside its audience", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-165");
    const erin = await member("erin");
    // Seventeenth round: an operator learns nothing of a held file, not even that it exists.
    expect(await operatorAccess(f.db, f.org.id, { userId: erin.id, targetKind: "file", targetId: file.id })).toBeNull();
  });
});

describe("round 15: copies and assets (F2, F3)", () => {
  test("a duplicate keeps the original's producers: a later member reads neither", async () => {
    f = await setup();
    const w = await world();
    const file = await liveBy(w.held.runId, f.general.id, "Quadro segredo-166");
    const copy = await duplicateLiveFile(f.artifactDeps, person(w.carla.id), f.org.id, file.id);
    const erin = await member("erin");
    expect(await codeOf(getArtifact(f.artifactDeps, person(erin.id), f.org.id, copy.id))).toBe("not_found");
    expect((await getArtifact(f.artifactDeps, person(w.carla.id), f.org.id, copy.id)).title).toBe(copy.title);
  });

  test("a picture copied from a held file goes nowhere someone outside its audience reads", async () => {
    f = await setup();
    const w = await world();
    const source = await liveBy(w.held.runId, f.general.id, "Fonte");
    const asset = await putAsset(f.artifactDeps, person(f.owner.id), f.org.id, source.id, {
      bytes: PNG,
      contentType: "image/png",
      source: "upload",
    });
    await member("erin");
    const target = await createLiveFile(f.artifactDeps, person(w.carla.id), f.org.id, {
      kind: "canvas",
      title: "Destino",
      channelId: f.general.id,
    });
    expect(
      await codeOf(
        copyAssetFrom(f.artifactDeps, person(w.carla.id), f.org.id, target.id, {
          fileId: source.id,
          assetId: asset.id,
        }),
      ),
    ).toBe("personal_agent.file_audience");
    expect(await f.db.select().from(schema.liveAssets).where(eq(schema.liveAssets.artifactId, target.id))).toEqual([]);
  });

  test("a held run's picture is refused before it is stored where someone outside its audience reads", async () => {
    f = await setup();
    const w = await world();
    const target = await createLiveFile(f.artifactDeps, person(w.bruno.id), f.org.id, {
      kind: "canvas",
      title: "Mural",
      channelId: f.general.id,
    });
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    // Erin reads #general and isn't in it.
    await member("erin");
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: f.general.id, runId: ctx.runId };
    expect(
      await codeOf(
        putAsset(f.artifactDeps, actor, f.org.id, target.id, { bytes: PNG, contentType: "image/png", source: "drawn" }),
      ),
    ).toBe("personal_agent.file_audience");
    expect(await f.db.select().from(schema.liveAssets).where(eq(schema.liveAssets.artifactId, target.id))).toEqual([]);
  });
});

describe("round 15: storage, live sockets, the index (F1, F7, F8)", () => {
  const bucket = {
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket: "acme-files",
    prefix: "agentes",
    pathStyle: true,
    accessKeyId: "AKIATEST",
    secretAccessKey: "secret-test-key-123456",
  };

  test("a held run's bytes stay in the platform's storage, and a migration to the workspace's bucket leaves them", async () => {
    f = await setup();
    const w = await world();
    const dm = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, w.dot.id);
    const ctx = await runOf(w.dot.id, w.bruno.id, dm.id);
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: dm.id, runId: ctx.runId };
    const before = await createArtifact(f.artifactDeps, actor, f.org.id, {
      title: "Antes",
      content: { kind: "table", columns: ["a"], rows: [["1"]] },
    });
    expect((await testStorage(f.storage, f.owner.id, f.org.id, bucket)).ok).toBe(true);
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: bucket });
    const after = await createArtifact(f.artifactDeps, actor, f.org.id, {
      title: "Depois",
      content: { kind: "table", columns: ["a"], rows: [["2"]] },
    });
    const versions = await f.db.select().from(schema.artifactVersions);
    expect(versions.find((v) => v.artifactId === after.id)?.storageConfigId ?? null).toBeNull();
    await startMigration(f.storage, f.owner.id, f.org.id);
    await drainOutbox(f.db, f.handlers);
    expect(await getMigration(f.db, f.owner.id, f.org.id)).toMatchObject({ status: "done" });
    const moved = await f.db.select().from(schema.artifactVersions);
    expect(moved.find((v) => v.artifactId === before.id)?.storageConfigId ?? null).toBeNull();
    expect(f.s3.buckets.get("acme-files")?.size ?? 0).toBe(0);
  });

  test("a reached run's live change reaches no open socket outside its audience, on another replica too", async () => {
    f = await setup();
    const w = await world();
    const file = await makeLiveFile(f, "spreadsheet", { channelId: w.finance.id });
    const erin = await member("erin");
    // Erin was shared the file, opened it, and the sharing was taken back: her socket is still open.
    await f.db
      .update(schema.artifacts)
      .set({ share: "people", shareUserIds: [erin.id] })
      .where(eq(schema.artifacts.id, file.id));
    const server = liveDocsFor(f, "server");
    const worker = liveDocsFor(f, "worker");
    stops.push(
      () => server.stop(),
      () => worker.stop(),
    );
    const web = await openApp(server, f.org.id, file.id, erin.id);
    stops.push(async () => web.leave());
    await until(() => web.controls.some((c) => c.type === "live.ready"), "Erin's socket");
    await f.db
      .update(schema.artifacts)
      .set({ share: "conversation", shareUserIds: [] })
      .where(eq(schema.artifacts.id, file.id));
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id);
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    await worker.edit(f.org.id, file.id, agentOrigin(w.dot.id, ctx.runId), (doc) => setCell(doc, 0, 0, "segredo-167"));
    await until(() => web.closed.length > 0, "Erin's socket closed");
    expect(JSON.stringify(web.doc.toJSON())).not.toContain("segredo-167");
  });

  test("a file indexed before its producer reached something private never takes a visible one's place", async () => {
    f = await setup();
    const w = await world();
    const visible = await plainFile(f.general.id, "Previsão gama");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: visible.id });
    await new Promise((r) => setTimeout(r, 5));
    const producer = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(f.general.id) });
    const stale = await fileBy(producer.runId, f.general.id, "Previsão gama gama segredo-168");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: stale.id });
    await absorb(f.db, f.org.id, producer.runId, { reached: true });
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev previsão?");
    const found = await use([createContextToolSource(f.context)], ctx, "search_context", {
      query: "Previsão gama",
      kinds: ["file"],
      limit: 1,
    });
    expect(found.content).toContain(visible.id);
    expect(found.content).not.toContain(stale.id);
  });
});
