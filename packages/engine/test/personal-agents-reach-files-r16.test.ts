import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { agentOrigin } from "@agenteschat/live";
import {
  addChannelMember,
  assignHandle,
  buildRunContext,
  createAgent,
  createArtifact,
  createChannel,
  drainOutbox,
  indexSource,
  insertMessage,
  listMessages,
  openPersonAgentDm,
  setPersonalAgentReach,
  type ToolContext,
} from "../src";
import { listAudit } from "../src/agent-audit";
import {
  deleteArtifact,
  duplicateLiveFile,
  purgeArtifactNow,
  REMOVED_FILE_TITLE,
  shareArtifact,
  updateArtifact,
} from "../src/artifacts";
import { issueFromMessage, listIssueActivity } from "../src/issues";
import { orgLimitsView } from "../src/limits";
import { putAsset } from "../src/live/assets";
import { createLiveFile } from "../src/live/create";
import { operatorResolve } from "../src/operator-lookups";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { searchForUser } from "../src/search";
import { addMember, type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile, openApp, setCell } from "./live-fixtures";

/*
 * Round 16, files and the Drive (ADR 0283 §13): live edits reach the hosted document only once stored with their
 * producer, file references in messages pass file admission, copies validate their destination before any byte, and
 * titles, sizes and ids of held files stay out of activity, audit, usage, operator lookups and events.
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

const agentRow = async (id: string) => (await f.db.select().from(schema.agents).where(eq(schema.agents.id, id)))[0];

describe("round 16: live documents (H2)", () => {
  test("an agent's change reaches the hosted document only once it is stored with its producer", async () => {
    f = await setup();
    const file = await makeLiveFile(f, "spreadsheet", { channelId: f.general.id });
    const docs = liveDocsFor(f, "server");
    stops.push(() => docs.stop());
    const runId = crypto.randomUUID();
    let during = "";
    await docs.edit(f.org.id, file.id, agentOrigin(f.agent.id, runId), async (doc) => {
      setCell(doc, 0, 0, "segredo-171");
      const { state } = await docs.state(f.org.id, file.id);
      during = Buffer.from(state).toString("latin1");
    });
    expect(during).not.toContain("segredo-171");
    const after = Buffer.from((await docs.state(f.org.id, file.id)).state).toString("latin1");
    expect(after).toContain("segredo-171");
  });

  test("a socket of someone outside a held file's audience gets none of its state", async () => {
    f = await setup();
    const w = await world();
    const file = await makeLiveFile(f, "spreadsheet", { channelId: f.general.id });
    await f.db
      .update(schema.liveDocs)
      .set({ foldedRunIds: [w.held.runId] })
      .where(eq(schema.liveDocs.artifactId, file.id));
    const erin = await member("erin");
    const docs = liveDocsFor(f, "server");
    stops.push(() => docs.stop());
    expect(await codeOf(openApp(docs, f.org.id, file.id, erin.id))).toBe("artifact.not_found");
  });
});

describe("round 16: file references in messages (H3)", () => {
  test("a workspace run's history keeps no title or selection of a held file a message names", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-172");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "olhem isto",
      meta: {
        artifacts: [{ id: file.id, title: "Relatório segredo-172", version: 1 }],
        liveRef: { artifactId: file.id, kind: "canvas", title: "Relatório segredo-172", selection: { label: "x" } },
      },
    });
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev o que acham?");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    const agent = await agentRow(f.agent.id);
    if (!run || !agent) throw new Error("no run");
    const prompt = JSON.stringify(await buildRunContext(f.db, run, agent, { maxMessages: 30 }));
    expect(prompt).toContain("olhem isto");
    expect(prompt).not.toContain("segredo-172");
  });
});

describe("round 16: copies (H4, M3, M5)", () => {
  test("a duplicate refused for its destination writes none of its pictures first", async () => {
    f = await setup();
    const w = await world();
    const file = await liveBy(w.held.runId, f.general.id, "Quadro");
    await putAsset(f.artifactDeps, person(f.owner.id), f.org.id, file.id, {
      bytes: PNG,
      contentType: "image/png",
      source: "upload",
    });
    await member("erin");
    const assetKeys = () => [...f.platformBlobs.objects.keys()].filter((k) => k.includes("/assets/")).length;
    const before = assetKeys();
    expect(await codeOf(duplicateLiveFile(f.artifactDeps, person(w.carla.id), f.org.id, file.id))).toBe(
      "personal_agent.file_audience",
    );
    expect(assetKeys()).toBe(before);
  });

  test("a non-live copy of a file another reached run wrote into is refused before its bytes are read", async () => {
    f = await setup();
    const w = await world();
    const withDot = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, w.dot.id);
    const producer = await runOf(w.dot.id, w.bruno.id, w.finance.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const file = await createArtifact(f.artifactDeps, person(w.bruno.id), f.org.id, {
      title: "Planilha segredo-173",
      channelId: withDot.id,
      content: { kind: "table", columns: ["Mês"], rows: [["Maio"]] },
    });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: producer.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot traz a planilha");
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id) });
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: w.finance.id, runId: ctx.runId };
    const before = (await f.db.select().from(schema.artifacts)).length;
    expect(await codeOf(shareArtifact(f.artifactDeps, actor, f.org.id, file.id, { requesterUserId: w.bruno.id }))).toBe(
      "personal_agent.file_audience",
    );
    expect((await f.db.select().from(schema.artifacts)).length).toBe(before);
  });

  test("a share refused for where the file is marks the run reached for nothing", async () => {
    f = await setup();
    const w = await world();
    const board = await createChannel(f.db, f.owner.id, f.org.id, { name: "board", visibility: "private" });
    const file = await plainFile(board.id, "Ata");
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot traz a ata");
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: f.general.id, runId: ctx.runId };
    expect(
      await codeOf(shareArtifact(f.artifactDeps, actor, f.org.id, file.id, { requesterUserId: w.bruno.id })),
    ).not.toBe("none");
    expect((await runRow(ctx.runId))?.personalReached).toBe(false);
  });
});

describe("round 16: an edit refused marks nothing (M5)", () => {
  test("a personal run refused an edit of a private file it may only read is not reached by the attempt", async () => {
    f = await setup();
    const w = await world();
    const file = await createArtifact(f.artifactDeps, person(w.bruno.id), f.org.id, {
      title: "Orçamento",
      channelId: w.finance.id,
      content: { kind: "table", columns: ["Mês"], rows: [["Junho"]] },
    });
    await f.db.update(schema.artifacts).set({ agentBase: "view" }).where(eq(schema.artifacts.id, file.id));
    await setPersonalAgentReach({ db: f.db }, w.bruno.id, f.org.id, w.dot.id, {
      channels: { mode: "all" },
      dms: { mode: "all" },
    });
    const withDot = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, w.dot.id);
    const ctx = await runOf(w.dot.id, w.bruno.id, withDot.id, "muda o orçamento");
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: withDot.id, runId: ctx.runId };
    expect(
      await codeOf(
        updateArtifact(f.artifactDeps, actor, f.org.id, file.id, {
          content: { kind: "table", columns: ["Mês"], rows: [["Julho"]] },
        }),
      ),
    ).toBe("artifact.view_only");
    expect((await runRow(ctx.runId))?.personalReached).toBe(false);
  });
});

describe("round 16: titles, sizes and ids (M1, M2, M4, L)", () => {
  test("task activity and attachments show a held file to who is in its audience; its purged tombstone keeps no title", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-174");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "Tarefa",
      meta: { artifacts: [{ id: file.id, title: "Relatório segredo-174", version: 1 }] },
    });
    const issue = await issueFromMessage({ db: f.db, pubsub: f.pubsub }, w.carla.id, f.org.id, said.id);
    const erin = await member("erin");
    const asErin = { type: "person" as const, userId: erin.id };
    expect(JSON.stringify(await listIssueActivity(f.db, asErin, f.org.id, issue.id))).not.toContain("segredo-174");
    await deleteArtifact(f.artifactDeps, f.owner.id, f.org.id, file.id);
    expect(JSON.stringify(await listMessages(f.db, erin.id, f.org.id, f.general.id))).not.toContain("segredo-174");
    await purgeArtifactNow(f.artifactDeps, f.owner.id, f.org.id, file.id);
    const [row] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, file.id));
    expect(row?.title).toBe(REMOVED_FILE_TITLE);
    expect(JSON.stringify(await listIssueActivity(f.db, asErin, f.org.id, issue.id))).not.toContain("segredo-174");
  });

  test("the audit keeps no title of a held file, and an admin outside its audience reads none of its rows", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-175");
    await deleteArtifact(f.artifactDeps, f.owner.id, f.org.id, file.id);
    const rows = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, file.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain("segredo-175");
    const zed = await addMember(f.db, f.org.id, "admin", "zed");
    const seen = await listAudit(f.db, zed.id, f.org.id, {});
    expect(seen.rows.some((r) => JSON.stringify(r).includes(file.id))).toBe(false);
  });

  test("a member's usage, the operator's lookup and file events leave out a held file outside the viewer's audience", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-176");
    const erin = await member("erin");
    const forCarla = await orgLimitsView(f.db, w.carla.id, f.org.id);
    const forErin = await orgLimitsView(f.db, erin.id, f.org.id);
    expect(forErin.storage.usedBytes).toBeLessThan(forCarla.storage.usedBytes);
    expect(forErin.uploads.usedBytes24h).toBeLessThan(forCarla.uploads.usedBytes24h);
    expect(JSON.stringify(await operatorResolve(f.db, { ref: file.id }))).not.toContain(file.id);
    for (const event of [
      { type: "artifact.deleted" as const, channelId: f.general.id, artifactId: file.id },
      { type: "live.presence" as const, channelId: f.general.id, artifactId: file.id },
    ]) {
      const view = await channelActivityForViewers(f.db, f.org.id, event as never);
      expect(view(erin.id)).toBeNull();
      expect(view(w.carla.id)).not.toBeNull();
    }
  });

  test("a reached run's picture drops its file's search document, which never ranks for anyone meanwhile", async () => {
    f = await setup();
    const w = await world();
    const file = await createLiveFile(f.artifactDeps, person(w.bruno.id), f.org.id, {
      kind: "canvas",
      title: "Mural segredo-177",
      channelId: f.general.id,
    });
    await drainOutbox(f.db, f.handlers);
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    expect(
      await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, file.id)),
    ).toHaveLength(1);
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: f.general.id, runId: w.held.runId };
    await putAsset(f.artifactDeps, actor, f.org.id, file.id, { bytes: PNG, contentType: "image/png", source: "drawn" });
    // Before the reindex runs: Carla, in its audience, finds no stale document either.
    const found = await searchForUser(f.context, w.carla.id, f.org.id, { text: "Mural segredo-177", kinds: ["file"] });
    expect(found.map((h) => h.sourceId)).not.toContain(file.id);
    await drainOutbox(f.db, f.handlers);
    expect(
      await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, file.id)),
    ).toEqual([]);
  });
});
