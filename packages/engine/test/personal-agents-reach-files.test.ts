import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createArtifact,
  createChannel,
  createContextToolSource,
  createToolGateway,
  getArtifact,
  indexSource,
  insertMessage,
  listArtifacts,
  type ToolContext,
  type ToolSource,
} from "../src";
import { createArtifactToolSource } from "../src/artifact-tools";
import {
  createFileArtifact,
  deleteArtifact,
  listDeletedArtifacts,
  renameArtifact,
  restoreArtifact,
} from "../src/artifacts";
import { clearCaches } from "../src/cache";
import { admitFile } from "../src/personal-agents/admit";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors } from "../src/personal-agents/reach";
import { searchForUser } from "../src/search";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { connectedComputer } from "./machine-fixtures";

/*
 * Files a held run wrote into (ADR 0283 §13, fourteenth round): whoever reads them, person or agent, in a listing, a
 * search, the index, a share or a computer, reads them only inside the audience every producing run kept.
 */

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
});

const MODEL = { model: "claude-sonnet-5-5" };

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

/**
 * Bruno (a member) with a personal agent Dot, a private #finance he and Carla read (and @dev, a workspace agent), and
 * a held run of Dot's that kept #general's readers of now as its audience.
 */
async function world() {
  const bruno = await member("bruno");
  const carla = await member("carla");
  const dot = await createAgent(f.db, bruno.id, f.org.id, { name: "Dot", handle: "dot", scope: "personal" }, MODEL);
  const finance = await createChannel(f.db, bruno.id, f.org.id, { name: "finance", visibility: "private" });
  await addChannelMember(f.db, bruno.id, f.org.id, finance.id, { userId: carla.id });
  await addChannelMember(f.db, bruno.id, f.org.id, finance.id, { userId: f.owner.id });
  await addChannelMember(f.db, f.owner.id, f.org.id, finance.id, { agentId: f.agent.id });
  const held = await runOf(dot.id, bruno.id, f.general.id);
  await absorb(f.db, f.org.id, held.runId, { audience: await everyoneIn(f.general.id), reached: true });
  return { bruno, carla, dot, finance, held };
}

/** A file `title` in `channelId`, whose version run `runId` wrote. */
async function fileBy(runId: string, channelId: string, title: string) {
  const file = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title,
    channelId,
    content: { kind: "table", columns: ["Mês"], rows: [["Março"]] },
  });
  await f.db.update(schema.artifactVersions).set({ runId }).where(eq(schema.artifactVersions.artifactId, file.id));
  return file;
}

/** A file `title` in `channelId` a person made, nothing held in it. */
const plainFile = (channelId: string, title: string) =>
  createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title,
    channelId,
    content: { kind: "table", columns: ["Mês"], rows: [["Abril"]] },
  });

describe("round 14: files a held run wrote into (ADR 0283 §13)", () => {
  test("a run held to one person cannot rename, trash or restore a file in a wider channel", async () => {
    f = await setup();
    await member("bia");
    const dot = await createAgent(f.db, f.owner.id, f.org.id, { name: "Dot", handle: "dot", scope: "personal" }, MODEL);
    const { runId } = await runOf(dot.id, f.owner.id, f.general.id);
    const { id } = await plainFile(f.general.id, "Draft");
    const actor = { type: "agent" as const, agentId: dot.id, channelId: f.general.id, runId };
    await absorb(f.db, f.org.id, runId, { audience: [f.owner.id], reached: true });
    const denied = { code: "personal_agent.file_audience" };
    await expect(renameArtifact(f.artifactDeps, actor, f.org.id, id, "Changed")).rejects.toMatchObject(denied);
    await expect(deleteArtifact(f.artifactDeps, actor, f.org.id, id)).rejects.toMatchObject(denied);
    const owner = { type: "person" as const, userId: f.owner.id };
    expect((await getArtifact(f.artifactDeps, owner, f.org.id, id)).title).toBe("Draft");
    await deleteArtifact(f.artifactDeps, owner, f.org.id, id);
    await expect(restoreArtifact(f.artifactDeps, actor, f.org.id, id)).rejects.toMatchObject(denied);
    await restoreArtifact(f.artifactDeps, owner, f.org.id, id);
  });

  test("an empty Drive search never suggests a held file from the requester's matches", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Planilha segredo-150");
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev busca");
    const result = await use([createArtifactToolSource(f.artifactDeps)], ctx, "list_artifacts", { query: "Planilha" });
    expect(result.isError).not.toBe(true);
    expect(result.content).toBe(
      "No file you can list here matches that search. Try fewer or other words, or no query.",
    );
    expect(result.content).not.toContain(file.id);
  });

  test("share_artifact gives a workspace run no held file: not its title where it lives, not a copy elsewhere", async () => {
    f = await setup();
    const w = await world();
    const here = await fileBy(w.held.runId, f.general.id, "Planilha segredo-151");
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev mostra");
    const tools = [createArtifactToolSource(f.artifactDeps)];
    const shown = await use(tools, ctx, "share_artifact", { artifact_id: here.id });
    expect(shown.isError).toBe(true);
    expect(shown.content).not.toContain("segredo-151");
    // From a private channel the person and @dev share: shared, it would be a copy here, written by @dev's run.
    const there = await fileBy(w.held.runId, w.finance.id, "Planilha segredo-152");
    const before = (await f.db.select().from(schema.artifacts)).length;
    const copied = await use(tools, ctx, "share_artifact", { artifact_id: there.id });
    expect(copied.isError).toBe(true);
    expect(copied.content).not.toContain("segredo-152");
    expect((await f.db.select().from(schema.artifacts)).length).toBe(before);
  });

  test("a person outside a held file's audience neither opens, lists nor finds it, though they read where it lives", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-153");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    // In the audience: reads it.
    const carla = { type: "person" as const, userId: w.carla.id };
    expect((await getArtifact(f.artifactDeps, carla, f.org.id, file.id)).title).toBe("Relatório segredo-153");
    // Joined #general after it was written: not in it.
    const erin = await member("erin");
    const asErin = { type: "person" as const, userId: erin.id };
    expect(await getArtifact(f.artifactDeps, asErin, f.org.id, file.id).catch((e) => e.code)).toBe("not_found");
    expect(JSON.stringify(await listArtifacts(f.db, asErin, f.org.id, {}))).not.toContain("segredo-153");
    expect(JSON.stringify(await listArtifacts(f.db, asErin, f.org.id, { q: "segredo-153" }))).not.toContain(file.id);
    const found = await searchForUser(f.context, erin.id, f.org.id, { text: "segredo-153", kinds: ["file"] });
    expect(found.map((h) => h.sourceId)).not.toContain(file.id);
    await f.db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, file.id));
    expect(JSON.stringify(await listDeletedArtifacts(f.db, f.owner.id, f.org.id))).toContain(file.id);
  });

  test("a held file goes into no shared index nor embedding: its title and excerpt stay out", async () => {
    f = await setup();
    const w = await world();
    const file = await fileBy(w.held.runId, f.general.id, "Relatório segredo-154");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    const docs = await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, file.id));
    expect(docs).toEqual([]);
    // A file no held run wrote is indexed as before.
    const plain = await plainFile(f.general.id, "Relatório aberto");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: plain.id });
    expect(
      await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, plain.id)),
    ).toHaveLength(1);
  });

  test("list_artifacts filters held matches before its limit: a newer held match never hides a visible one", async () => {
    f = await setup();
    const w = await world();
    const visible = await plainFile(f.general.id, "Orçamento alfa");
    await new Promise((r) => setTimeout(r, 5));
    await fileBy(w.held.runId, f.general.id, "Orçamento alfa segredo-155");
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev orçamento?");
    const listed = await use([createArtifactToolSource(f.artifactDeps)], ctx, "list_artifacts", {
      query: "Orçamento alfa",
      limit: 1,
    });
    expect(listed.content).toContain(visible.id);
    expect(listed.content).not.toContain("segredo-155");
    // A person outside the audience, the same.
    const erin = await member("erin");
    const page = await listArtifacts(f.db, { type: "person", userId: erin.id }, f.org.id, {
      q: "Orçamento alfa",
      limit: 1,
    });
    expect(page.map((a) => a.id)).toEqual([visible.id]);
  });

  test("search_context's file hits: a newer held match never takes a visible one's place under the limit", async () => {
    f = await setup();
    const w = await world();
    const visible = await plainFile(f.general.id, "Previsão beta");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: visible.id });
    await new Promise((r) => setTimeout(r, 5));
    const held = await fileBy(w.held.runId, f.general.id, "Previsão beta beta segredo-156");
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: held.id });
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev previsão?");
    const found = await use([createContextToolSource(f.context)], ctx, "search_context", {
      query: "Previsão beta",
      kinds: ["file"],
      limit: 1,
    });
    expect(found.content).toContain(visible.id);
    expect(found.content).not.toContain(held.id);
  });

  test("review_media copies no held file's bytes to a computer, even for a run that may read it", async () => {
    f = await setup({ machines: true, reply: () => ({ chunks: ["ok"] }) });
    const commands: string[] = [];
    await connectedComputer(f, {
      exec: (req) => {
        commands.push(req.command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    // @dev is the owner's own here: a run of its in #general fits what another of its runs kept there.
    await makePersonal(f.db, f.agent.id, f.owner.id);
    clearCaches();
    const producer = await runOf(f.agent.id, f.owner.id, f.general.id);
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(f.general.id), reached: true });
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Vídeo segredo-157",
      name: "clip.mp4",
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "video/mp4",
      channelId: f.general.id,
    });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: producer.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev assiste");
    expect(await admitFile(f.db, f.org.id, ctx.runId, file.id)).toBe(true);
    const out = await f.tools?.invoke(ctx, {
      toolUseId: crypto.randomUUID(),
      name: "review_media",
      input: { artifact_id: file.id },
    });
    if (out?.type !== "result") throw new Error(`expected a result, got ${out?.type}`);
    expect(out.output.isError).toBe(true);
    expect(out.output.content).toContain("outside who reads where you answer");
    expect(commands.filter((c) => c.includes("clip.mp4"))).toEqual([]);
  });
});
