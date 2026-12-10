import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { agentOrigin } from "@agenteschat/live";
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
  listMessages,
  openPersonAgentDm,
  saveStorage,
  setPersonalAgentReach,
  startMigration,
  type ToolContext,
  type ToolSource,
  testStorage,
} from "../src";
import { listAudit } from "../src/agent-audit";
import { createArtifactToolSource } from "../src/artifact-tools";
import { deleteArtifact, duplicateLiveFile, purgeArtifactNow } from "../src/artifacts";
import { folderByPath } from "../src/drive-folders";
import { issueFromMessage, listIssueActivity, updateIssue } from "../src/issues";
import { assertStorageRoom, orgMeters, storageUsage } from "../src/limits";
import { putAsset } from "../src/live/assets";
import { createLiveFile } from "../src/live/create";
import { missionFileRefs } from "../src/missions";
import { operatorAccess } from "../src/operator-people";
import { operatorAudit } from "../src/operator-workspace";
import { fileHasHeldProducer } from "../src/personal-agents/admit";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { artifactToolDetail } from "../src/tool-detail";
import { addMember, type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile, setCell } from "./live-fixtures";

/*
 * Round 17, files and the Drive (ADR 0283 §13): checks that guard a shared sink are atomic with its write (folders,
 * storage migration, the index), what is read of a live head is admitted as read, and a held file's title, existence
 * and size stay inside its audience after removal, purge, in tool labels, mission cards, operator views and totals.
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

describe("round 17: checks atomic with the write (H1, H2, R6)", () => {
  test("a reached run creates no Drive folder, and uses one there is", async () => {
    f = await setup();
    const w = await world();
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: f.general.id, runId: w.held.runId };
    expect(await codeOf(folderByPath(f.artifactDeps, actor, f.org.id, "Segredo-181"))).toBe(
      "personal_agent.file_audience",
    );
    const folders = await f.db.select().from(schema.driveFolders);
    expect(JSON.stringify(folders)).not.toContain("Segredo-181");
    const there = await folderByPath(f.artifactDeps, person(f.owner.id), f.org.id, "Relatórios");
    expect(await folderByPath(f.artifactDeps, actor, f.org.id, "Relatórios")).toBe(there);
  });

  test("a migration decides after it reads: a producer reached during the read keeps the file off the bucket", async () => {
    f = await setup();
    const w = await world();
    const producer = await runOf(w.dot.id, w.bruno.id, f.general.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(f.general.id) });
    const file = await fileBy(producer.runId, f.general.id, "Plano");
    expect(await fileHasHeldProducer(f.db, file.id)).toBe(false);
    expect((await testStorage(f.storage, f.owner.id, f.org.id, bucket)).ok).toBe(true);
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: bucket });
    // The producer reaches something private while the file's bytes are being read.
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
});

describe("round 17: what is read of a live head (H3)", () => {
  test("an edit is handed no change stored after its access check that its run may not read", async () => {
    f = await setup();
    const w = await world();
    const file = await makeLiveFile(f, "spreadsheet", { channelId: f.general.id });
    const worker = liveDocsFor(f, "worker");
    const server = liveDocsFor(f, "server");
    stops.push(
      () => worker.stop(),
      () => server.stop(),
    );
    // The server holds the file first, then a reached run's change lands from another process.
    await server.state(f.org.id, file.id);
    await worker.edit(f.org.id, file.id, agentOrigin(w.dot.id, w.held.runId), (doc) =>
      setCell(doc, 0, 0, "segredo-182"),
    );
    const shared = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev muda");
    let handed = false;
    const outcome = await codeOf(
      server.edit(f.org.id, file.id, agentOrigin(f.agent.id, shared.runId), () => {
        handed = true;
      }),
    );
    expect(outcome).toBe("artifact.not_found");
    expect(handed).toBe(false);
  });
});

describe("round 17: removed, purged, labeled (H4, H5, H6)", () => {
  test("a removed task attachment shows no title outside its audience, and its event leaves when all is hidden", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-183");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "Tarefa",
      meta: { artifacts: [{ id: file.id, title: "Relatório segredo-183", version: 1 }] },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const issue = await issueFromMessage(deps, w.carla.id, f.org.id, said.id);
    await updateIssue(deps, person(w.carla.id), f.org.id, issue.id, { removeFiles: [file.id] });
    const erin = await member("erin");
    const activity = await listIssueActivity(f.db, person(erin.id), f.org.id, issue.id);
    expect(JSON.stringify(activity)).not.toContain("segredo-183");
    expect(activity.some((a) => a.event === "artifact_unlinked")).toBe(false);
    const forCarla = await listIssueActivity(f.db, person(w.carla.id), f.org.id, issue.id);
    expect(forCarla.some((a) => a.event === "artifact_unlinked")).toBe(true);
  });

  test("a purged held file stays held: its references and audit rows stay inside its audience", async () => {
    f = await setup();
    const w = await world();
    const file = await liveBy(w.held.runId, f.general.id, "Quadro segredo-184");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.carla.id },
      body: "olhem",
      meta: { artifacts: [{ id: file.id, title: "Quadro segredo-184", version: 1 }] },
    });
    await deleteArtifact(f.artifactDeps, f.owner.id, f.org.id, file.id);
    await purgeArtifactNow(f.artifactDeps, f.owner.id, f.org.id, file.id);
    expect(await fileHasHeldProducer(f.db, file.id)).toBe(true);
    const erin = await member("erin");
    expect(JSON.stringify(await listMessages(f.db, erin.id, f.org.id, f.general.id))).not.toContain(file.id);
    const zed = await addMember(f.db, f.org.id, "admin", "zed");
    const seen = await listAudit(f.db, zed.id, f.org.id, {});
    expect(seen.rows.some((r) => JSON.stringify(r).includes(file.id))).toBe(false);
  });

  test("a tool's live label and a mission card name no held file", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-185");
    await member("erin");
    expect(
      await artifactToolDetail(f.db, f.org.id, f.general.id, "read_artifact", { artifact_id: file.id }),
    ).toBeUndefined();
    expect(JSON.stringify(await missionFileRefs(f.db, f.org.id, [file.id], f.general.id))).not.toContain("segredo-185");
  });
});

describe("round 17: operator, totals, R5, copies (M, Low)", () => {
  test("the operator finds a held file nowhere: not in an access explanation, not in the audit", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório");
    await deleteArtifact(f.artifactDeps, f.owner.id, f.org.id, file.id);
    expect(
      await operatorAccess(f.db, f.org.id, { userId: w.carla.id, targetKind: "file", targetId: file.id }),
    ).toBeNull();
    const audit = await operatorAudit(f.db, f.org.id, { limit: 50 });
    expect(JSON.stringify(audit)).not.toContain(file.id);
  });

  test("shown totals leave held rows out in one aggregate; a full workspace's refusal names only its limit", async () => {
    f = await setup();
    const w = await world();
    await fileBy(w.held.runId, f.general.id, "Relatório");
    const exact = await storageUsage(f.db, f.org.id);
    const shownToNone = await storageUsage(f.db, f.org.id, null);
    expect(shownToNone.usedBytes).toBeLessThan(exact.usedBytes);
    const meters = JSON.stringify(await orgMeters(f.db, f.org.id));
    expect(meters).toContain(String(shownToNone.usedBytes));
    await f.db.update(schema.organizations).set({ limitStorageBytes: 1 }).where(eq(schema.organizations.id, f.org.id));
    const refusal = await assertStorageRoom(f.db, f.org.id, 10).then(
      () => null,
      (e: { message: string; params?: Record<string, unknown> }) => e,
    );
    expect(refusal?.params?.usedBytes).toBeUndefined();
    expect(refusal?.message).not.toContain(String(exact.usedBytes));
  });

  test("update_artifact refused as view-only reads nothing and marks nothing", async () => {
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
    const out = await use([createArtifactToolSource(f.artifactDeps)], ctx, "update_artifact", {
      artifact_id: file.id,
      note: "julho",
      columns: ["Mês"],
      rows: [["Julho"]],
    });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("not change it");
    expect((await runRow(ctx.runId))?.personalReached).toBe(false);
  });

  test("a live copy that fails halfway leaves none of the pictures it wrote", async () => {
    f = await setup();
    const file = await createLiveFile(f.artifactDeps, person(f.owner.id), f.org.id, {
      kind: "canvas",
      title: "Mural",
      channelId: f.general.id,
    });
    for (const n of [1, 2]) {
      const bytes = new Uint8Array(PNG);
      bytes[bytes.length - 5] = n;
      await putAsset(f.artifactDeps, person(f.owner.id), f.org.id, file.id, {
        bytes,
        contentType: "image/png",
        source: "upload",
      });
    }
    const assetKeys = () => [...f.platformBlobs.objects.keys()].filter((k) => k.includes("/assets/"));
    const before = assetKeys().length;
    const realPut = f.platformBlobs.put;
    let puts = 0;
    f.platformBlobs.put = async (key, body, opts) => {
      if (key.includes("/assets/") && ++puts === 2) throw new Error("disk full");
      return realPut(key, body, opts);
    };
    expect(await codeOf(duplicateLiveFile(f.artifactDeps, person(f.owner.id), f.org.id, file.id))).not.toBe("none");
    f.platformBlobs.put = realPut;
    expect(assetKeys().length).toBe(before);
  });
});
