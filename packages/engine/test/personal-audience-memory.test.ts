import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { systemText } from "@agenteschat/providers";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createChannel,
  createContextToolSource,
  createToolGateway,
  drainOutbox,
  ensureThreadSummary,
  insertMessage,
  openPersonAgentDm,
  postPersonMessage,
  retrieveForRun,
  type ToolContext,
  type ToolSource,
} from "../src";
import { createNotebookToolSource, notebookPrompt, readNotebook, writeNotebook } from "../src/notebook";
import { absorb } from "../src/personal-agents/provenance";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { addMember, type Fixture, setup } from "./fixtures";

/*
 * ADR 0283 §13, fourteenth round: memory, instructions, rules and the notebook for a run held to an audience. What a held
 * run keeps reaches only its audience (its owner reading its memory and receipts, the one person reading a notebook
 * page), and every derived read (the "Also in your memory" titles, a notebook page, a long thread's summary) passes the
 * producer's admission.
 */

let f: Fixture;
afterEach(() => f?.close());

const MODEL = { model: "claude-sonnet-5-5" };

async function member(name: string, role: "member" | "admin" = "member") {
  const user = await addMember(f.db, f.org.id, role, name);
  await assignHandle(f.db, f.org.id, user.id);
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: user.id });
  return user;
}

/** Bruno with a personal agent Dot, his DM with Dot, and a private #finance he reads with Carla. */
async function world(brunoRole: "member" | "admin" = "member") {
  const bruno = await member("bruno", brunoRole);
  const carla = await member("carla");
  const dot = await createAgent(f.db, bruno.id, f.org.id, { name: "Dot", handle: "dot", scope: "personal" }, MODEL);
  const finance = await createChannel(f.db, bruno.id, f.org.id, { name: "finance", visibility: "private" });
  await addChannelMember(f.db, bruno.id, f.org.id, finance.id, { userId: carla.id });
  const withDot = await openPersonAgentDm(f.db, f.org.id, bruno.id, dot.id);
  return { bruno, carla, dot, finance, withDot };
}

/** A run of `agentId` on what `userId` wrote in `channelId`. */
async function runOf(agentId: string, userId: string, channelId: string, body = "x") {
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
  const ctx: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  return ctx;
}

async function use(sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown> = {}) {
  const res = await createToolGateway({ sources }).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
  return res.output as { content: string; isError?: boolean };
}
const contextTools = () => [createContextToolSource(f.context)];

/** A tool's own `execute`, past the gateway: the tool's check, not the registry's. */
async function direct(source: ToolSource, ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const tool = (await source.tools(ctx)).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} isn't listed`);
  return tool.execute(input, ctx) as Promise<{ content: string; isError?: boolean }>;
}

const everything = async () =>
  JSON.stringify([
    await f.db.select().from(schema.contextItems),
    await f.db.select().from(schema.contextProposals),
    await f.db.select().from(schema.organizations),
    await f.db.select().from(schema.agents),
  ]);

describe("held runs and memory (ADR 0283 §13, fourteenth round)", () => {
  for (const role of ["member", "admin"] as const) {
    test(`remember for the team is refused before either branch (a ${role} asking)`, async () => {
      f = await setup();
      const w = await world(role);
      const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "pessoal, lembrem disso");
      await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
      const res = await use(contextTools(), ctx, "remember", { content: "o segredo-146", for: "team" });
      expect(res.isError).toBe(true);
      expect(res.content).toContain("keeps memory only for itself");
      expect(await everything()).not.toContain("segredo-146");
    });
  }

  test("propose_instruction_change is refused while held, at the gateway and in the tool", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "muda as instruções");
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
    for (const input of [
      { target: "org_context", change: "o segredo-147 vale para todos" },
      { target: "agents", agents: ["dev"], change: "o segredo-147 vale para o dev" },
      { target: "my_instructions", change: "o segredo-147 vale para mim" },
    ]) {
      const gated = await use(contextTools(), ctx, "propose_instruction_change", input);
      expect([gated.isError, gated.content]).toEqual([true, BOUNDED_TOOL_REFUSAL]);
      const own = await direct(createContextToolSource(f.context), ctx, "propose_instruction_change", input);
      expect(own.isError).toBe(true);
    }
    expect(await everything()).not.toContain("segredo-147");
  });

  test("a held run keeps no rule, new or changed: a rule holds in every run", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "sempre responda em português");
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
    const res = await use(contextTools(), ctx, "remember", { kind: "rule", content: "o segredo-148 sempre" });
    expect(res.isError).toBe(true);
    const [rule] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "rule",
        scopeType: "agent",
        scopeId: w.dot.id,
        agentId: w.dot.id,
        title: "Regra",
        subjectKey: "regra",
        content: "Sempre em português.",
        trust: "high",
        createdByKind: "person",
        createdById: w.bruno.id,
      })
      .returning();
    const changed = await use(contextTools(), ctx, "update_memory", {
      item_id: rule?.id ?? "",
      content: "o segredo-148",
    });
    expect(changed.isError).toBe(true);
    expect(await everything()).not.toContain("segredo-148");
  });

  test("a held run keeps its own memory only when its owner, who reads it, is in its audience", async () => {
    f = await setup();
    const w = await world();
    // Held to Carla alone (an answer it read was hers): Bruno reads Dot's memory page and receipts.
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "anota isso");
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.carla.id], reached: true });
    const saved = await use(contextTools(), ctx, "remember", { title: "Nota", content: "o segredo-149" });
    expect(saved.isError).toBe(true);
    const how = await use(contextTools(), ctx, "save_how_to", {
      title: "Como fazer",
      key: "como-fazer",
      how: "o segredo-149 passo a passo",
    });
    expect(how.isError).toBe(true);
    expect(await everything()).not.toContain("segredo-149");
  });

  test('"Also in your memory" names only items admitted to the run', async () => {
    f = await setup();
    const w = await world();
    const held = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    await absorb(f.db, f.org.id, held.runId, { audience: [w.bruno.id], reached: true });
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "note",
      scopeType: "agent",
      scopeId: w.dot.id,
      agentId: w.dot.id,
      title: "Título segredo-150",
      subjectKey: "titulo",
      content: "x",
      sourceIds: [held.triggerMessageId, held.runId],
      channelIds: [],
    });
    const read = async (channelId: string) => {
      const ctx = await runOf(w.dot.id, w.bruno.id, channelId);
      const out = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId,
        text: "",
        personIds: [w.bruno.id],
        runId: ctx.runId,
      });
      return out.text;
    };
    // #finance is read by Carla too: the title is held words she isn't in the audience of.
    expect(await read(w.finance.id)).not.toContain("segredo-150");
    // Bruno's DM with Dot: inside the audience, named.
    expect(await read(w.withDot.id)).toContain("segredo-150");
  });
});

describe("held runs and the notebook (ADR 0283 §13, fourteenth round)", () => {
  test("a page a held run wrote is read only by a run it fits, which absorbs it", async () => {
    f = await setup();
    const w = await world();
    const writer = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    // Held to Carla alone: Bruno, who reads this DM, isn't in its audience.
    await absorb(f.db, f.org.id, writer.runId, { audience: [w.carla.id], reached: true });
    await writeNotebook(f.db, {
      orgId: f.org.id,
      agentId: w.dot.id,
      userId: w.bruno.id,
      content: "o segredo-151",
      runId: writer.runId,
    });
    const reader = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    const prompt = await notebookPrompt(f.db, { ...reader, runId: reader.runId });
    expect(prompt ?? "").not.toContain("segredo-151");
    const read = await direct(createNotebookToolSource(), reader, "notebook_read", {});
    expect(read.content).not.toContain("segredo-151");
    // Appending would carry the page into this run's version: refused.
    const appended = await direct(createNotebookToolSource(), reader, "notebook_write", {
      content: "mais",
      mode: "append",
    });
    expect(appended.isError).toBe(true);
    expect((await readNotebook(f.db, f.org.id, w.dot.id, w.bruno.id))?.runId).toBe(writer.runId);
    // A reader that keeps no audience reads none of it.
    expect((await notebookPrompt(f.db, reader)) ?? "").not.toContain("segredo-151");
    // Held to Bruno: his DM's run reads it, and keeps its audience.
    await f.db
      .update(schema.agentRuns)
      .set({ personalAudience: [w.bruno.id], personalReached: true })
      .where(eq(schema.agentRuns.id, writer.runId));
    const fits = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    expect(await notebookPrompt(f.db, { ...fits, runId: fits.runId })).toContain("segredo-151");
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, fits.runId));
    expect(after?.personalAudience).toEqual([w.bruno.id]);
  });

  test("a held run writes a page only when the person who reads it is in its audience", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.carla.id], reached: true });
    const res = await use([createNotebookToolSource()], ctx, "notebook_write", { content: "o segredo-152" });
    expect(res.isError).toBe(true);
    expect(await readNotebook(f.db, f.org.id, w.dot.id, w.bruno.id)).toBeNull();
  });
});

describe("a long thread's automatic summary (ADR 0283 §13, fourteenth round)", () => {
  test("a summary of held words stays out of a run it doesn't fit, as get_summary's", async () => {
    f = await setup({
      reply: (req) =>
        systemText(req.system).includes("short summaries") ? { chunks: ["Resumo segredo-153"] } : { chunks: ["ok"] },
      contextTools: true,
    });
    const w = await world();
    const post = (body: string, threadId?: string) =>
      postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body, threadId });
    const root = await post("planning the launch");
    for (let i = 0; i < 32; i++) await post(`detail ${i}`, root.id);
    await post("@dev what did we decide?", root.id);
    const summary = await ensureThreadSummary(f.context, f.org.id, root.id, { force: true });
    if (!summary) throw new Error("no summary");
    // Made of a held run's words too (a personal agent's run held to Bruno).
    const held = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    await absorb(f.db, f.org.id, held.runId, { audience: [w.bruno.id], reached: true });
    await f.db
      .update(schema.contextItems)
      .set({ sourceIds: [...summary.sourceIds, held.runId] })
      .where(eq(schema.contextItems.id, summary.id));
    await drainOutbox(f.db, f.handlers);
    const turns = f.provider.calls.filter((c) => !systemText(c.request.system).includes("short summaries"));
    expect(turns.length).toBeGreaterThan(0);
    const system = systemText(turns.at(-1)?.request.system ?? "");
    expect(system).not.toContain("segredo-153");
    expect(system).not.toContain("# Earlier in this thread (summary)");
  });
});
