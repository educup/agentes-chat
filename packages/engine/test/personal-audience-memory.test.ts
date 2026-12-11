import { afterEach, describe, expect, test } from "bun:test";
import { eq, inArray, schema, sql } from "@agenteschat/db";
import { systemText } from "@agenteschat/providers";
import {
  addChannelMember,
  assignHandle,
  createAgent,
  createAskAgentToolSource,
  createChannel,
  createContextToolSource,
  createToolGateway,
  drainOutbox,
  ensurePersonalAudience,
  ensureThreadSummary,
  getAgent,
  indexSource,
  insertContextItem,
  insertMessage,
  learnRun,
  openPersonAgentDm,
  postPersonMessage,
  purgeHeldMemoryIndex,
  retrieveForRun,
  searchForUser,
  setPersonalAgentReach,
  shareAcrossAgents,
  type ToolContext,
  type ToolSource,
} from "../src";
import { listAudit } from "../src/agent-audit";
import { createProposedAgent, getAgentProposal } from "../src/agent-proposals";
import { isKnownModelName } from "../src/brain-settings";
import { clearCaches } from "../src/cache";
import { confirmCalendarProposal, findFreeTime, proposeCalendarEvent } from "../src/calendar";
import { createCalendarToolSource } from "../src/calendar-tools";
import { exposedToolName } from "../src/connectors/mcp";
import { buildRunContext } from "../src/context";
import { consolidateByMeaning } from "../src/context/consolidate";
import { learnFromRefusal } from "../src/context/feedback";
import {
  consolidateItem,
  editContextItem,
  HeldOnTheWay,
  listTeamMemories,
  makeTeamMemory,
  previousVersionsFor,
  revertMemoryChange,
} from "../src/context/items";
import { findCandidates } from "../src/context/judgments";
import { settleProposals } from "../src/context/proposal-review";
import {
  ASKED_IN_CONVERSATION,
  askProposal,
  decideProposal,
  everyoneReadsItem,
  listProposals,
  proposeChange,
  proposeFromItem,
  proposeSettings,
} from "../src/context/proposals";
import { reflectThread } from "../src/context/reflect";
import { rulesForRun } from "../src/context/rules";
import { provenanceOf, standingAllowed } from "../src/context/standing";
import { memoryJudging } from "../src/context/summaries";
import { teamMemoryForPrompt } from "../src/context/tools";
import { ForbiddenError } from "../src/errors";
import { exportBundle } from "../src/exports";
import { createIssue } from "../src/issues";
import { createFakeJudge } from "../src/judge";
import { ingestMail, releaseRoutineEmails } from "../src/mail/inbound";
import { syncMailWatch } from "../src/mail/watches";
import { createNotebookToolSource, notebookPrompt, readNotebook, writeNotebook } from "../src/notebook";
import { absorb } from "../src/personal-agents/provenance";
import { chatEventsAsRun, connectorNotesAsRun, routineEventAsRun } from "../src/personal-agents/routine-events";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { routineRunCalls } from "../src/routine-hooks";
import { createRoutine } from "../src/routines";
import { addRunStep } from "../src/runs";
import { searchVisible } from "../src/search";
import { createSetupToolSource } from "../src/setup-tools";
import { createSkillToolSource } from "../src/skill-tools";
import { enabledSkills } from "../src/skills";
import { addMember, type Fixture, setup } from "./fixtures";
import { routineDeps } from "./routine-fixtures";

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

/** A run held to `audience`, having reached something private from outside its conversation. */
const heldRun = async (w: Awaited<ReturnType<typeof world>>, audience: string[]) => {
  const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
  await absorb(f.db, f.org.id, ctx.runId, { audience, reached: true });
  return ctx;
};

/** An item of `agentId`'s (null: the team's) made of what `run` wrote. */
const itemOf = async (
  agentId: string | null,
  run: string | null,
  content: string,
  extra: Record<string, unknown> = {},
) => {
  const item = await insertContextItem(f.db, {
    orgId: f.org.id,
    kind: "fact",
    scopeType: agentId ? "agent" : "org",
    scopeId: agentId ?? f.org.id,
    agentId,
    subject: "orcamento do mes",
    title: "Orçamento",
    content,
    sourceIds: run ? [run] : [],
    channelIds: [],
    trust: "high",
    ...extra,
  });
  // What an insert leaves at its defaults: how often it was seen and how relevant it is.
  if (extra.recurrence === undefined && extra.relevance === undefined) return item;
  const [row] = await f.db
    .update(schema.contextItems)
    .set({
      ...(typeof extra.recurrence === "number" ? { recurrence: extra.recurrence } : {}),
      ...(typeof extra.relevance === "number" ? { relevance: extra.relevance } : {}),
    })
    .where(eq(schema.contextItems.id, item.id))
    .returning();
  return row ?? item;
};

const reachedRow = async (runId: string) =>
  (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;

describe("fifteenth round: consolidation reads only admitted candidates (R1, R2)", () => {
  test("remember never quotes nor changes an item made of held words the run isn't admitted to", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.carla.id]);
    // A person's item: the run's own finding may not replace it, so it would be kept beside it, quoted.
    const old = await itemOf(w.dot.id, writer.runId, "o segredo-160 do mês", { createdByKind: "person" });
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "anote o orçamento");
    const res = await use(contextTools(), ctx, "remember", {
      title: "Orçamento",
      key: "orcamento do mes",
      content: "Outro valor, bem diferente do anterior, para o mês.",
      basis: "found",
    });
    expect(res.isError).toBeFalsy();
    expect(res.content).not.toContain("segredo-160");
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, old.id));
    expect([row?.status, row?.supersededBy, row?.disputed]).toEqual(["active", null, false]);
  });

  test("update_memory finds no item made of held words the run isn't admitted to", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.carla.id]);
    const old = await itemOf(w.dot.id, writer.runId, "o segredo-161 do mês");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "corrija o orçamento");
    const res = await use(contextTools(), ctx, "update_memory", { item_id: old.id, content: "Novo valor do mês." });
    expect(res.isError).toBe(true);
    expect(res.content).not.toContain("segredo-161");
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, old.id));
    expect([row?.status, row?.supersededBy]).toEqual(["active", null]);
  });

  test("the shared judge gets no candidate made of held words", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.bruno.id]);
    await itemOf(null, writer.runId, "o segredo-162 do mês");
    const input = {
      orgId: f.org.id,
      kind: "fact" as const,
      scopeType: "org" as const,
      scopeId: f.org.id,
      agentId: null,
      subject: "orcamento do mes",
      content: "O orçamento do mês fechou.",
    };
    expect(await findCandidates(f.db, input)).toEqual([]);
  });
});

describe("fifteenth round: held memory stays out of shared pipelines (R2)", () => {
  test("no index document, a stale one purged, and no person's search hit", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.bruno.id]);
    const held = await itemOf(null, writer.runId, "o segredo-163 do mês");
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: held.id });
    expect(JSON.stringify(await f.db.select().from(schema.searchDocuments))).not.toContain("segredo-163");
    // Indexed before its words were held (a merge added a held source): the daily upkeep takes it out.
    const stale = await itemOf(null, null, "o segredo-164 do mês", { subject: "outro assunto" });
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: stale.id });
    await f.db
      .update(schema.contextItems)
      .set({ sourceIds: [writer.runId] })
      .where(eq(schema.contextItems.id, stale.id));
    const found = await searchForUser(f.context, f.owner.id, f.org.id, { text: "segredo-164", wordsOnly: true });
    expect(JSON.stringify(found)).not.toContain(stale.id);
    await purgeHeldMemoryIndex(f.context, f.org.id);
    expect(JSON.stringify(await f.db.select().from(schema.searchDocuments))).not.toContain("segredo-164");
  });

  test("sharing across agents promotes no personal agent's item and none made of held words", async () => {
    f = await setup();
    const w = await world();
    const twin = await createAgent(
      f.db,
      w.bruno.id,
      f.org.id,
      { name: "Tia", handle: "tia", scope: "personal" },
      MODEL,
    );
    await itemOf(w.dot.id, null, "o segredo-165 em produção", { kind: "lesson" });
    await itemOf(twin.id, null, "o segredo-165 em produção", { kind: "lesson" });
    const writer = await heldRun(w, [w.bruno.id]);
    const other = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    await itemOf(f.agent.id, writer.runId, "o segredo-166 em produção", { kind: "lesson", subject: "deploy" });
    await itemOf(other.id, null, "o segredo-166 em produção", { kind: "lesson", subject: "deploy" });
    expect(await shareAcrossAgents(f.context, f.org.id)).toBe(0);
    const team = (await f.db.select().from(schema.contextItems)).filter((i) => i.agentId === null);
    expect(team).toEqual([]);
  });

  test("the daily pass by meaning sends no item made of held words, nor a personal agent's, to the judge", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.bruno.id]);
    const older = await itemOf(null, null, "O orçamento do mês fecha na sexta.");
    await f.db
      .update(schema.contextItems)
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where(eq(schema.contextItems.id, older.id));
    await itemOf(null, writer.runId, "O orçamento do mês: o segredo-167.");
    await itemOf(w.dot.id, null, "O orçamento do mês: o segredo-168.");
    const judge = createFakeJudge((kind) => (kind === "memory_relation" ? "related" : undefined));
    await consolidateByMeaning({ ...f.context, judge }, f.org.id);
    expect(JSON.stringify(judge.calls)).not.toContain("segredo-167");
    expect(JSON.stringify(judge.calls)).not.toContain("segredo-168");
  });
});

describe("fifteenth round: quotes from other conversations are read as the run reads them (R1)", () => {
  test("a note on why it sent something quotes its origin and marks the run reached", async () => {
    f = await setup();
    const w = await world();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    await addChannelMember(f.db, w.bruno.id, f.org.id, board.id, { userId: w.carla.id });
    const origin = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "mande o resumo do segredo-169 ao financeiro",
    });
    const earlier = await runOf(w.dot.id, w.bruno.id, w.finance.id);
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: earlier.runId, hop: 1 },
      body: "Resumo enviado.",
      meta: { postedFrom: { fromMessageId: origin.id } },
    });
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot e agora?");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    const dot = await getAgent(f.db, f.org.id, w.dot.id);
    if (!run || !dot) throw new Error("no run");
    expect(await reachedRow(ctx.runId)).toBe(false);
    const built = JSON.stringify(await buildRunContext(f.db, run, dot, { maxMessages: 30 }));
    expect(built).toContain("segredo-169");
    expect(await reachedRow(ctx.runId)).toBe(true);
  });

  test("a consulted run's note on its person's language reads the origin as the run, marked", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "qual é o segredo-170 do mês?",
    });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    const asked = await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "O mês?" });
    expect(asked.isError).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    const [run] = row?.targetRunId
      ? await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, row.targetRunId))
      : [];
    const dot = await getAgent(f.db, f.org.id, w.dot.id);
    if (!run || !dot) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, run);
    expect(await reachedRow(run.id)).toBe(false);
    const built = JSON.stringify(await buildRunContext(f.db, run, dot, { maxMessages: 30 }));
    expect(built).toContain("Their latest message");
    // The person's latest message there is the one that asked (sixteenth round, L3): the asker's own conversation is
    // where this run answers, so reading it reaches nothing (R5).
    expect(await reachedRow(run.id)).toBe(false);
  });
});

describe("fifteenth round: an unreached personal run has a workspace agent's memory sinks (R4)", () => {
  test("it keeps team memory with the normal checks; a reached one doesn't", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "pessoal, lembrem: o deploy é às quintas");
    const saved = await use(contextTools(), ctx, "remember", { content: "O deploy é às quintas.", for: "team" });
    expect(saved.isError).toBeFalsy();
    const team = (await f.db.select().from(schema.contextItems)).filter((i) => i.scopeType === "org");
    expect(team.map((i) => i.content)).toEqual(["O deploy é às quintas."]);
    const reached = await runOf(w.dot.id, w.bruno.id, f.general.id, "pessoal, lembrem: o backup é às sextas");
    await absorb(f.db, f.org.id, reached.runId, { audience: [w.bruno.id], reached: true });
    const refused = await use(contextTools(), reached, "remember", { content: "O backup é às sextas.", for: "team" });
    expect(refused.isError).toBe(true);
  });

  test("it writes the shared notebook page; a reached one doesn't", async () => {
    f = await setup();
    const w = await world();
    const notebook = [createNotebookToolSource()];
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot anote");
    expect((await use(notebook, ctx, "notebook_write", { content: "- Migração na etapa 2." })).isError).toBeFalsy();
    expect((await readNotebook(f.db, f.org.id, w.dot.id, null))?.content).toBe("- Migração na etapa 2.");
    const reached = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot anote");
    await absorb(f.db, f.org.id, reached.runId, { audience: [w.bruno.id], reached: true });
    expect((await use(notebook, reached, "notebook_write", { content: "- Etapa 3." })).isError).toBe(true);
  });

  test("it learns as a workspace agent's run would; a reached one doesn't", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o deploy é às quintas");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    expect((await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId })).skipped).not.toBe("learning_off");
    const reached = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o backup é às sextas");
    await absorb(f.db, f.org.id, reached.runId, { audience: [w.bruno.id], reached: true });
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, reached.runId));
    expect((await learnRun(f.context, { orgId: f.org.id, runId: reached.runId })).skipped).toBe("learning_off");
  });
});

/** A done run of Dot in `channelId`, its audience taken. */
const dotRun = async (w: Awaited<ReturnType<typeof world>>, channelId: string, body = "@dot x") => {
  const ctx = await runOf(w.dot.id, w.bruno.id, channelId, body);
  await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
  return ctx;
};

const dotAgent = async (w: Awaited<ReturnType<typeof world>>) => {
  const agent = await getAgent(f.db, f.org.id, w.dot.id);
  if (!agent) throw new Error("no agent");
  return agent;
};

const runRow = async (runId: string) => {
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!run) throw new Error("no run");
  return run;
};

describe("sixteenth round: learning reads memory as the run would, and keeps its provenance (R1, R2)", () => {
  test("the learning prompt names only memory the run may read; what it learns names the run", async () => {
    let learnPrompt = "";
    f = await setup({
      reply: (req) => {
        const system = systemText(req.system);
        if (!system.includes("You keep the memory of an AI agent")) return { chunks: ["ok"] };
        learnPrompt = JSON.stringify(req.messages);
        return {
          chunks: [
            JSON.stringify({
              items: [
                {
                  kind: "lesson",
                  scope: "own",
                  about_person: "",
                  title: "Aprendido",
                  key: "aprendido",
                  content: "O aprendido-184 vale.",
                  refs: ["m1"],
                },
              ],
              skill_fixes: [],
            }),
          ],
        };
      },
    });
    const w = await world();
    // Dot thinks on the workspace's key, which the workspace lends personal agents.
    await f.db.execute(sql`insert into organization_settings (org_id, personal_agents)
      values (${f.org.id}::uuid, '{"workspaceKey": true}'::jsonb) on conflict (org_id) do update
      set personal_agents = '{"workspaceKey": true}'::jsonb`);
    clearCaches();
    const writer = await heldRun(w, [w.carla.id]);
    await itemOf(w.dot.id, null, "x", { title: "Título segredo-180", subject: "a", channelIds: [w.finance.id] });
    await itemOf(w.dot.id, writer.runId, "x", { title: "Título segredo-181", subject: "b" });
    // Said where everyone reads: an item naming no source nor place would reach the run (seventeenth round).
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "visível",
    });
    await itemOf(w.dot.id, null, "x", { title: "Título visível-182", subject: "c", sourceIds: [said.id] });
    const ctx = await dotRun(w, f.general.id, "@dot o aprendido-184 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId, signal: "correction" });
    expect(learnPrompt).toContain("visível-182");
    expect(learnPrompt).not.toContain("segredo-180");
    expect(learnPrompt).not.toContain("segredo-181");
    const [learned] = (await f.db.select().from(schema.contextItems)).filter((i) =>
      i.content.includes("aprendido-184"),
    );
    expect(learned?.sourceIds).toContain(ctx.runId);
  });
});

describe("sixteenth round: automatic proposals only of what everyone reads (R2)", () => {
  test("an item from a private channel, or made of held words, is never proposed; one from a public one is", async () => {
    f = await setup();
    const w = await world();
    const strong = {
      kind: "decision",
      trust: "high",
      verified: true,
      confidence: 0.95,
      relevance: 0.95,
      recurrence: 5,
    };
    const fromPrivate = await itemOf(null, null, "Fechamos o segredo-186 às sextas.", {
      ...strong,
      subject: "fechamento",
      channelIds: [w.finance.id],
    });
    expect(await proposeFromItem({ db: f.db }, fromPrivate)).toBeNull();
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "decidimos o segredo-187",
    });
    const fromPrivateWords = await itemOf(null, null, "Decidimos o segredo-187.", {
      ...strong,
      subject: "decisao",
      sourceIds: [said.id],
    });
    expect(await proposeFromItem({ db: f.db }, fromPrivateWords)).toBeNull();
    const writer = await heldRun(w, [w.bruno.id]);
    const held = await itemOf(null, writer.runId, "O segredo-188 decide.", { ...strong, subject: "held" });
    expect(await proposeFromItem({ db: f.db }, held)).toBeNull();
    expect(JSON.stringify(await f.db.select().from(schema.contextProposals))).not.toContain("segredo-18");
    const open = await itemOf(null, null, "Deploy às quintas.", {
      ...strong,
      subject: "deploy",
      channelIds: [f.general.id],
    });
    expect(await proposeFromItem({ db: f.db }, open)).not.toBeNull();
  });
});

describe("sixteenth round: a person's own skill only where the run answers them alone (R1)", () => {
  test("listed and loaded in its person's DM, marked; not in a conversation others read", async () => {
    f = await setup();
    const w = await world();
    const [skill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "relatorio-segredo",
        name: "relatorio-segredo",
        description: "Como montar o segredo-189",
        body: "Passos do segredo-189.",
        source: "manual",
        ownerUserId: w.bruno.id,
      })
      .returning();
    await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: w.dot.id, skillId: skill?.id ?? "" });
    const shared = await dotRun(w, w.finance.id);
    expect(JSON.stringify(await enabledSkills(f.db, f.org.id, w.dot.id, shared.runId))).not.toContain("segredo-189");
    expect(await reachedRow(shared.runId)).toBe(false);
    const alone = await dotRun(w, w.withDot.id);
    expect(JSON.stringify(await enabledSkills(f.db, f.org.id, w.dot.id, alone.runId))).toContain("segredo-189");
    expect(await reachedRow(alone.runId)).toBe(true);
  });
});

describe("sixteenth round: what a message quotes is admitted and placed on its own (R1)", () => {
  test("an excerpt of a held message the run doesn't fit is left out", async () => {
    f = await setup();
    const w = await world();
    const held = await heldRun(w, [w.bruno.id]);
    const source = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: held.runId, hop: 1 },
      body: "o segredo-190",
    });
    // Said before the run's trigger: in its history.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "sobre isso",
      meta: { replyTo: { messageId: source.id, excerpt: "o segredo-190", authorName: "Dot" } },
    });
    await Bun.sleep(5);
    const ctx = await dotRun(w, w.finance.id);
    const built = JSON.stringify(
      await buildRunContext(f.db, await runRow(ctx.runId), await dotAgent(w), {
        maxMessages: 30,
      }),
    );
    expect(built).not.toContain("segredo-190");
  });

  test("the trigger quoting a private conversation marks the run reached", async () => {
    f = await setup();
    const w = await world();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    await addChannelMember(f.db, w.bruno.id, f.org.id, board.id, { userId: w.carla.id });
    const source = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.carla.id },
      body: "o plano-191",
    });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "@dot e isso?",
      meta: { replyTo: { messageId: source.id, excerpt: "o plano-191", authorName: "Carla" } },
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: w.finance.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, run);
    expect(await reachedRow(run.id)).toBe(false);
    const built = JSON.stringify(await buildRunContext(f.db, run, await dotAgent(w), { maxMessages: 30 }));
    expect(built).toContain("plano-191");
    expect(await reachedRow(run.id)).toBe(true);
  });
});

describe("sixteenth round: the notebook's policy after reading the page (R3)", () => {
  test("appending to a page a reached run wrote holds the run, and the shared page is then refused", async () => {
    f = await setup();
    const w = await world();
    // Held to exactly who reads #finance, and reached: the page fits a run there, which takes its reach in.
    const writer = await dotRun(w, w.finance.id);
    await absorb(f.db, f.org.id, writer.runId, { reached: true });
    await writeNotebook(f.db, {
      orgId: f.org.id,
      agentId: w.dot.id,
      userId: null,
      content: "- etapa 1",
      runId: writer.runId,
    });
    const ctx = await dotRun(w, w.finance.id);
    expect(await reachedRow(ctx.runId)).toBe(false);
    const res = await use([createNotebookToolSource()], ctx, "notebook_write", {
      content: "- etapa 2",
      mode: "append",
    });
    expect([res.isError, res.content]).toEqual([true, expect.stringContaining("the page you'd add to")]);
    expect((await readNotebook(f.db, f.org.id, w.dot.id, null))?.content).toBe("- etapa 1");
  });
});

describe("sixteenth round: a personal run changes memory where it reads (R4)", () => {
  test("update_memory finds its own item of a conversation it reads, where it is no member", async () => {
    f = await setup();
    const w = await world();
    const item = await itemOf(w.dot.id, null, "O fechamento é na sexta.", {
      subject: "fechamento",
      channelIds: [w.finance.id],
      createdByKind: "agent",
      createdById: w.dot.id,
    });
    const ctx = await dotRun(w, w.finance.id, "@dot corrija: o fechamento é na quinta");
    const res = await use(contextTools(), ctx, "update_memory", {
      item_id: item.id,
      content: "O fechamento é na quinta.",
    });
    expect(res.isError).toBeFalsy();
    const rows = await f.db.select().from(schema.contextItems);
    expect(rows.find((r) => r.id === item.id)?.supersededBy).not.toBeNull();
  });
});

describe("sixteenth round: only what reaches the model marks the run (R5)", () => {
  test("a memory cut by the budget marks nothing; one shown marks the run", async () => {
    f = await setup();
    const w = await world();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o prazo-192",
    });
    await itemOf(w.dot.id, null, "O prazo-192 é sexta.", { kind: "note", subject: "prazo", sourceIds: [said.id] });
    const read = async (budgetChars?: number) => {
      const ctx = await dotRun(w, w.withDot.id);
      const out = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: w.withDot.id,
        text: "",
        personIds: [w.bruno.id],
        runId: ctx.runId,
        withOwn: true,
        budgetChars,
      });
      return { text: out.text, reached: await reachedRow(ctx.runId) };
    };
    const cut = await read(1);
    expect([cut.text.includes("prazo-192"), cut.reached]).toEqual([false, false]);
    const shown = await read();
    expect([shown.text.includes("prazo-192"), shown.reached]).toEqual([true, true]);
  });

  test("work elsewhere cut to the latest lines marks only the steps it shows", async () => {
    f = await setup();
    const w = await world();
    await setPersonalAgentReach({ db: f.db }, w.bruno.id, f.org.id, w.dot.id, {
      channels: { mode: "all" },
      dms: { mode: "all" },
    });
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    await addChannelMember(f.db, w.bruno.id, f.org.id, board.id, { userId: w.carla.id });
    const step = async (runId: string, name: string, content: string) =>
      addRunStep(f.db, { id: runId, orgId: f.org.id }, "tool_result", {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name,
        content,
        isError: false,
      });
    const there = await runOf(w.dot.id, w.bruno.id, board.id);
    await step(there.runId, "web_search", "o achado-193");
    const ctxOf = async () => {
      const ctx = await dotRun(w, w.finance.id, "@dot e aí?");
      const built = JSON.stringify(
        await buildRunContext(f.db, await runRow(ctx.runId), await dotAgent(w), {
          maxMessages: 30,
        }),
      );
      return { built, reached: await reachedRow(ctx.runId) };
    };
    const one = await ctxOf();
    expect([one.built.includes("achado-193"), one.reached]).toEqual([true, true]);
    // Newer work in a public channel pushes it out of the lines shown.
    await Bun.sleep(5);
    const open = await runOf(w.dot.id, w.bruno.id, f.general.id);
    for (let i = 0; i < 12; i++) await step(open.runId, `tool_${i}`, `resultado ${i}`);
    const cut = await ctxOf();
    expect([cut.built.includes("achado-193"), cut.reached]).toEqual([false, false]);
  });
});

/** Turns on the workspace key personal agents think on (`personal_agents.workspaceKey`). */
async function lendWorkspaceKey() {
  await f.db.execute(sql`insert into organization_settings (org_id, personal_agents)
    values (${f.org.id}::uuid, '{"workspaceKey": true}'::jsonb) on conflict (org_id) do update
    set personal_agents = '{"workspaceKey": true}'::jsonb`);
  clearCaches();
}

/** A learning reply that keeps one lesson, and records what the learning model was given. */
const learning = (seen: { prompt: string }) => (req: { system: unknown; messages: unknown }) => {
  const system = systemText(req.system as never);
  if (!system.includes("You keep the memory of an AI agent")) return { chunks: ["ok"] };
  seen.prompt = JSON.stringify(req.messages);
  return {
    chunks: [
      JSON.stringify({
        items: [
          {
            kind: "lesson",
            scope: "own",
            about_person: "",
            title: "Aprendido",
            key: "aprendido",
            content: "O aprendido-210 vale.",
            refs: ["m1"],
          },
        ],
        skill_fixes: [],
      }),
    ],
  };
};

describe("seventeenth round: learning reads as the run reads (R1, R3)", () => {
  test("an agents' DM: only the exchanges of the same person reach learning", async () => {
    const seen = { prompt: "" };
    f = await setup({ reply: learning(seen) as never });
    const w = await world();
    const ops = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    const { openAgentDm } = await import("../src/dms");
    const dm = await openAgentDm(f.db, f.org.id, ops.id, f.agent.id);
    const forCarla = await runOf(ops.id, w.carla.id, f.general.id, "@ops pergunte ao dev");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forCarla.runId, hop: 1 },
      body: "Para a Carla: o segredo-211?",
    });
    const forBruno = await runOf(ops.id, w.bruno.id, f.general.id, "@ops pergunte ao dev");
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forBruno.runId, hop: 1 },
      body: "Para o Bruno: o prazo?",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "mention",
        hop: 2,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("no run");
    await learnRun(f.context, { orgId: f.org.id, runId: run.id, signal: "correction" });
    expect(seen.prompt).toContain("prazo");
    expect(seen.prompt).not.toContain("segredo-211");
  });

  test("a person's own skill and a sealed memory stay out; learning reached on the way saves nothing", async () => {
    const seen = { prompt: "" };
    f = await setup({ reply: learning(seen) as never });
    const w = await world();
    await lendWorkspaceKey();
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: "skill-segredo-212",
      name: "skill-segredo-212",
      description: "x",
      body: "x",
      source: "agent",
      ownerAgentId: w.dot.id,
      ownerUserId: w.bruno.id,
    });
    await itemOf(w.dot.id, null, "x", { kind: "period_summary", title: "Resumo segredo-213", subject: "periodo" });
    const ctx = await dotRun(w, w.finance.id, "@dot o aprendido-210 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId, signal: "correction" });
    expect(seen.prompt).toContain("aprendido-210");
    expect(seen.prompt).not.toContain("segredo-212");
    expect(seen.prompt).not.toContain("segredo-213");
    // A memory from a private conversation elsewhere would reach the run: since the twenty-first round its title isn't
    // sent at all, so the run stays unreached and learns (what learning reads while saving is the eighteenth round's).
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    await addChannelMember(f.db, w.bruno.id, f.org.id, board.id, { userId: w.carla.id });
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o plano-214",
    });
    await itemOf(w.dot.id, null, "O plano-214.", { title: "Plano-214", subject: "plano", sourceIds: [said.id] });
    const again = await dotRun(w, w.withDot.id, "@dot o aprendido-215 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, again.runId));
    const res = await learnRun(f.context, { orgId: f.org.id, runId: again.runId, signal: "correction" });
    expect(res.skipped).toBeUndefined();
    expect(seen.prompt).not.toContain("Plano-214");
    expect(await reachedRow(again.runId)).toBe(false);
  });
});

describe("seventeenth round: outcomes reach reflection and proposals only where everyone reads (R2)", () => {
  test("reflection reads no outcome of a private conversation elsewhere", async () => {
    let prompt = "";
    f = await setup({
      reply: (req) => {
        const system = systemText(req.system);
        if (system.includes("You maintain the shared memory of a team")) {
          prompt = JSON.stringify(req.messages);
          return { chunks: [JSON.stringify({ items: [], summary: "" })] };
        }
        return { chunks: ["ok"] };
      },
    });
    const w = await world();
    await f.db.insert(schema.outcomes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      kind: "deploy",
      polarity: "negative",
      source: "tool",
      summary: "o segredo-216 quebrou",
      channelId: w.finance.id,
    });
    await f.db.insert(schema.outcomes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      kind: "deploy",
      polarity: "positive",
      source: "tool",
      summary: "o público-217 subiu",
      channelId: f.general.id,
    });
    const root = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "como foi o deploy?",
    });
    const ran = await runOf(f.agent.id, f.owner.id, f.general.id);
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "agent", agentId: f.agent.id, runId: ran.runId, hop: 1 },
      body: "Subiu.",
    });
    await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect(prompt).toContain("público-217");
    expect(prompt).not.toContain("segredo-216");
  });

  test("a proposal only from outcomes placed where every member reads; one placed nowhere blocks it", async () => {
    f = await setup();
    const w = await world();
    const outcome = async (channelId: string | null) => {
      const [o] = await f.db
        .insert(schema.outcomes)
        .values({ orgId: f.org.id, kind: "deploy", polarity: "positive", source: "tool", summary: "x", channelId })
        .returning();
      return o?.id ?? "";
    };
    const strong = {
      kind: "decision",
      trust: "high",
      verified: true,
      confidence: 0.95,
      relevance: 0.95,
      recurrence: 5,
    };
    const privately = await itemOf(null, null, "Deploy só às sextas.", {
      ...strong,
      subject: "a",
      sourceIds: [await outcome(w.finance.id)],
    });
    expect(await proposeFromItem({ db: f.db }, privately)).toBeNull();
    const nowhere = await itemOf(null, null, "Deploy só às quartas.", {
      ...strong,
      subject: "b",
      sourceIds: [await outcome(null)],
    });
    expect(await proposeFromItem({ db: f.db }, nowhere)).toBeNull();
    const openly = await itemOf(null, null, "Deploy às quintas.", {
      ...strong,
      subject: "c",
      sourceIds: [await outcome(f.general.id)],
    });
    expect(await proposeFromItem({ db: f.db }, openly)).not.toBeNull();
  });
});

describe("seventeenth round: a routine's mail event as a personal run reads it (R1)", () => {
  test("its owner's mail comes in where only they read, marked; elsewhere only how many arrived", async () => {
    f = await setup();
    const w = await world();
    const [account] = await f.db
      .insert(schema.mailAccounts)
      .values({ orgId: f.org.id, provider: "imap", via: "imap", createdByUserId: w.bruno.id })
      .returning();
    // Dot reads it (nineteenth round: checked live wherever its mail is read).
    await f.db.insert(schema.agentScopes).values({
      orgId: f.org.id,
      agentId: w.dot.id,
      connectionId: account?.id,
      scope: "mail:read",
      grantedByUserId: w.bruno.id,
    });
    const event = {
      type: "email.received",
      accountId: account?.id,
      messages: [{ id: "1", from: "cliente@x.com", subject: "o segredo-218", date: "", snippet: "" }],
      extra: 0,
      // As `mailMerge` writes it (eighteenth round): who, what and where, in one line each.
      summary: '1 new email in bruno@x.com (INBOX). - cliente@x.com · "o segredo-218"',
    };
    const mailEventAsRun = (run: Awaited<ReturnType<typeof runRow>>, agent: { scope: string }, e: typeof event) =>
      routineEventAsRun(f.db, run, agent, { id: null, agentId: w.dot.id, creatorUserId: w.bruno.id }, e);
    const dot = await dotAgent(w);
    const shared = await dotRun(w, w.finance.id);
    const there = await mailEventAsRun(await runRow(shared.runId), dot, event);
    expect(JSON.stringify(there)).not.toContain("segredo-218");
    expect(JSON.stringify(there)).not.toContain("bruno@x.com");
    expect(there).toEqual({ type: "email.received", count: 1, withheld: true } as never);
    expect(await reachedRow(shared.runId)).toBe(false);
    const alone = await dotRun(w, w.withDot.id);
    expect(JSON.stringify(await mailEventAsRun(await runRow(alone.runId), dot, event))).toContain("segredo-218");
    expect(await reachedRow(alone.runId)).toBe(true);
  });
});

describe("seventeenth round: a personal agent's rule holds only where its words may go (R1, R2)", () => {
  test("a rule given in its owner's DM stays out of a run others read; it names the run that saved it", async () => {
    f = await setup();
    const w = await world();
    const saving = await dotRun(w, w.withDot.id, "sempre me chame de chefe-219");
    const saved = await use(contextTools(), saving, "remember", {
      kind: "rule",
      content: "Chamar o Bruno de chefe-219.",
    });
    expect(saved.isError).toBeFalsy();
    const [rule] = (await f.db.select().from(schema.contextItems)).filter((i) => i.kind === "rule");
    expect(rule?.sourceIds).toContain(saving.runId);
    const agent = { id: w.dot.id, ownerUserId: w.bruno.id, scope: "personal" };
    const shared = await dotRun(w, w.finance.id);
    expect((await rulesForRun(f.db, await runRow(shared.runId), agent)).text).not.toContain("chefe-219");
    const alone = await dotRun(w, w.withDot.id);
    expect((await rulesForRun(f.db, await runRow(alone.runId), agent)).text).toContain("chefe-219");
    // One saved before runs named themselves (its DM message alone): placed by where it was said.
    await f.db
      .update(schema.contextItems)
      .set({ sourceIds: rule?.sourceIds.filter((id) => id !== saving.runId) })
      .where(eq(schema.contextItems.id, rule?.id ?? ""));
    const later = await dotRun(w, w.finance.id);
    expect((await rulesForRun(f.db, await runRow(later.runId), agent)).text).not.toContain("chefe-219");
  });
});

describe("seventeenth round: a quote is placed where its source is (R5)", () => {
  test("replying to an earlier message of its own channel's top level doesn't reach the run", async () => {
    f = await setup();
    const w = await world();
    const earlier = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.carla.id },
      body: "o fechamento-220",
    });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "@dot e isso?",
      meta: { replyTo: { messageId: earlier.id, excerpt: "o fechamento-220", authorName: "Carla" } },
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: w.finance.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, run);
    const built = JSON.stringify(await buildRunContext(f.db, run, await dotAgent(w), { maxMessages: 30 }));
    expect(built).toContain("fechamento-220");
    expect(await reachedRow(run.id)).toBe(false);
  });
});

/** A connector connection: the workspace's (`owner` null) or one person's own. */
async function connection(owner: string | null) {
  const [c] = await f.db
    .insert(schema.connectorConnections)
    .values({
      orgId: f.org.id,
      connector: "telegram",
      label: "Bot",
      serverUrl: "https://example.invalid",
      authType: "none",
      toolPrefix: `t${crypto.randomUUID().slice(0, 6)}`,
      ownerUserId: owner,
    })
    .returning();
  if (!c) throw new Error("no connection");
  return c;
}

describe("eighteenth round: what fired a routine, as its run may read it (R1)", () => {
  test("a person's own Telegram connection feeds only their routines; the workspace's feeds all, reached when shown", async () => {
    f = await setup();
    const w = await world("admin");
    // Stored with who it was for as it came (thirty-fifth round, H2).
    const telegram = (connectionId: string, audience: unknown = "workspace") => ({
      type: "telegram.message",
      summary: "Cliente escreveu: o segredo-230",
      text: "o segredo-230",
      source: { kind: "connection", id: connectionId, audience },
    });
    const dot = await dotAgent(w);
    const dotsRoutine = { id: null, agentId: w.dot.id, creatorUserId: w.bruno.id };
    const theirs = await connection(w.carla.id);
    const run = await dotRun(w, w.withDot.id);
    const denied = await routineEventAsRun(f.db, await runRow(run.runId), dot, dotsRoutine, telegram(theirs.id));
    expect(denied).toEqual({ type: "telegram.message", count: 1, withheld: true } as never);
    expect(await reachedRow(run.runId)).toBe(false);
    // Not this routine's creator's own: no run reads it, whatever its agent (here a workspace one's).
    const plain = await runOf(f.agent.id, w.bruno.id, w.withDot.id);
    expect(
      await routineEventAsRun(
        f.db,
        await runRow(plain.runId),
        { scope: "workspace" },
        { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id },
        telegram(theirs.id),
      ),
    ).toEqual({ type: "telegram.message", count: 1, withheld: true } as never);
    const workspace = await connection(null);
    // Read while Dot holds the bot's grant (thirty-fifth round, H2).
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, connectionId: workspace.id, scope: "telegram:messages.read" });
    clearCaches();
    const shown = await routineEventAsRun(f.db, await runRow(run.runId), dot, dotsRoutine, telegram(workspace.id));
    expect(JSON.stringify(shown)).toContain("segredo-230");
    expect(await reachedRow(run.runId)).toBe(true);
  });

  test("an event that should name its source and doesn't reads as its type and count", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const github = { type: "github.pr_opened", summary: "PR #1 opened: o segredo-231", repo: "acme/app" };
    const agent = { scope: "workspace" };
    const devsRoutine = { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id };
    expect(await routineEventAsRun(f.db, await runRow(run.runId), agent, devsRoutine, github)).toEqual({
      type: "github.pr_opened",
      count: 1,
      withheld: true,
    } as never);
    const sourced = { ...github, source: { kind: "github", repo: "acme/app" } };
    expect(
      JSON.stringify(await routineEventAsRun(f.db, await runRow(run.runId), agent, devsRoutine, sourced)),
    ).toContain("segredo-231");
  });

  test("a person's own connected app's notes reach their agent's run only where they alone read it", async () => {
    f = await setup();
    const w = await world();
    const mine = await connection(w.bruno.id);
    const tools = [{ name: "x", connectionId: mine.id, serverInstructions: "Use a conta segredo-232." }];
    const dot = await dotAgent(w);
    const shared = await dotRun(w, w.finance.id);
    expect(await connectorNotesAsRun(f.db, { orgId: f.org.id, id: shared.runId }, dot, tools)).toEqual([]);
    expect(await reachedRow(shared.runId)).toBe(false);
    const alone = await dotRun(w, w.withDot.id);
    expect(await connectorNotesAsRun(f.db, { orgId: f.org.id, id: alone.runId }, dot, tools)).toEqual(tools);
    expect(await reachedRow(alone.runId)).toBe(true);
  });
});

describe("eighteenth round: outcomes resolved before reflection and proposals (R2)", () => {
  test("reflection reads no outcome of a confidential thread, a personal agent's run, or a run that is gone", async () => {
    let prompt = "";
    f = await setup({
      reply: (req) => {
        if (systemText(req.system).includes("You maintain the shared memory of a team")) {
          prompt = JSON.stringify(req.messages);
          return { chunks: [JSON.stringify({ items: [], summary: "" })] };
        }
        return { chunks: ["ok"] };
      },
    });
    const w = await world();
    const sealedRoot = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "confidencial",
    });
    await f.db
      .insert(schema.confidentialThreads)
      .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: sealedRoot.id });
    const dots = await runOf(w.dot.id, w.bruno.id, f.general.id);
    const outcome = (summary: string, extra: Record<string, unknown>) =>
      f.db.insert(schema.outcomes).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        kind: "deploy",
        polarity: "negative",
        source: "tool",
        summary,
        channelId: f.general.id,
        ...extra,
      });
    await outcome("o segredo-233", { threadRootId: sealedRoot.id });
    await outcome("o segredo-234", { runId: dots.runId });
    await outcome("o segredo-235", { runId: crypto.randomUUID() });
    await outcome("o público-236", {});
    const root = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "como foi o deploy?",
    });
    const ran = await runOf(f.agent.id, f.owner.id, f.general.id);
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "agent", agentId: f.agent.id, runId: ran.runId, hop: 1 },
      body: "Subiu.",
    });
    await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect(prompt).toContain("público-236");
    for (const secret of ["segredo-233", "segredo-234", "segredo-235"]) expect(prompt).not.toContain(secret);
  });

  test("a proposal never comes of an outcome in a confidential thread", async () => {
    f = await setup();
    await world();
    const sealedRoot = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "confidencial",
    });
    await f.db
      .insert(schema.confidentialThreads)
      .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: sealedRoot.id });
    const [o] = await f.db
      .insert(schema.outcomes)
      .values({
        orgId: f.org.id,
        kind: "deploy",
        polarity: "positive",
        source: "tool",
        summary: "x",
        channelId: f.general.id,
        threadRootId: sealedRoot.id,
      })
      .returning();
    const strong = {
      kind: "decision",
      trust: "high",
      verified: true,
      confidence: 0.95,
      relevance: 0.95,
      recurrence: 5,
    };
    const item = await itemOf(null, null, "Deploy às sextas.", { ...strong, subject: "d", sourceIds: [o?.id ?? ""] });
    expect(await proposeFromItem({ db: f.db }, item)).toBeNull();
  });

  test("a proposal reads its item as it stands when claimed, not as it was handed in", async () => {
    f = await setup();
    await world();
    const strong = {
      kind: "decision",
      trust: "high",
      verified: true,
      confidence: 0.95,
      relevance: 0.95,
      recurrence: 5,
    };
    const item = await itemOf(null, null, "Deploy às quintas.", {
      ...strong,
      subject: "e",
      channelIds: [f.general.id],
    });
    const proposal = await proposeFromItem({ db: f.db }, { ...item, content: "Deploy às quintas, o segredo-237." });
    expect(proposal?.proposedText).toContain("Deploy às quintas.");
    expect(proposal?.proposedText).not.toContain("segredo-237");
  });
});

describe("eighteenth round: learning keeps nothing once reached on the way (R6)", () => {
  test("a candidate it reads while saving reaches it: that save and every later one write nothing", async () => {
    const seen = { prompt: "" };
    f = await setup({ reply: learning(seen) as never });
    const w = await world();
    await lendWorkspaceKey();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o plano-238",
    });
    // An item on the same subject as what it learns, kept out of the prompt's ten newest: found only while saving.
    await itemOf(w.dot.id, null, "O plano-238.", { kind: "lesson", subject: "aprendido", sourceIds: [said.id] });
    const open = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "notas",
    });
    for (let i = 0; i < 10; i++)
      await itemOf(w.dot.id, null, `Nota ${i}.`, {
        kind: "note",
        subject: `nota ${i}`,
        title: `Nota ${i}`,
        sourceIds: [open.id],
      });
    const ctx = await dotRun(w, w.withDot.id, "@dot o aprendido-210 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    const res = await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId, signal: "correction" });
    expect(res.skipped).toBe("learning_off");
    expect(JSON.stringify(await f.db.select().from(schema.contextItems))).not.toContain("aprendido-210");
  });
});

describe("eighteenth round: a personal agent's rules resolve every source (R1)", () => {
  test("a rule naming a source that resolves to nothing, or made of confidential text, stays out", async () => {
    f = await setup();
    const w = await world();
    const alone = await dotRun(w, w.withDot.id);
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "person", userId: w.bruno.id },
      body: "regra",
    });
    const rule = (content: string, sourceIds: string[]) =>
      f.db.insert(schema.contextItems).values({
        orgId: f.org.id,
        kind: "rule",
        scopeType: "agent",
        scopeId: w.dot.id,
        agentId: w.dot.id,
        title: "Regra",
        subjectKey: content,
        content,
        sourceIds,
        trust: "high",
        createdByKind: "person",
        createdById: w.bruno.id,
      });
    await rule("Regra válida-239.", [said.id]);
    await rule("Regra fantasma-240.", [said.id, crypto.randomUUID()]);
    const agent = { id: w.dot.id, ownerUserId: w.bruno.id, scope: "personal" };
    const text = (await rulesForRun(f.db, await runRow(alone.runId), agent)).text;
    expect(text).toContain("válida-239");
    expect(text).not.toContain("fantasma-240");
  });
});

describe("eighteenth round: agents' DM checks decide without marking (R5)", () => {
  test("checking an item made of another conversation's words leaves the run unreached", async () => {
    f = await setup();
    const w = await world();
    const ops = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    const { openAgentDm } = await import("../src/dms");
    const { agentsDmReads } = await import("../src/agents-dm-reads");
    const dm = await openAgentDm(f.db, f.org.id, ops.id, w.dot.id);
    const asking = await runOf(ops.id, w.bruno.id, w.finance.id, "@ops pergunte ao dot");
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: asking.runId, hop: 1 },
      body: "o prazo?",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "mention",
        hop: 2,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, run);
    const reads = await agentsDmReads(f.db, f.org.id, dm.id, async () => w.bruno.id, run.id);
    await reads?.item({ kind: "note", channelIds: [dm.id], sourceIds: [asked.id] });
    await reads?.ofRun(asking.runId);
    expect(await reachedRow(run.id)).toBe(false);
  });
});

describe("eighteenth round: a personal agent's routines reach where its owner does (R4)", () => {
  test("it reports to a channel its owner's reach takes it to, without being a member", async () => {
    f = await setup();
    const w = await world();
    await setPersonalAgentReach({ db: f.db }, w.bruno.id, f.org.id, w.dot.id, {
      channels: { mode: "all" },
      dms: { mode: "all" },
    });
    const { createRoutine } = await import("../src/routines");
    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub, context: f.context }, w.bruno.id, f.org.id, {
      name: "Resumo",
      agentId: w.dot.id,
      prompt: "Resuma o dia.",
      target: { type: "channel", channelId: w.finance.id },
      trigger: { type: "schedule", phrase: "a cada hora", timezone: "UTC" },
    });
    expect(routine.id).toBeTruthy();
    // Nineteenth round: its first firing starts its run there (not paused: it is in no channel), and the next one reads
    // the report it left there (`routineReportAccess` by its owner's reach).
    const { runRoutineNow } = await import("../src");
    const deps = { db: f.db, pubsub: f.pubsub, context: f.context };
    await runRoutineNow(deps, w.bruno.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    const [first] = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, routine.id));
    expect(first?.code ?? null).not.toBe("agent_not_in_channel");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.background, true));
    if (!run || !first) throw new Error(`no routine run: ${JSON.stringify(first)}`);
    const report = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 0, stretchId: null },
      body: "Resumo de ontem: tudo calmo.",
      meta: { routine: { id: routine.id, name: "Resumo", runId: first.id } },
    });
    await f.db
      .update(schema.routineRuns)
      .set({ status: "reported", messageId: report.id, createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.routineRuns.id, first.id));
    const dot = (await f.db.select().from(schema.agents).where(eq(schema.agents.id, w.dot.id)))[0];
    if (!dot) throw new Error("no agent");
    const built = JSON.stringify(await buildRunContext(f.db, run, dot, { maxMessages: 30, routine: true }));
    expect(built).toContain("tudo calmo");
  });

  test("a chat event reaches its run only where everyone it reports to reads where it was said, marked", async () => {
    f = await setup();
    const w = await world();
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.carla.id },
      body: "o segredo-241",
    });
    const events = [{ messageId: said.id, channel: { id: w.finance.id }, text: "o segredo-241" }];
    // #general is read by someone #finance isn't.
    await member("dora");
    const alone = await dotRun(w, w.withDot.id);
    const there = await chatEventsAsRun(f.db, { orgId: f.org.id, id: alone.runId }, true, events);
    expect(there.events).toHaveLength(1);
    const wider = await dotRun(w, f.general.id);
    expect((await chatEventsAsRun(f.db, { orgId: f.org.id, id: wider.runId }, true, events)).events).toEqual([]);
    await there.takeIn(there.events);
    expect(await reachedRow(alone.runId)).toBe(true);
  });
});

describe("eighteenth round: learning's memory titles in an agents' DM (R1)", () => {
  test("only what was kept for the same person, as retrieval reads it", async () => {
    const seen = { prompt: "" };
    f = await setup({ reply: learning(seen) as never });
    const w = await world();
    await lendWorkspaceKey();
    const ops = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    const { openAgentDm } = await import("../src/dms");
    const dm = await openAgentDm(f.db, f.org.id, ops.id, w.dot.id);
    const forCarla = await runOf(ops.id, w.carla.id, f.general.id, "@ops pergunte ao dot");
    const carlas = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forCarla.runId, hop: 1 },
      body: "Para a Carla",
    });
    await itemOf(w.dot.id, null, "x", {
      title: "Título segredo-242",
      subject: "carla",
      channelIds: [dm.id],
      sourceIds: [carlas.id],
    });
    const forBruno = await runOf(ops.id, w.bruno.id, f.general.id, "@ops pergunte ao dot");
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forBruno.runId, hop: 1 },
      body: "Para o Bruno: o aprendido-210 vale?",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "mention",
        hop: 2,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, run);
    await learnRun(f.context, { orgId: f.org.id, runId: run.id, signal: "correction" });
    expect(seen.prompt).toContain("aprendido-210");
    expect(seen.prompt).not.toContain("segredo-242");
  });
});

describe("nineteenth round: what fired a routine, checked live, entry by entry (R1)", () => {
  test("a connected app's call whose connection is gone reads as its type and count", async () => {
    f = await setup();
    const w = await world();
    const gone = await connection(null);
    await f.db
      .update(schema.connectorConnections)
      .set({ revokedAt: new Date() })
      .where(eq(schema.connectorConnections.id, gone.id));
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const event = {
      type: "webhook.received",
      summary: "1 webhook call",
      calls: [{ connectionId: gone.id, body: "o segredo-250" }],
    };
    const gated = await routineEventAsRun(
      f.db,
      await runRow(run.runId),
      { scope: "workspace" },
      { id: crypto.randomUUID(), agentId: f.agent.id, creatorUserId: w.bruno.id },
      event,
    );
    expect(JSON.stringify(gated)).not.toContain("segredo-250");
    expect(gated).toMatchObject({ withheld: true });
  });

  test("queued mail reads as a count once the mailbox is gone or the agent no longer reads it", async () => {
    f = await setup();
    const w = await world();
    const [account] = await f.db
      .insert(schema.mailAccounts)
      .values({ orgId: f.org.id, provider: "imap", via: "imap", createdByUserId: w.bruno.id })
      .returning();
    const event = {
      type: "email.received",
      accountId: account?.id,
      messages: [{ id: "1", from: "c@x.com", subject: "o segredo-251", date: "", snippet: "" }],
      summary: "o segredo-251",
    };
    const routine = { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id };
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const read = async () =>
      JSON.stringify(await routineEventAsRun(f.db, await runRow(run.runId), { scope: "workspace" }, routine, event));
    // The agent never read it.
    expect(await read()).not.toContain("segredo-251");
    await f.db.insert(schema.agentScopes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: account?.id,
      scope: "mail:read",
      grantedByUserId: w.bruno.id,
    });
    clearCaches();
    expect(await read()).toContain("segredo-251");
    await f.db
      .update(schema.mailAccounts)
      .set({ revokedAt: new Date() })
      .where(eq(schema.mailAccounts.id, account?.id ?? ""));
    expect(await read()).not.toContain("segredo-251");
  });

  test("joined events are decided each on its own source; a member's personal routine gets no workspace bot", async () => {
    f = await setup();
    const w = await world();
    const gone = await connection(null);
    await f.db
      .update(schema.connectorConnections)
      .set({ revokedAt: new Date() })
      .where(eq(schema.connectorConnections.id, gone.id));
    const bot = await connection(null);
    // Stored as the workspace's as it came, read while the agent holds the grant (thirty-fifth round, H2).
    for (const c of [gone, bot])
      await f.db
        .insert(schema.agentScopes)
        .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: c.id, scope: "telegram:messages.read" });
    clearCaches();
    const entry = (id: string, text: string) => ({
      summary: text,
      text,
      source: { kind: "connection", id, audience: "workspace" },
    });
    const event = {
      type: "telegram.message",
      events: [entry(gone.id, "o segredo-252"), entry(bot.id, "o público-253")],
      extra: 0,
      summary: "2 events: o segredo-252, o público-253",
    };
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = await routineEventAsRun(
      f.db,
      await runRow(run.runId),
      { scope: "workspace" },
      { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id },
      event,
    );
    expect(JSON.stringify(gated)).toContain("público-253");
    expect(JSON.stringify(gated)).not.toContain("segredo-252");
    // Bruno, a member, doesn't manage the workspace's connections: his personal agent's routine doesn't get its bot.
    const dots = await dotRun(w, w.withDot.id);
    const dot = await dotAgent(w);
    expect(
      await routineEventAsRun(
        f.db,
        await runRow(dots.runId),
        dot,
        { id: null, agentId: w.dot.id, creatorUserId: w.bruno.id },
        {
          type: "telegram.message",
          summary: "o público-253",
          source: { kind: "connection", id: bot.id },
        },
      ),
    ).toMatchObject({ withheld: true });
  });

  test("a new task reaches a routine only when its creator and everyone the run answers see it, marked", async () => {
    f = await setup();
    const w = await world();
    const dora = await member("dora");
    const task = await createIssue({ db: f.db }, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: "Orçamento segredo-254",
      channelId: w.finance.id,
    });
    const event = { type: "issue.created", summary: `New issue #${task.number} (id ${task.id})`, issueId: task.id };
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const forDora = await routineEventAsRun(
      f.db,
      await runRow(run.runId),
      { scope: "workspace" },
      { id: null, agentId: f.agent.id, creatorUserId: dora.id },
      event,
    );
    expect(forDora).toMatchObject({ withheld: true });
    const dot = await dotAgent(w);
    const dotsRoutine = { id: null, agentId: w.dot.id, creatorUserId: w.bruno.id };
    const wide = await dotRun(w, f.general.id);
    expect(await routineEventAsRun(f.db, await runRow(wide.runId), dot, dotsRoutine, event)).toMatchObject({
      withheld: true,
    });
    const alone = await dotRun(w, w.withDot.id);
    expect(JSON.stringify(await routineEventAsRun(f.db, await runRow(alone.runId), dot, dotsRoutine, event))).toContain(
      task.id,
    );
    expect(await reachedRow(alone.runId)).toBe(true);
  });
});

describe("nineteenth round: memory and its lineage (R2)", () => {
  test("a personal agent's refused card teaches no memory and its outcome keeps no title", async () => {
    f = await setup();
    const w = await world();
    const ctx = await dotRun(w, w.withDot.id);
    const approval = {
      id: crypto.randomUUID(),
      orgId: f.org.id,
      agentId: w.dot.id,
      runId: ctx.runId,
      status: "refused",
      tool: "send_email",
      title: "Enviar o segredo-255",
      reason: "não mande o segredo-255",
      channelId: w.withDot.id,
      threadRootId: ctx.triggerMessageId,
    };
    expect(await learnFromRefusal({ db: f.db }, approval as never)).toBeNull();
    expect(JSON.stringify(await f.db.select().from(schema.contextItems))).not.toContain("segredo-255");
    expect(JSON.stringify(await f.db.select().from(schema.outcomes))).not.toContain("segredo-255");
  });

  test("a proposal never comes of an item made of a confidential thread's message", async () => {
    f = await setup();
    await world();
    const root = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "confidencial",
    });
    await f.db
      .insert(schema.confidentialThreads)
      .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: root.id });
    const strong = {
      kind: "decision",
      trust: "high",
      verified: true,
      confidence: 0.95,
      relevance: 0.95,
      recurrence: 5,
    };
    const item = await itemOf(null, null, "Deploy às sextas.", { ...strong, subject: "f", sourceIds: [root.id] });
    expect(await proposeFromItem({ db: f.db }, item)).toBeNull();
  });

  test("reflection's summary names the outcomes it was written with", async () => {
    f = await setup({
      reply: (req) =>
        systemText(req.system).includes("You maintain the shared memory of a team")
          ? { chunks: [JSON.stringify({ items: [], summary: "O deploy subiu." })] }
          : { chunks: ["ok"] },
    });
    await world();
    const [o] = await f.db
      .insert(schema.outcomes)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        kind: "deploy",
        polarity: "positive",
        source: "tool",
        summary: "subiu",
        channelId: f.general.id,
      })
      .returning();
    const root = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "como foi o deploy?",
    });
    const ran = await runOf(f.agent.id, f.owner.id, f.general.id);
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "agent", agentId: f.agent.id, runId: ran.runId, hop: 1 },
      body: "Subiu.",
    });
    await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    const [summary] = (await f.db.select().from(schema.contextItems)).filter((i) => i.kind === "thread_summary");
    expect(summary?.sourceIds).toContain(o?.id);
  });
});

describe("nineteenth round: free time places the run by what shaped it (R1)", () => {
  test("its owner's own event that shaped the slots reaches the run", async () => {
    f = await setup();
    const w = await world();
    const now = Date.now();
    const [event] = await f.db
      .insert(schema.calendarEvents)
      .values({
        orgId: f.org.id,
        title: "Consulta",
        startAt: new Date(now - 3_600_000),
        endAt: new Date(now + 3 * 86_400_000),
        createdByType: "person",
        createdById: w.bruno.id,
      })
      .returning();
    await f.db.insert(schema.calendarAttendees).values({
      orgId: f.org.id,
      eventId: event?.id ?? "",
      attendeeType: "person",
      attendeeId: w.bruno.id,
      status: "accepted",
    });
    const ctx = await dotRun(w, w.withDot.id);
    await direct(createCalendarToolSource({ db: f.db }), ctx, "find_free_time", {
      participants: ["@bruno"],
      duration_minutes: 30,
      days: 7,
    });
    expect(await reachedRow(ctx.runId)).toBe(true);
  });
});

/** A routine of `agentId` made by `creatorId`, as a row (its trigger's own rows added by each test). */
async function routineRow(agentId: string, creatorId: string) {
  const [r] = await f.db
    .insert(schema.routines)
    .values({
      orgId: f.org.id,
      agentId,
      name: "Rotina",
      prompt: "x",
      target: { type: "dm" },
      triggerType: "event",
      access: "act",
      createdByUserId: creatorId,
    })
    .returning();
  if (!r) throw new Error("no routine");
  return r;
}

const mailbox = async (owner: string, agentId: string) => {
  const [account] = await f.db
    .insert(schema.mailAccounts)
    .values({ orgId: f.org.id, provider: "imap", via: "imap", createdByUserId: owner })
    .returning();
  if (!account) throw new Error("no mailbox");
  await f.db
    .insert(schema.agentScopes)
    .values({ orgId: f.org.id, agentId, connectionId: account.id, scope: "mail:read", grantedByUserId: owner });
  clearCaches();
  return account;
};

describe("twentieth round: consolidation candidates read as retrieval does (R1)", () => {
  test("remember never quotes a memory of a conversation the run doesn't read where it answers", async () => {
    f = await setup();
    const w = await world();
    const old = await itemOf(f.agent.id, null, "o segredo-260 do mês", {
      createdByKind: "person",
      channelIds: [w.finance.id],
    });
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev anote o orçamento");
    const res = await use(contextTools(), ctx, "remember", {
      title: "Orçamento",
      key: "orcamento do mes",
      content: "Outro valor, bem diferente do anterior, para o mês.",
      basis: "found",
    });
    expect(res.content).not.toContain("segredo-260");
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, old.id));
    expect([row?.status, row?.disputed]).toEqual(["active", false]);
  });
});

describe("twentieth round: mail keeps its own mailbox (R1, R2)", () => {
  test("a message of a mailbox the routine no longer watches reads as a count; a released batch stays its own", async () => {
    f = await setup();
    const w = await world();
    const first = await mailbox(w.bruno.id, f.agent.id);
    const second = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    // Its watch moved to the second mailbox.
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: second.id })
      .returning();
    const event = {
      type: "email.received",
      accountId: second.id,
      watchId: watch?.id,
      messages: [
        {
          accountId: first.id,
          folder: "INBOX",
          id: "1",
          from: "a@x.com",
          subject: "o segredo-261",
          date: new Date().toISOString(),
          snippet: "",
        },
        {
          accountId: second.id,
          folder: "INBOX",
          id: "2",
          from: "b@x.com",
          subject: "o público-262",
          date: new Date().toISOString(),
          snippet: "",
        },
      ],
      extra: 0,
      summary: "2 new emails: o segredo-261, o público-262",
    };
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        event,
      ),
    );
    expect(gated).toContain("público-262");
    expect(gated).not.toContain("segredo-261");
    // A failed run of the first mailbox's mail: never handed to the second mailbox's batch.
    const [failed] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "event",
        status: "failed",
        event: { ...event, accountId: first.id, messages: [event.messages[0]] },
      })
      .returning();
    expect(await releaseRoutineEmails({ db: f.db }, failed?.id ?? "")).toBe(false);
  });
});

describe("twentieth round: webhook calls and pull requests, by their source now (R1)", () => {
  test("a call kept before calls named their source reads as a count for a connected app's routine", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const app = await connection(null);
    await f.db.insert(schema.routineHooks).values({
      routineId: routine.id,
      orgId: f.org.id,
      keyId: "k",
      tokenHash: crypto.randomUUID(),
      source: { connectionId: app.id, event: "millionsend.email.received", filter: {} },
    });
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gate = (calls: Record<string, unknown>[]) =>
      routineEventAsRun(
        f.db,
        { orgId: f.org.id, id: run.runId },
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        { type: "webhook.received", calls, summary: "" },
      );
    expect(await gate([{ body: "o segredo-263" }])).toMatchObject({ withheld: true });
  });

  test("a pull request of a repository taken off the agent's list since reads as a count", async () => {
    f = await setup();
    const w = await world();
    await f.db
      .insert(schema.agentRepositories)
      .values({ orgId: f.org.id, agentId: f.agent.id, repo: "acme/web", position: 0 });
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const event = {
      type: "github.pr_opened",
      summary: "PR #1 opened: o segredo-264",
      repo: "acme/app",
      source: { kind: "github", repo: "acme/app" },
    };
    expect(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id },
        event,
      ),
    ).toMatchObject({ withheld: true });
  });
});

describe("twentieth round: shared memory writes checked under the run's lock (R6)", () => {
  test("a run reached by the time it writes keeps nothing others read; its own agent's memory still", async () => {
    f = await setup();
    const w = await world();
    const ctx = await dotRun(w, w.withDot.id);
    await f.db.update(schema.agentRuns).set({ personalReached: true }).where(eq(schema.agentRuns.id, ctx.runId));
    const judging = memoryJudging(f.context, { db: f.db, agentId: w.dot.id, runId: ctx.runId });
    const forBruno = consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "preference",
        scopeType: "person",
        scopeId: w.bruno.id,
        agentId: w.dot.id,
        subject: "tom",
        content: "o segredo-265",
        trust: "high",
      },
      judging,
    );
    await expect(forBruno).rejects.toBeInstanceOf(HeldOnTheWay);
    const own = await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "note",
        scopeType: "agent",
        scopeId: w.dot.id,
        agentId: w.dot.id,
        subject: "nota",
        content: "Uma nota.",
        trust: "high",
      },
      judging,
    );
    expect(own.action).toBe("created");
    expect(JSON.stringify(await f.db.select().from(schema.contextItems))).not.toContain("segredo-265");
  });
});

describe("twentieth round: a personal agent's proposed event (R4)", () => {
  test("its owner's confirmation makes the event, without the agent as an attendee", async () => {
    f = await setup();
    const w = await world();
    const ctx = await dotRun(w, w.withDot.id);
    const start = new Date(Date.now() + 86_400_000);
    const card = await proposeCalendarEvent(
      { db: f.db, pubsub: f.pubsub },
      { ...ctx, agentId: w.dot.id },
      {
        title: "Revisão",
        start: start.toISOString(),
        end: new Date(start.getTime() + 3_600_000).toISOString(),
        participants: [{ type: "person", id: w.bruno.id }],
      },
    );
    const proposalId = (card as { proposal?: { id: string }; id?: string }).proposal?.id ?? (card as { id: string }).id;
    const confirmed = await confirmCalendarProposal({ db: f.db, pubsub: f.pubsub }, w.bruno.id, f.org.id, proposalId);
    expect(confirmed).toBeTruthy();
  });
});

describe("twentieth round: only what reaches the model marks the run (R5)", () => {
  test("free time marks no event after the slots it returns", async () => {
    f = await setup();
    const w = await world();
    const later = new Date(Date.now() + 5 * 86_400_000);
    const [event] = await f.db
      .insert(schema.calendarEvents)
      .values({
        orgId: f.org.id,
        title: "Viagem",
        startAt: later,
        endAt: new Date(later.getTime() + 86_400_000),
        createdByType: "person",
        createdById: w.bruno.id,
      })
      .returning();
    await f.db.insert(schema.calendarAttendees).values({
      orgId: f.org.id,
      eventId: event?.id ?? "",
      attendeeType: "person",
      attendeeId: w.bruno.id,
      status: "accepted",
    });
    const ctx = await dotRun(w, w.withDot.id);
    const res = await direct(createCalendarToolSource({ db: f.db }), ctx, "find_free_time", {
      participants: ["@bruno"],
      duration_minutes: 30,
      days: 7,
    });
    expect(res.content).toContain("Free for everyone");
    expect(await reachedRow(ctx.runId)).toBe(false);
  });

  test("learning whose model call fails marks nothing it would have shown", async () => {
    f = await setup({
      reply: (req) => {
        if (systemText(req.system).includes("You keep the memory of an AI agent")) throw new Error("down");
        return { chunks: ["ok"] };
      },
    });
    const w = await world();
    await lendWorkspaceKey();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o plano-266",
    });
    await itemOf(w.dot.id, null, "O plano-266.", { title: "Plano", subject: "plano", sourceIds: [said.id] });
    const ctx = await dotRun(w, w.withDot.id, "@dot o aprendido-210 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    expect((await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId, signal: "correction" })).skipped).toBe(
      "model_failed",
    );
    expect(await reachedRow(ctx.runId)).toBe(false);
  });
});

describe("twenty-first round: learning's prompt carries nothing that would reach it (R1)", () => {
  test("a private memory title and a person's own skill never reach the workspace's model", async () => {
    const seen = { prompt: "" };
    f = await setup({ reply: learning(seen) as never });
    const w = await world();
    await lendWorkspaceKey();
    const board = await createChannel(f.db, w.bruno.id, f.org.id, { name: "conselho", visibility: "private" });
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o plano",
    });
    await itemOf(w.dot.id, null, "x", { title: "Título segredo-270", subject: "plano", sourceIds: [said.id] });
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: "skill-segredo-271",
      name: "skill-segredo-271",
      description: "x",
      body: "x",
      source: "agent",
      ownerAgentId: w.dot.id,
      ownerUserId: w.bruno.id,
    });
    const ctx = await dotRun(w, w.withDot.id, "@dot o aprendido-210 vale");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId, signal: "correction" });
    expect(seen.prompt).toContain("aprendido-210");
    expect(seen.prompt).not.toContain("segredo-270");
    expect(seen.prompt).not.toContain("segredo-271");
    expect(await reachedRow(ctx.runId)).toBe(false);
  });
});

describe("twenty-first round: mail and calls by the source they came from (R1)", () => {
  test("mail polled for a watch that moved to another mailbox since is left out", async () => {
    f = await setup();
    const w = await world();
    const first = await mailbox(w.bruno.id, f.agent.id);
    const second = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: second.id })
      .returning();
    const message = {
      id: "m1",
      from: { address: "c@x.com", name: "C" },
      subject: "o segredo-272",
      date: new Date().toISOString(),
      snippet: "",
    };
    const stale = await ingestMail({ db: f.db }, watch?.id ?? "", [message as never], {
      accountId: first.id,
      folder: "INBOX",
    });
    expect(stale.added).toBe(0);
  });

  test("a call that names no source is withheld, whatever the routine is now", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRow(f.agent.id, w.bruno.id);
    // A routine on its own address now (its hook names no connected app).
    await f.db
      .insert(schema.routineHooks)
      .values({ routineId: routine.id, orgId: f.org.id, keyId: "k", tokenHash: crypto.randomUUID() });
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gate = (calls: Record<string, unknown>[]) =>
      routineEventAsRun(
        f.db,
        { orgId: f.org.id, id: run.runId },
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        { type: "webhook.received", calls, summary: "" },
      );
    expect(await gate([{ body: "o segredo-273" }])).toMatchObject({ withheld: true });
    expect(JSON.stringify(await gate([{ body: "o público-274", origin: "raw" }]))).toContain("público-274");
  });
});

describe("twenty-first round: consolidation in an agents' DM reads only the same person's (R1)", () => {
  test("a memory kept for someone else's chain is no candidate", async () => {
    f = await setup();
    const w = await world();
    const ops = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    const { openAgentDm } = await import("../src/dms");
    const dm = await openAgentDm(f.db, f.org.id, ops.id, f.agent.id);
    const forCarla = await runOf(ops.id, w.carla.id, f.general.id, "@ops pergunte ao dev");
    const carlas = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forCarla.runId, hop: 1 },
      body: "Para a Carla",
    });
    const old = await itemOf(f.agent.id, null, "o segredo-275 da Carla", {
      subject: "prazo",
      channelIds: [dm.id],
      sourceIds: [carlas.id],
      createdByKind: "person",
    });
    const forBruno = await runOf(ops.id, w.bruno.id, f.general.id, "@ops pergunte ao dev");
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forBruno.runId, hop: 1 },
      body: "Para o Bruno",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "mention",
        hop: 2,
        status: "running",
      })
      .returning();
    const res = await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: f.agent.id,
        agentId: f.agent.id,
        subject: "prazo",
        content: "Outro prazo, bem diferente.",
        channelIds: [dm.id],
        trust: "high",
      },
      {
        ...memoryJudging(f.context, { db: f.db, agentId: f.agent.id, runId: run?.id }),
        semantic: false,
        mayReplace: () => false,
      },
    );
    expect(res.action).toBe("created");
    expect(JSON.stringify(res)).not.toContain("segredo-275");
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, old.id));
    expect(row?.disputed).toBe(false);
  });
});

describe("twenty-first round: proposals checked under the run's lock (R6)", () => {
  test("a run reached by the time its proposal is written proposes nothing", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id);
    await f.db.update(schema.agentRuns).set({ personalReached: true }).where(eq(schema.agentRuns.id, ctx.runId));
    await expect(
      proposeChange(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        target: "org_context",
        change: "O segredo-276 vale para todos.",
        rationale: "",
        requesterId: w.bruno.id,
        runId: ctx.runId,
      }),
    ).rejects.toBeInstanceOf(HeldOnTheWay);
    expect(JSON.stringify(await f.db.select().from(schema.contextProposals))).not.toContain("segredo-276");
  });
});

describe("twenty-first round: free time is shaped only by slots it would offer (R5)", () => {
  test("an event outside working hours shapes nothing", async () => {
    f = await setup();
    const w = await world();
    const monday = new Date(Date.UTC(2030, 0, 7, 0, 0));
    const [event] = await f.db
      .insert(schema.calendarEvents)
      .values({
        orgId: f.org.id,
        title: "Madrugada",
        startAt: new Date(Date.UTC(2030, 0, 7, 2, 0)),
        endAt: new Date(Date.UTC(2030, 0, 7, 3, 0)),
        createdByType: "person",
        createdById: w.bruno.id,
      })
      .returning();
    await f.db.insert(schema.calendarAttendees).values({
      orgId: f.org.id,
      eventId: event?.id ?? "",
      attendeeType: "person",
      attendeeId: w.bruno.id,
      status: "accepted",
    });
    let shaped: unknown[] = ["none reported"];
    await findFreeTime(f.db, f.org.id, [{ type: "person", id: w.bruno.id }], {
      durationMinutes: 60,
      from: monday,
      days: 1,
      timezone: "UTC",
      shapedBy: (events) => {
        shaped = events;
      },
    });
    expect(shaped).toEqual([]);
  });
});

describe("twenty-second round: the shared judge reads only what the writer reads (R1)", () => {
  test("a workspace agent's run in a public channel never sends a private channel's note to the judge", async () => {
    f = await setup();
    const w = await world();
    await itemOf(f.agent.id, null, "o segredo-280 do mês", { subject: "orcamento", channelIds: [w.finance.id] });
    const judge = createFakeJudge((kind) => (kind === "memory_relation" ? "related" : undefined));
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id);
    await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: f.agent.id,
        agentId: f.agent.id,
        subject: "orcamento",
        content: "O orçamento do mês fechou.",
        channelIds: [f.general.id],
        trust: "high",
      },
      memoryJudging({ ...f.context, judge }, { db: f.db, agentId: f.agent.id, runId: ctx.runId }),
    );
    expect(JSON.stringify(judge.calls)).not.toContain("segredo-280");
  });
});

describe("twenty-second round: mail by the folder it was read in (R1)", () => {
  test("mail read in a folder the watch no longer reads stays out, in the prompt and when requeued", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    // The watch moved from Finance to INBOX, same mailbox.
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: box.id, folder: "INBOX" })
      .returning();
    const entry = (folder: string, subject: string) => ({
      accountId: box.id,
      folder,
      id: subject,
      from: "c@x.com",
      subject,
      date: new Date().toISOString(),
      snippet: "",
    });
    const event = {
      type: "email.received",
      accountId: box.id,
      watchId: watch?.id,
      messages: [entry("Finance", "o segredo-281"), entry("INBOX", "o público-282")],
      extra: 0,
      summary: "",
    };
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        event,
      ),
    );
    expect(gated).toContain("público-282");
    expect(gated).not.toContain("segredo-281");
    const [failed] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "event",
        status: "failed",
        event: { ...event, messages: [entry("Finance", "o segredo-281")] },
      })
      .returning();
    expect(await releaseRoutineEmails({ db: f.db }, failed?.id ?? "")).toBe(false);
  });
});

describe("twenty-second round: what a run learned counts as the same person's (R4)", () => {
  test("an agents' DM memory naming the run that learned it reads for that run's person", async () => {
    f = await setup();
    const w = await world();
    const ops = await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, MODEL);
    const { openAgentDm } = await import("../src/dms");
    const { agentsDmReads } = await import("../src/agents-dm-reads");
    const dm = await openAgentDm(f.db, f.org.id, ops.id, f.agent.id);
    const forBruno = await runOf(ops.id, w.bruno.id, f.general.id, "@ops pergunte ao dev");
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ops.id, runId: forBruno.runId, hop: 1 },
      body: "Para o Bruno",
    });
    const learner = async () => {
      // Each run answers its own message of the same chain (one run per message).
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: ops.id, runId: forBruno.runId, hop: 1 },
        body: "E mais isto, para o Bruno",
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: dm.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
          trigger: "mention",
          hop: 2,
          status: "done",
        })
        .returning();
      if (!run) throw new Error("no run");
      return run;
    };
    const learned = await learner();
    const later = await learner();
    const reads = await agentsDmReads(f.db, f.org.id, dm.id, async () => w.bruno.id, later.id);
    expect(await reads?.item({ kind: "lesson", channelIds: [dm.id], sourceIds: [asked.id, learned.id] })).toBe(true);
    // A source that is neither a message nor a run keeps it out.
    expect(await reads?.item({ kind: "lesson", channelIds: [dm.id], sourceIds: [asked.id, crypto.randomUUID()] })).toBe(
      false,
    );
  });
});

describe("twenty-second round: free time within one workday (L4)", () => {
  test("no slot starts late and ends after midnight", async () => {
    f = await setup();
    const w = await world();
    const slots = await findFreeTime(f.db, f.org.id, [{ type: "person", id: w.bruno.id }], {
      durationMinutes: 180,
      from: new Date(Date.UTC(2030, 0, 7, 21, 0)),
      days: 2,
      timezone: "UTC",
    });
    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots) {
      const start = new Date(slot.start);
      const end = new Date(slot.end);
      expect(start.getUTCDate()).toBe(end.getUTCDate());
      expect(start.getUTCHours()).toBeGreaterThanOrEqual(9);
      expect(end.getUTCHours() * 60 + end.getUTCMinutes()).toBeLessThanOrEqual(18 * 60);
    }
  });
});

describe("twenty-third round: team memory by its sources (R2)", () => {
  test("a personal agent's memory of a private conversation can't become the team's; its copy is never archived", async () => {
    f = await setup();
    const w = await world("admin");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o segredo-290",
    });
    const dots = await itemOf(w.dot.id, null, "O segredo-290 fecha na sexta.", {
      subject: "fechamento",
      sourceIds: [said.id],
    });
    await expect(makeTeamMemory(f.db, w.bruno.id, f.org.id, dots.id)).rejects.toBeInstanceOf(ForbiddenError);
    // A workspace agent's memory of the same subject becomes the team's; the personal copy stays its own.
    const devs = await itemOf(f.agent.id, null, "O fechamento é na sexta.", { subject: "fechamento" });
    await makeTeamMemory(f.db, w.bruno.id, f.org.id, devs.id);
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, dots.id));
    expect([row?.status, row?.supersededBy]).toEqual(["active", null]);
  });

  test("an earlier version shows only to who may read it", async () => {
    f = await setup();
    const w = await world();
    const writer = await heldRun(w, [w.bruno.id]);
    const now = await itemOf(null, null, "Agora.", { subject: "agora" });
    const heldOld = await itemOf(w.dot.id, writer.runId, "o segredo-291", { subject: "antes" });
    const personalOld = await itemOf(w.dot.id, null, "o segredo-292", { subject: "antes2" });
    await f.db
      .update(schema.contextItems)
      .set({ status: "archived", supersededBy: now.id })
      .where(inArray(schema.contextItems.id, [heldOld.id, personalOld.id]));
    const forCarla = JSON.stringify(await previousVersionsFor(f.db, f.org.id, w.carla.id, [now.id]));
    expect(forCarla).not.toContain("segredo-291");
    expect(forCarla).not.toContain("segredo-292");
    expect(JSON.stringify(await previousVersionsFor(f.db, f.org.id, w.bruno.id, [now.id]))).toContain("segredo-292");
  });
});

describe("twenty-third round: a webhook run's calls by each call's own source (R1)", () => {
  test("history shows a call's content only when its source is the viewer's to read", async () => {
    f = await setup();
    const w = await world();
    const hers = await connection(w.carla.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [run] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "event",
        status: "done",
        event: {
          type: "webhook.received",
          summary: "",
          calls: [
            { at: "", headers: { a: "o segredo-293" }, bytes: 1, body: "o segredo-293", connectionId: hers.id },
            { at: "", headers: {}, bytes: 1, body: "o público-294", origin: "raw" },
            { at: "", headers: {}, bytes: 1, body: "o segredo-295" },
          ],
        },
      })
      .returning();
    const calls = await routineRunCalls(f.db, routine, run?.id ?? "", w.bruno.id);
    expect(JSON.stringify(calls)).toContain("público-294");
    expect(JSON.stringify(calls)).not.toContain("segredo-293");
    expect(JSON.stringify(calls)).not.toContain("segredo-295");
    expect(calls.map((c) => c.withheld ?? false)).toEqual([true, false, true]);
  });
});

describe("twenty-third round: a retried batch by each message's own mailbox (R1)", () => {
  test("the messages of the mailbox the watch reads now are handed on, whatever the batch's mailbox said", async () => {
    f = await setup();
    const w = await world();
    const first = await mailbox(w.bruno.id, f.agent.id);
    const second = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: second.id })
      .returning();
    const entry = (accountId: string, subject: string) => ({
      accountId,
      folder: "INBOX",
      id: subject,
      from: "c@x.com",
      subject,
      date: new Date().toISOString(),
      snippet: "",
    });
    const [failed] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "event",
        status: "failed",
        event: {
          type: "email.received",
          accountId: first.id,
          watchId: watch?.id,
          messages: [entry(first.id, "o segredo-296"), entry(second.id, "o público-297")],
          extra: 0,
          summary: "",
        },
      })
      .returning();
    expect(await releaseRoutineEmails({ db: f.db }, failed?.id ?? "")).toBe(true);
    const handed = JSON.stringify(
      (await f.db.select().from(schema.routineRuns)).filter((r) => r.id !== failed?.id).map((r) => r.event),
    );
    expect(handed).toContain("público-297");
    expect(handed).not.toContain("segredo-296");
  });
});

describe("twenty-third round: background consolidation judges only what is read where the item is (R1)", () => {
  test("reflection's write and the daily pass never send a private conversation's note to the judge", async () => {
    f = await setup();
    const w = await world();
    await itemOf(f.agent.id, null, "o segredo-298 do mês", { subject: "orcamento", channelIds: [w.finance.id] });
    const judge = createFakeJudge((kind) => (kind === "memory_relation" ? "related" : undefined));
    await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: f.agent.id,
        agentId: f.agent.id,
        subject: "orcamento",
        content: "O orçamento do mês fechou.",
        channelIds: [f.general.id],
        trust: "high",
        createdByKind: "job",
      },
      memoryJudging({ ...f.context, judge }),
    );
    expect(JSON.stringify(judge.calls)).not.toContain("segredo-298");
    const daily = createFakeJudge((kind) => (kind === "memory_relation" ? "related" : undefined));
    await consolidateByMeaning({ ...f.context, judge: daily }, f.org.id);
    expect(JSON.stringify(daily.calls)).not.toContain("segredo-298");
  });

  test("an agents' DM's same-person rule applies before ranking: a readable candidate isn't crowded out", async () => {
    f = await setup();
    await world();
    // The readable one is the oldest: ranked last, and cut if the rule came after the cut.
    const readable = await itemOf(null, null, "Prazo legível.", { subject: "prazo", channelIds: [] });
    await Bun.sleep(5);
    for (let i = 0; i < 9; i++) await itemOf(null, null, `Prazo ${i}.`, { subject: "prazo", channelIds: [] });
    const found = await findCandidates(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "org",
        scopeId: f.org.id,
        agentId: null,
        subject: "prazo",
        content: "Prazo.",
      },
      1,
      undefined,
      async (c) => c.id === readable.id,
    );
    expect(found.map((c) => c.id)).toEqual([readable.id]);
  });
});

describe("twenty-fourth round: undo brings back only a version its actor reads (R1)", () => {
  test("a team item's undo never restores nor returns a copy from what the actor doesn't read", async () => {
    f = await setup();
    const w = await world();
    const team = await itemOf(null, null, "O prazo é sexta.", { subject: "prazo" });
    // Bruno's personal agent's copy, and a copy kept in #finance: the owner reads neither.
    const dots = await itemOf(w.dot.id, null, "o segredo-300 do prazo", { subject: "prazo" });
    await f.db
      .update(schema.contextItems)
      .set({ status: "archived", supersededBy: team.id })
      .where(eq(schema.contextItems.id, dots.id));
    const refused = await revertMemoryChange(f.db, f.owner.id, f.org.id, team.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ForbiddenError);
    expect(JSON.stringify(refused)).not.toContain("segredo-300");
    const rows = await f.db
      .select()
      .from(schema.contextItems)
      .where(inArray(schema.contextItems.id, [team.id, dots.id]));
    expect(rows.map((r) => [r.id, r.status]).sort()).toEqual(
      [
        [team.id, "active"],
        [dots.id, "archived"],
      ].sort(),
    );
    // A copy the owner reads comes back.
    await f.db.update(schema.contextItems).set({ supersededBy: null }).where(eq(schema.contextItems.id, dots.id));
    const devs = await itemOf(f.agent.id, null, "O prazo era quinta.", { subject: "prazo" });
    await f.db
      .update(schema.contextItems)
      .set({ status: "archived", supersededBy: team.id })
      .where(eq(schema.contextItems.id, devs.id));
    expect((await revertMemoryChange(f.db, f.owner.id, f.org.id, team.id)).id).toBe(devs.id);
  });
});

describe("twenty-fourth round: an earlier version under memory's own read rule (R1)", () => {
  test("someone's preference, and a private agent's memory, never show as a version to anyone else", async () => {
    f = await setup();
    const w = await world();
    const now = await itemOf(f.agent.id, null, "Agora.", { subject: "agora" });
    const brunos = await itemOf(f.agent.id, null, "o segredo-304 do Bruno", {
      kind: "preference",
      scopeType: "person",
      scopeId: w.bruno.id,
      subject: "cafe",
    });
    await f.db
      .update(schema.contextItems)
      .set({ status: "archived", supersededBy: now.id })
      .where(eq(schema.contextItems.id, brunos.id));
    expect(JSON.stringify(await previousVersionsFor(f.db, f.org.id, w.carla.id, [now.id]))).not.toContain(
      "segredo-304",
    );
    expect(JSON.stringify(await previousVersionsFor(f.db, f.org.id, w.bruno.id, [now.id]))).toContain("segredo-304");
  });
});

describe("twenty-fourth round: team promotion checks its sources in its write (R6)", () => {
  test("an item that comes to be made of held words before the write is refused", async () => {
    f = await setup();
    const w = await world("admin");
    const writer = await heldRun(w, [w.bruno.id]);
    const devs = await itemOf(f.agent.id, null, "O fechamento é na sexta.", { subject: "fechamento" });
    // Between the first read and the write, the item is rewritten from a held run's words.
    const racing = new Proxy(f.db, {
      get(target, prop) {
        if (prop === "transaction")
          return async (run: (tx: unknown) => Promise<unknown>) => {
            await f.db
              .update(schema.contextItems)
              .set({ sourceIds: [writer.runId] })
              .where(eq(schema.contextItems.id, devs.id));
            return f.db.transaction(run as never);
          };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(makeTeamMemory(racing, w.bruno.id, f.org.id, devs.id)).rejects.toBeInstanceOf(ForbiddenError);
    const team = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.scopeType, "org"));
    expect(team).toEqual([]);
  });
});

describe("twenty-fourth round: a personal agent's proposal for the team reaches who decides it (R4)", () => {
  test("an unreached run's team memory waits for an admin, who lists and decides it without the agent", async () => {
    f = await setup();
    const w = await world();
    // In #general, which every member reads (twenty-fifth round: a DM's words can't become the team's context).
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem isso para o time");
    const res = await use(contextTools(), ctx, "remember", { content: "O deploy é às sextas-feira-307.", for: "team" });
    expect(res.isError ?? false).toBe(false);
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" });
    const mine = listed.filter((p) => p.target === "org_context");
    expect(mine.map((p) => [p.canDecide, p.proposedByAgentId])).toEqual([[true, null]]);
    const decided = await decideProposal(f.db, f.owner.id, f.org.id, mine[0]?.id ?? "", "accept");
    expect(decided.status).toBe("accepted");
    const [org] = await f.db.select().from(schema.organizations).where(eq(schema.organizations.id, f.org.id));
    expect(org?.context).toContain("sextas-feira-307");
  });
});

describe("twenty-fourth round: a retry joins the queue by each list's own mailbox and folder (R1)", () => {
  test("mail the watch no longer reads never takes the place of a released message", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: box.id, folder: "INBOX" })
      .returning();
    // Fixed, distinct times (twenty-fifth round, L5): two rows written within one millisecond never tie.
    const base = Date.parse("2026-12-01T10:00:00.000Z");
    const entry = (folder: string, subject: string, n = 0) => ({
      accountId: box.id,
      folder,
      id: subject,
      from: "c@x.com",
      subject,
      date: new Date(base + n * 1000).toISOString(),
      snippet: "",
    });
    const event = (status: "queued" | "failed", messages: ReturnType<typeof entry>[], held: boolean, at: number) => ({
      orgId: f.org.id,
      routineId: routine.id,
      at: new Date(at),
      createdAt: new Date(at),
      trigger: "event" as const,
      status,
      event: {
        type: "email.received",
        accountId: box.id,
        watchId: watch?.id,
        messages,
        extra: 0,
        summary: "",
        ...(held ? { held: true } : {}),
      },
    });
    // A run waiting with a full batch read in a folder the watch has moved from.
    const old = Array.from({ length: 20 }, (_, i) => entry("Archive", `antigo-${i}`, i));
    const [waiting] = await f.db
      .insert(schema.routineRuns)
      .values(event("queued", old, true, base))
      .returning();
    const [failed] = await f.db
      .insert(schema.routineRuns)
      .values(event("failed", [entry("INBOX", "o novo-308", 30)], false, base + 60_000))
      .returning();
    expect(await releaseRoutineEmails({ db: f.db }, failed?.id ?? "")).toBe(true);
    const [now] = await f.db
      .select()
      .from(schema.routineRuns)
      .where(eq(schema.routineRuns.id, waiting?.id ?? ""));
    const messages = (now?.event as { messages?: { subject: string }[] } | undefined)?.messages ?? [];
    expect(messages.map((m) => m.subject)).toEqual(["o novo-308"]);
  });
});

describe("twenty-fourth round: a write with no run matches a subject only where the item is read (R1)", () => {
  test("the same subject in a private conversation is neither replaced nor quoted", async () => {
    f = await setup();
    const w = await world();
    const hidden = await itemOf(f.agent.id, null, "o segredo-309 do mês", {
      subject: "orcamento",
      channelIds: [w.finance.id],
    });
    const res = await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: f.agent.id,
        agentId: f.agent.id,
        subject: "orcamento",
        content: "A verba do trimestre acabou.",
        channelIds: [f.general.id],
        trust: "high",
        createdByKind: "job",
      },
      // No judge (none configured, or its call failed): the words alone decide.
      {},
    );
    expect(res.action).toBe("created");
    expect(JSON.stringify(res)).not.toContain("segredo-309");
    const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, hidden.id));
    expect([row?.status, row?.supersededBy]).toEqual(["active", null]);
  });
});

describe("twenty-fourth round: the same-person rule before the scan's cap (L8)", () => {
  test("a readable candidate older than 200 unreadable ones is still found", async () => {
    f = await setup();
    await world();
    const readable = await itemOf(null, null, "Prazo legível.", { subject: "prazo" });
    await f.db
      .update(schema.contextItems)
      .set({ updatedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(schema.contextItems.id, readable.id));
    await f.db.insert(schema.contextItems).values(
      Array.from({ length: 205 }, (_, i) => ({
        orgId: f.org.id,
        kind: "fact" as const,
        scopeType: "org" as const,
        scopeId: f.org.id,
        title: "Prazo",
        subjectKey: "prazo",
        content: `Prazo ${i}.`,
        trust: "high" as const,
      })),
    );
    const found = await findCandidates(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "org",
        scopeId: f.org.id,
        agentId: null,
        subject: "prazo",
        content: "Prazo.",
      },
      1,
      undefined,
      async (c) => c.id === readable.id,
    );
    expect(found.map((c) => c.id)).toEqual([readable.id]);
  });
});

describe("twenty-fifth round: a fact kept everywhere reads only where its sources are read (R1, R2)", () => {
  test("a personal agent's everywhere from a private channel keeps that channel", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "lembre em todo lugar: o segredo-310");
    const res = await use(contextTools(), ctx, "remember", { content: "O segredo-310 fecha sexta.", everywhere: true });
    expect(res.isError ?? false).toBe(false);
    const rows = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.agentId, w.dot.id));
    expect(rows.map((r) => r.channelIds)).toEqual([[w.finance.id]]);
  });

  test("a run whose answer others read never gets a fact said where they don't read, nor is marked by it", async () => {
    f = await setup();
    const w = await world();
    // Someone in #general who doesn't read #finance.
    await member("dana");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o segredo-311",
    });
    // Kept everywhere before the write kept its channel: no place of its own, its source in #finance.
    await itemOf(w.dot.id, null, "O orçamento-311 é secreto.", { subject: "orcamento", sourceIds: [said.id] });
    const read = async (channelId: string) => {
      const ctx = await runOf(w.dot.id, w.bruno.id, channelId, "e o orçamento?");
      await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
      const got = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId,
        text: "orçamento",
        personIds: [w.bruno.id],
        runId: ctx.runId,
        withOwn: true,
      });
      return { text: got.text, reached: await reachedRow(ctx.runId) };
    };
    const general = await read(f.general.id);
    expect(general.text).not.toContain("orçamento-311");
    expect(general.reached).toBe(false);
    expect((await read(w.finance.id)).text).toContain("orçamento-311");
  });
});

describe("twenty-fifth round: a teammate's team memory keeps the scope asked for (R1, R6)", () => {
  test("for this conversation alone it becomes no workspace context", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "guardem isso aqui");
    const res = await use(contextTools(), ctx, "remember", {
      content: "O segredo-312 vale aqui.",
      for: "team",
      everywhere: false,
    });
    expect(res.isError).toBe(true);
    expect(await f.db.select().from(schema.contextProposals)).toEqual([]);
    expect(await everything()).not.toContain("segredo-312");
  });

  test("a personal agent's unreached run proposes the team's context only from where everyone reads", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "guardem para o time");
    const res = await use(contextTools(), ctx, "remember", { content: "O segredo-313 vale para todos.", for: "team" });
    expect(res.isError).toBe(true);
    expect(await f.db.select().from(schema.contextProposals)).toEqual([]);
    expect(await everything()).not.toContain("segredo-313");
  });
});

describe("twenty-fifth round: one rule reads, tells and decides a proposal (R1)", () => {
  test("a change a personal agent proposed for a workspace agent from #general reaches its editors, unnamed", async () => {
    // Twenty-ninth round (R4): written only from what is structurally public (the standing-context gate), so who edits
    // the target opens, is told of and decides it; the proposing personal agent stays its owner's to know of.
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "peça ao dev");
    const { proposals } = await proposeChange(f.context, {
      orgId: f.org.id,
      agentId: w.dot.id,
      target: "agent_instructions",
      agentIds: [f.agent.id],
      change: "Sempre cite o público-314.",
      rationale: "Pedido no público-314.",
      requesterId: w.bruno.id,
      runId: ctx.runId,
    });
    const [p] = proposals;
    if (!p) throw new Error("no proposal");
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { ids: [p.id] });
    expect(listed.map((r) => [r.canDecide, r.proposedByAgentId])).toEqual([[true, null]]);
    await askProposal({ db: f.db }, w.bruno.id, f.org.id, p.id);
    const told = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, f.owner.id));
    expect(told.map((n) => n.kind)).toContain("change_request");
    expect(JSON.stringify(told)).not.toContain(w.dot.id);
    expect((await decideProposal(f.db, f.owner.id, f.org.id, p.id, "accept")).status).toBe("accepted");
  });

  test("parity: the team's proposal sent on reaches its reviewer, without naming the personal agent", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem isso para o time");
    await use(contextTools(), ctx, "remember", { content: "O deploy é às sextas-feira-315.", for: "team" });
    const [p] = await f.db.select().from(schema.contextProposals);
    await askProposal({ db: f.db }, w.bruno.id, f.org.id, p?.id ?? "");
    const told = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, f.owner.id));
    expect(told.length).toBeGreaterThan(0);
    expect(JSON.stringify(told)).not.toContain(w.dot.id);
  });
});

describe("twenty-fifth round: the audit names a personal proposer only to its owner (M4)", () => {
  test("an accepted team proposal's row names no personal agent to the admin", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem isso para o time");
    await use(contextTools(), ctx, "remember", { content: "O deploy é às sextas-feira-316.", for: "team" });
    const [p] = (await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" })).filter(
      (r) => r.target === "org_context",
    );
    await decideProposal(f.db, f.owner.id, f.org.id, p?.id ?? "", "accept");
    const { rows } = await listAudit(f.db, f.owner.id, f.org.id);
    const accepted = rows.filter((r) => r.action === "proposal.accepted");
    expect(accepted).toHaveLength(1);
    expect(JSON.stringify(accepted)).not.toContain(w.dot.id);
    // The stored row keeps it, for its owner's view.
    const [stored] = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "proposal.accepted"));
    expect(stored?.details.proposedByAgentId).toBe(w.dot.id);
  });
});

describe("twenty-seventh round: a personal run's words become the team's only from what is structurally public (R7)", () => {
  test("a reviewer's direct team write from a private channel or a DM is refused; from #general it is kept", async () => {
    f = await setup();
    const w = await world("admin");
    for (const channelId of [w.finance.id, w.withDot.id]) {
      const ctx = await runOf(w.dot.id, w.bruno.id, channelId, "guardem para o time");
      const res = await use(contextTools(), ctx, "remember", { content: "O segredo-320 vale.", for: "team" });
      expect(res.isError).toBe(true);
    }
    expect(await everything()).not.toContain("segredo-320");
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem para o time");
    const res = await use(contextTools(), ctx, "remember", { content: "O deploy-321 é sexta.", for: "team" });
    expect(res.isError ?? false).toBe(false);
    expect(await everything()).toContain("deploy-321");
  });

  test("a team row a personal run brought from a private channel stays out of the team's prompt and retrieval", async () => {
    f = await setup();
    const w = await world();
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "regra para todos");
    const devs = await runOf(f.agent.id, w.bruno.id, w.finance.id, "outra regra");
    const team = (content: string, source: string, kind: "rule" | "fact" = "rule") =>
      insertContextItem(f.db, {
        orgId: f.org.id,
        kind,
        scopeType: "org",
        scopeId: f.org.id,
        agentId: null,
        subject: content,
        title: content,
        content,
        sourceIds: [source],
        channelIds: [],
        trust: "high",
        createdByKind: "person",
        createdById: w.bruno.id,
      });
    await team("Sempre o segredo-322.", dots.triggerMessageId);
    await team("Sempre o dev-323.", devs.triggerMessageId);
    const fact = await team("O orçamento segredo-324.", dots.triggerMessageId, "fact");
    // Pinned: every run of the agent reads it, whatever it is about.
    await f.db.update(schema.contextItems).set({ pinned: true }).where(eq(schema.contextItems.id, fact.id));
    clearCaches();
    const prompt = await teamMemoryForPrompt(f.db, f.org.id);
    expect(prompt).not.toContain("segredo-322");
    expect(prompt).toContain("dev-323");
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "e o orçamento?");
    const got = await retrieveForRun(f.context, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      text: "orçamento segredo",
      personIds: [w.bruno.id],
      runId: ctx.runId,
    });
    expect(got.text).not.toContain("segredo-324");
  });

  test("the team's context from a private channel every member happens to read is refused", async () => {
    f = await setup();
    const w = await world();
    const all = await createChannel(f.db, w.bruno.id, f.org.id, { name: "todos", visibility: "private" });
    for (const id of [f.owner.id, w.carla.id])
      await addChannelMember(f.db, w.bruno.id, f.org.id, all.id, { userId: id });
    const ctx = await runOf(w.dot.id, w.bruno.id, all.id, "guardem para o time");
    const res = await use(contextTools(), ctx, "remember", { content: "O segredo-325 vale.", for: "team" });
    expect(res.isError).toBe(true);
    expect(await f.db.select().from(schema.contextProposals)).toEqual([]);
  });
});

describe("twenty-seventh round: a personal agent's instructions and role by where its words came from (R7)", () => {
  const propose = async (w: Awaited<ReturnType<typeof world>>, channelId: string, agentIds: string[], text: string) => {
    const ctx = await runOf(w.dot.id, w.bruno.id, channelId, "mude as instruções");
    return proposeChange(f.context, {
      orgId: f.org.id,
      agentId: w.dot.id,
      target: "agent_instructions",
      agentIds,
      change: text,
      rationale: "Pedido.",
      requesterId: w.bruno.id,
      runId: ctx.runId,
    });
  };

  test("its own from #general waits for its owner; from its owner's DM, a private channel, or for another agent from them, refused", async () => {
    // Thirty-first round (R7 amended): no owner-only exception; any configuration from a run needs public provenance.
    f = await setup();
    const w = await world();
    const own = await propose(w, f.general.id, [w.dot.id], "Sempre o público-326.");
    expect(own.proposals).toHaveLength(1);
    await expect(propose(w, w.withDot.id, [w.dot.id], "Sempre o segredo-326.")).rejects.toThrow();
    await expect(propose(w, w.finance.id, [w.dot.id], "Sempre o segredo-327.")).rejects.toThrow();
    await expect(propose(w, w.withDot.id, [f.agent.id], "Sempre o segredo-328.")).rejects.toThrow();
    for (const secret of ["segredo-326", "segredo-327", "segredo-328"])
      expect(await everything()).not.toContain(secret);
    const [p] = own.proposals;
    // The review never applies it; its owner does.
    await expect(
      decideProposal(f.db, w.bruno.id, f.org.id, p?.id ?? "", "accept", { review: { agentId: null, why: "ok" } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await decideProposal(f.db, w.bruno.id, f.org.id, p?.id ?? "", "accept")).status).toBe("accepted");
  });
});

describe("twenty-seventh round: the requester's own team proposal card (R4)", () => {
  test("its requester lists it and sends it on; deciding stays who configures", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem para o time");
    await use(contextTools(), ctx, "remember", { content: "O deploy-329 é sexta.", for: "team" });
    const [p] = await listProposals(f.db, w.bruno.id, f.org.id, { status: "pending" });
    expect([p?.target, p?.canDecide]).toEqual(["org_context", false]);
    await askProposal({ db: f.db }, w.bruno.id, f.org.id, p?.id ?? "");
    const told = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, f.owner.id));
    expect(told.map((n) => n.kind)).toContain("change_request");
    await expect(decideProposal(f.db, w.bruno.id, f.org.id, p?.id ?? "", "accept")).rejects.toThrow();
  });
});

describe("twenty-seventh round: a webhook call by who it was for when it came (R1)", () => {
  test("a connection moved to the workspace, revoked, or a call kept without its audience don't widen it", async () => {
    f = await setup();
    const w = await world();
    const hers = await connection(null);
    // Bruno's own, disconnected since.
    const gone = await connection(w.bruno.id);
    await f.db
      .update(schema.connectorConnections)
      .set({ revokedAt: new Date() })
      .where(eq(schema.connectorConnections.id, gone.id));
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [run] = await f.db
      .insert(schema.routineRuns)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "event",
        status: "done",
        event: {
          type: "webhook.received",
          summary: "",
          calls: [
            // Carla's own when it came; the workspace's now.
            { at: "", headers: {}, bytes: 1, body: "o segredo-330", connectionId: hers.id, audience: [w.carla.id] },
            { at: "", headers: {}, bytes: 1, body: "o segredo-331", connectionId: hers.id },
            { at: "", headers: {}, bytes: 1, body: "o segredo-332", connectionId: gone.id, audience: "workspace" },
            { at: "", headers: {}, bytes: 1, body: "o público-333", connectionId: hers.id, audience: "workspace" },
          ],
        },
      })
      .returning();
    const calls = await routineRunCalls(f.db, routine, run?.id ?? "", w.bruno.id);
    expect(calls.map((c) => c.withheld ?? false)).toEqual([true, true, true, false]);
    expect(JSON.stringify(calls)).not.toContain("segredo");
  });
});

/** A team item (no agent) a person said, made of `sources`. */
const teamItem = (
  w: Awaited<ReturnType<typeof world>>,
  content: string,
  sourceIds: string[],
  kind: "rule" | "fact" = "rule",
) =>
  insertContextItem(f.db, {
    orgId: f.org.id,
    kind,
    scopeType: "org",
    scopeId: f.org.id,
    agentId: null,
    subject: content,
    title: content,
    content,
    sourceIds,
    channelIds: [],
    trust: "high",
    createdByKind: "person",
    createdById: w.bruno.id,
  });

describe("twenty-ninth round: a webhook call by its stored audience, at the prompt and read_webhook_call (R1)", () => {
  test("a call one person's connection sent stays theirs after the connection moves to the workspace", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRow(f.agent.id, w.bruno.id);
    // A MillionSend connection, the workspace's now (its trigger's own connector).
    const [app] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "mcp_millionsend",
        label: "MillionSend",
        serverUrl: "https://api.millionsend.com/mcp",
        authType: "none",
        toolPrefix: "millionsend",
      })
      .returning();
    if (!app) throw new Error("no connection");
    await f.db.insert(schema.agentScopes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: app.id,
      scope: `custom:${app.id}:read`,
    });
    await f.db.insert(schema.routineHooks).values({
      routineId: routine.id,
      orgId: f.org.id,
      keyId: "k",
      tokenHash: crypto.randomUUID(),
      source: { connectionId: app.id, event: "millionsend.email.received", filter: {} },
    });
    clearCaches();
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = await routineEventAsRun(
      f.db,
      { orgId: f.org.id, id: run.runId },
      { scope: "workspace" },
      { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
      {
        type: "webhook.received",
        summary: "",
        calls: [
          { connectionId: app.id, audience: [w.carla.id], body: "o segredo-340" },
          { connectionId: app.id, body: "o segredo-341" },
          { connectionId: app.id, audience: "workspace", body: "o público-342" },
        ],
      },
    );
    expect(JSON.stringify(gated)).toContain("público-342");
    expect(JSON.stringify(gated)).not.toContain("segredo-340");
    expect(JSON.stringify(gated)).not.toContain("segredo-341");
  });
});

describe("twenty-ninth round: who asked for a change of the team's context reads their change, not the context (R1)", () => {
  test("its requester sees the line they asked for and its status; who configures sees it whole", async () => {
    f = await setup();
    const w = await world();
    await f.db
      .update(schema.organizations)
      .set({ context: "O segredo-343 do contexto." })
      .where(eq(schema.organizations.id, f.org.id));
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem para o time");
    await use(contextTools(), ctx, "remember", { content: "O deploy-344 é sexta.", for: "team" });
    const [mine] = await listProposals(f.db, w.bruno.id, f.org.id, { status: "pending" });
    expect(mine?.proposedText).toContain("deploy-344");
    expect(JSON.stringify(mine)).not.toContain("segredo-343");
    const [whole] = await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" });
    expect(whole?.proposedText).toContain("segredo-343");
  });
});

describe("twenty-ninth round: update_memory on a team item passes the gate (R7, R10)", () => {
  test("a personal run in a private channel can't rewrite the team's item", async () => {
    f = await setup();
    const w = await world("admin");
    // Said in #general: reading it reaches nothing, so only the gate stands between the run's words and the team.
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o deploy é sexta",
    });
    const team = await teamItem(w, "O deploy é sexta.", [said.id], "fact");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "atualize");
    const res = await use(contextTools(), ctx, "update_memory", {
      item_id: team.id,
      content: "O segredo-345 é sexta.",
    });
    expect(res.isError).toBe(true);
    expect(await everything()).not.toContain("segredo-345");
  });
});

describe("twenty-ninth round: every reader of shared rows uses the one predicate (R10 b)", () => {
  test("a team row a personal run brought from #finance: not listed, indexed nor judged", async () => {
    f = await setup();
    const w = await world();
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "regra");
    const row = await teamItem(w, "Sempre o segredo-346.", [dots.triggerMessageId], "fact");
    expect((await listTeamMemories(f.db, f.owner.id, f.org.id)).items.map((i) => i.id)).not.toContain(row.id);
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: row.id });
    const indexed = await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, row.id));
    expect(indexed).toEqual([]);
    await teamItem(w, "Sempre o segredo-346 também.", [], "fact");
    const judge = createFakeJudge((kind) => (kind === "memory_relation" ? "related" : undefined));
    await consolidateByMeaning({ ...f.context, judge }, f.org.id);
    expect(JSON.stringify(judge.calls)).not.toContain("Sempre o segredo-346.");
  });

  test("an outcome of a personal run, or the run itself, places the row by that run's conversation", async () => {
    f = await setup();
    const w = await world();
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "regra");
    const [outcome] = await f.db
      .insert(schema.outcomes)
      .values({
        orgId: f.org.id,
        kind: "pr_merged",
        polarity: "positive",
        agentId: w.dot.id,
        runId: dots.runId,
        subject: "x",
        source: "tool",
      })
      .returning();
    await teamItem(w, "Sempre o segredo-347.", [outcome?.id ?? ""]);
    await teamItem(w, "Sempre o segredo-348.", [dots.runId]);
    clearCaches();
    const prompt = await teamMemoryForPrompt(f.db, f.org.id);
    expect(prompt).not.toContain("segredo-347");
    expect(prompt).not.toContain("segredo-348");
  });
});

describe("twenty-ninth round: a settings proposal's words pass the gate (R7, R10 a)", () => {
  test("a personal run in a private channel can't name a workspace agent with what was said there", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "renomeie o dev");
    await expect(
      proposeSettings(
        { db: f.db },
        {
          orgId: f.org.id,
          agentId: w.dot.id,
          targets: [{ agentId: f.agent.id, lines: [{ field: "name", to: "Segredo-349" }] }],
          rationale: "Pedido.",
          requesterId: w.bruno.id,
          runId: ctx.runId,
        },
      ),
    ).rejects.toThrow();
    expect(await everything()).not.toContain("Segredo-349");
  });
});

describe("twenty-ninth round: a personal agent's own instructions wait for its owner's tap (R7)", () => {
  test("asked in its owner's DM, the change isn't applied by the conversation's words", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "mude suas instruções: sempre o texto-350");
    await use(contextTools(), ctx, "propose_instruction_change", {
      target: "my_instructions",
      change: "Sempre o texto-350.",
    });
    expect((await dotAgent(w))?.instructions ?? "").not.toContain("texto-350");
  });
});

describe("twenty-ninth round: learning keeps what only some read as the agent's own (R7, R10 a)", () => {
  test("an org-wide lesson learned in #finance by a personal run stays the agent's", async () => {
    const reply = (req: { system: unknown; messages: unknown }) => {
      const system = systemText(req.system as never);
      if (!system.includes("You keep the memory of an AI agent")) return { chunks: ["ok"] };
      return {
        chunks: [
          JSON.stringify({
            items: [
              {
                kind: "fact",
                scope: "workspace",
                about_person: "",
                title: "Orçamento",
                key: "orcamento",
                content: "O segredo-351 do orçamento.",
                refs: ["m1"],
              },
            ],
            skill_fixes: [],
          }),
        ],
      };
    };
    f = await setup({ reply: reply as never });
    const w = await world();
    await lendWorkspaceKey();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "o orçamento é o segredo-351");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, ctx.runId));
    await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId });
    const rows = await f.db.select().from(schema.contextItems);
    const learned = rows.filter((r) => r.content.includes("segredo-351"));
    expect(learned.length).toBeGreaterThan(0);
    expect(learned.every((r) => r.agentId === w.dot.id)).toBe(true);
  });
});

describe("twenty-ninth round: what an unreached run learned in #general promotes (R4)", () => {
  test("its item names the run, which is resolved: it becomes the team's", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "o deploy é sexta");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const item = await itemOf(w.dot.id, ctx.runId, "O deploy-352 é sexta.", {
      subject: "deploy",
      sourceIds: [ctx.triggerMessageId, ctx.runId],
    });
    expect(await everyoneReadsItem(f.db, item)).toBe(true);
    const team = await makeTeamMemory(f.db, w.bruno.id, f.org.id, item.id);
    expect(team.content).toContain("deploy-352");
  });
});

describe("twenty-ninth round: remember names the run whenever it keeps an audience (core L1)", () => {
  test("an unreached personal run's item names it, so it is placed and read again", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "lembre: o almoço é meio-dia");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    await use(contextTools(), ctx, "remember", { content: "O almoço-353 é meio-dia." });
    const [row] = (await f.db.select().from(schema.contextItems)).filter((r) => r.content.includes("almoço-353"));
    expect(row?.sourceIds).toContain(ctx.runId);
  });
});

/** A MillionSend connection of `owner` (null: the workspace's), granted to the workspace agent, as a routine's hook. */
async function millionSendHook(routineId: string, owner: string | null) {
  const [app] = await f.db
    .insert(schema.connectorConnections)
    .values({
      orgId: f.org.id,
      connector: "mcp_millionsend",
      label: "MillionSend",
      serverUrl: "https://api.millionsend.com/mcp",
      authType: "none",
      toolPrefix: `ms${crypto.randomUUID().slice(0, 6)}`,
      ownerUserId: owner,
    })
    .returning();
  if (!app) throw new Error("no connection");
  await f.db
    .insert(schema.agentScopes)
    .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: app.id, scope: `custom:${app.id}:read` });
  await f.db.insert(schema.routineHooks).values({
    routineId,
    orgId: f.org.id,
    keyId: "k",
    tokenHash: crypto.randomUUID(),
    source: { connectionId: app.id, event: "millionsend.email.received", filter: {} },
  });
  clearCaches();
  return app;
}

describe("thirty-first round: any configuration from a run needs public provenance (R7 amended)", () => {
  test("a personal agent's own name from its owner's DM is refused; from #general it is proposed", async () => {
    f = await setup();
    const w = await world();
    const name = async (channelId: string, to: string) => {
      const ctx = await runOf(w.dot.id, w.bruno.id, channelId, "mude seu nome");
      return proposeSettings(
        { db: f.db },
        {
          orgId: f.org.id,
          agentId: w.dot.id,
          targets: [{ agentId: w.dot.id, lines: [{ field: "name", to }] }],
          rationale: "Pedido.",
          requesterId: w.bruno.id,
          runId: ctx.runId,
        },
      );
    };
    await expect(name(w.withDot.id, "Segredo-360")).rejects.toThrow();
    expect(await everything()).not.toContain("Segredo-360");
    expect((await name(f.general.id, "Dotty")).proposals).toHaveLength(1);
  });
});

describe("thirty-first round: the read predicate at every read of shared rows (R12)", () => {
  test("a team row whose lineage is now private: not found by search, expand, export, and its document is purged", async () => {
    f = await setup();
    const w = await world();
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o orçamento",
    });
    const row = await teamItem(w, "O orçamento segredo-361.", [said.id], "fact");
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: row.id });
    // Its lineage now names a personal run in #finance (rows written before the gate): no read gives it.
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "x");
    await f.db
      .update(schema.contextItems)
      .set({ sourceIds: [dots.triggerMessageId] })
      .where(eq(schema.contextItems.id, row.id));
    const hits = await searchVisible(f.context, {
      orgId: f.org.id,
      text: "orçamento segredo-361",
      visibleChannelIds: [f.general.id],
      kinds: ["context_item"],
      limit: 10,
    });
    expect(hits.map((h) => h.sourceId)).not.toContain(row.id);
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "abra");
    expect((await use(contextTools(), ctx, "expand", { item_id: row.id })).content).not.toContain("segredo-361");
    expect(JSON.stringify(await exportBundle(f.db, f.owner.id, f.org.id))).not.toContain("segredo-361");
    await purgeHeldMemoryIndex(f.context, f.org.id);
    const indexed = await f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, row.id));
    expect(indexed).toEqual([]);
  });
});

describe("thirty-first round: one resolver places every source or fails closed (R12, M5)", () => {
  test("a malformed run, an outcome whose run is gone, an outcome in a confidential thread", async () => {
    f = await setup();
    const w = await world();
    expect(await standingAllowed(f.db, f.org.id, { runId: "not-a-run" }, { shared: true })).toBe(false);
    const [orphan] = await f.db
      .insert(schema.outcomes)
      .values({
        orgId: f.org.id,
        kind: "pr_merged",
        polarity: "positive",
        runId: crypto.randomUUID(),
        channelId: f.general.id,
        subject: "x",
        source: "tool",
      })
      .returning();
    expect((await provenanceOf(f.db, f.org.id, { sourceIds: [orphan?.id ?? ""] })).unplaced).toBe(true);
    const dots = await runOf(w.dot.id, w.bruno.id, f.general.id, "x");
    // The outcome's own thread is confidential; its run's isn't.
    const sealed = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "selado",
    });
    await f.db.insert(schema.confidentialThreads).values({
      orgId: f.org.id,
      rootMessageId: sealed.id,
      channelId: f.general.id,
    });
    const [secret] = await f.db
      .insert(schema.outcomes)
      .values({
        orgId: f.org.id,
        kind: "pr_merged",
        polarity: "positive",
        runId: dots.runId,
        channelId: f.general.id,
        threadRootId: sealed.id,
        subject: "x",
        source: "tool",
      })
      .returning();
    await teamItem(w, "Sempre o segredo-362.", [secret?.id ?? ""]);
    clearCaches();
    expect(await teamMemoryForPrompt(f.db, f.org.id)).not.toContain("segredo-362");
  });
});

describe("thirty-first round: a proposal with provenance is checked again whoever proposed it (M3)", () => {
  test("a promotion with no proposing agent whose item is now private is withheld and can't be applied", async () => {
    f = await setup();
    const w = await world();
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "x");
    const item = await teamItem(w, "O segredo-363 do mês.", [dots.triggerMessageId], "fact");
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "org_context",
        agentId: null,
        proposedByAgentId: null,
        baseHash: "x",
        proposedText: "O segredo-363 do mês.",
        diff: "+O segredo-363 do mês.",
        rationale: "Seen.",
        itemIds: [item.id],
      })
      .returning();
    expect((await listProposals(f.db, f.owner.id, f.org.id)).map((r) => r.id)).not.toContain(p?.id);
    await expect(decideProposal(f.db, f.owner.id, f.org.id, p?.id ?? "", "accept")).rejects.toThrow();
  });
});

describe("thirty-first round: a requester reads the edit they asked for, never the context around it (M4)", () => {
  test("a partial swap shows only what changed; a failed swap names no current text", async () => {
    f = await setup();
    const w = await world();
    await f.db
      .update(schema.organizations)
      .set({ context: "A linha segredo-364 termina em fim." })
      .where(eq(schema.organizations.id, f.org.id));
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "troque fim por começo");
    const made = await proposeChange(f.context, {
      orgId: f.org.id,
      agentId: f.agent.id,
      target: "org_context",
      change: "começo",
      replaces: "fim",
      rationale: "Pedido.",
      requesterId: w.bruno.id,
      runId: ctx.runId,
    });
    expect(made.proposals).toHaveLength(1);
    const [mine] = await listProposals(f.db, w.bruno.id, f.org.id, { status: "pending" });
    expect(mine?.proposedText).toContain("começo");
    expect(JSON.stringify(mine)).not.toContain("segredo-364");
    const missed = await proposeChange(f.context, {
      orgId: f.org.id,
      agentId: f.agent.id,
      target: "org_context",
      change: "x",
      replaces: "inexistente",
      rationale: "Pedido.",
      requesterId: w.bruno.id,
      runId: ctx.runId,
    });
    expect(JSON.stringify(missed.skipped)).not.toContain("segredo-364");
  });
});

describe("thirty-first round: a write is bound to the run that made it (M6)", () => {
  test("a reviewer's team rule through a workspace agent stands, though their message also started a personal run", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "guardem para o time: o fechamento-365 é sexta");
    // The same message started Dot too.
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: w.dot.id,
      channelId: w.finance.id,
      threadRootId: ctx.triggerMessageId,
      triggerMessageId: ctx.triggerMessageId,
      trigger: "mention",
      hop: 1,
      status: "running",
    });
    const res = await use(contextTools(), ctx, "remember", {
      kind: "rule",
      content: "O fechamento-365 é sexta.",
      for: "team",
    });
    expect(res.isError ?? false).toBe(false);
    clearCaches();
    expect(await teamMemoryForPrompt(f.db, f.org.id)).toContain("fechamento-365");
  });

  test("a personal agent's settings proposal for a workspace agent from #general reaches its editors", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "renomeie o dev");
    const { proposals } = await proposeSettings(
      { db: f.db },
      {
        orgId: f.org.id,
        agentId: w.dot.id,
        targets: [{ agentId: f.agent.id, lines: [{ field: "name", to: "Devo" }] }],
        rationale: "Pedido.",
        requesterId: w.bruno.id,
        runId: ctx.runId,
      },
    );
    // Sent on by who asked (a settings row waits for that), it reaches who edits the agent, its proposer unnamed.
    for (const p of proposals) await askProposal({ db: f.db }, w.bruno.id, f.org.id, p.id);
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { ids: proposals.map((p) => p.id) });
    expect(listed.map((r) => r.proposedByAgentId)).toEqual([null]);
  });
});

describe("thirty-first round: a restricted webhook call never reaches a workspace agent's run (M7)", () => {
  test("stored as one person's, or narrowed to one person since: withheld whoever the run's readers are", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRow(f.agent.id, w.carla.id);
    const team = await millionSendHook(routine.id, null);
    // A channel only Carla reads: the workspace run's readers are exactly her.
    const hers = await createChannel(f.db, w.carla.id, f.org.id, { name: "carla-only", visibility: "private" });
    const run = await runOf(f.agent.id, w.carla.id, hers.id);
    const gate = (calls: Record<string, unknown>[]) =>
      routineEventAsRun(
        f.db,
        { orgId: f.org.id, id: run.runId },
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.carla.id },
        { type: "webhook.received", summary: "", calls },
      );
    expect(
      JSON.stringify(await gate([{ connectionId: team.id, audience: [w.carla.id], body: "o segredo-366" }])),
    ).not.toContain("segredo-366");
    // The connection is Carla's own now; the call came as the workspace's.
    await f.db
      .update(schema.connectorConnections)
      .set({ ownerUserId: w.carla.id })
      .where(eq(schema.connectorConnections.id, team.id));
    expect(
      JSON.stringify(await gate([{ connectionId: team.id, audience: "workspace", body: "o segredo-367" }])),
    ).not.toContain("segredo-367");
  });
});

describe("thirty-first round: a narrowed mail watch keeps out what only its old filter matched (low)", () => {
  test("queued mail is shown only while the watch's filter still matches it", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        accountId: box.id,
        folder: "INBOX",
        filter: { subject: "pedido" },
      })
      .returning();
    const entry = (subject: string) => ({
      accountId: box.id,
      folder: "INBOX",
      id: subject,
      from: "c@x.com",
      subject,
      date: new Date().toISOString(),
      snippet: "",
    });
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        {
          type: "email.received",
          accountId: box.id,
          watchId: watch?.id,
          messages: [entry("o segredo-368"), entry("pedido 369")],
          extra: 0,
          summary: "",
        },
      ),
    );
    expect(gated).toContain("pedido 369");
    expect(gated).not.toContain("segredo-368");
  });
});

describe("thirty-third round: a proposal's reason is gated on its own (H1)", () => {
  test("a personal run's reason from its owner's DM is never stored nor sent; the change itself still proposed", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "arquive o dev");
    const { proposals } = await proposeSettings(
      { db: f.db },
      {
        orgId: f.org.id,
        agentId: w.dot.id,
        targets: [{ agentId: f.agent.id, lines: [{ field: "archive", to: true }] }],
        rationale: "Por causa do segredo-370.",
        requesterId: w.bruno.id,
        runId: ctx.runId,
      },
    );
    expect(proposals.map((p) => p.rationale)).toEqual([ASKED_IN_CONVERSATION]);
    expect(await everything()).not.toContain("segredo-370");
  });

  test("propose_remove_agents names its run: a reason said in #general is kept", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "arquive o dev");
    const out = await use(
      [createSetupToolSource({ pubsub: f.pubsub, context: f.context })],
      ctx,
      "propose_remove_agents",
      {
        agents: ["dev"],
        reason: "Ninguém usa o público-371.",
      },
    );
    expect(out.isError ?? false).toBe(false);
    const rows = await f.db.select().from(schema.contextProposals);
    expect(rows.map((r) => r.rationale)).toEqual(["Ninguém usa o público-371."]);
  });
});

describe("thirty-third round: the review and the history read a proposal only while it stands (H2)", () => {
  /** A workspace proposal of a lesson whose item a personal run brought from #finance. */
  const privateLesson = async (w: Awaited<ReturnType<typeof world>>, status: "pending" | "rejected") => {
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "x");
    const item = await itemOf(f.agent.id, null, "O segredo-372 vale.", { sourceIds: [dots.triggerMessageId] });
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "agent_instructions",
        agentId: f.agent.id,
        proposedByAgentId: f.agent.id,
        baseHash: "x",
        proposedText: "- O segredo-372 vale.",
        diff: "+- O segredo-372 vale.",
        rationale: "Visto no segredo-372.",
        itemIds: [item.id],
        status,
      })
      .returning();
    if (!p) throw new Error("no proposal");
    return p;
  };

  test("the shared model never reads a pending lesson that no longer stands", async () => {
    const seen: string[] = [];
    f = await setup({
      reply: ((req: { messages: unknown }) => {
        seen.push(JSON.stringify(req.messages));
        return { chunks: ["{}"] };
      }) as never,
    });
    const w = await world();
    const p = await privateLesson(w, "pending");
    await settleProposals({ context: f.context }, { orgId: f.org.id, ids: [p.id], origin: "memory" }).catch(() => {});
    expect(seen.join("")).not.toContain("segredo-372");
  });

  test("a refused one that no longer stands shows its outcome, never its lesson, reason or text", async () => {
    f = await setup();
    const w = await world();
    const p = await privateLesson(w, "rejected");
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { ids: [p.id] });
    expect(listed.map((r) => r.status)).toEqual(["rejected"]);
    expect(JSON.stringify(listed)).not.toContain("segredo-372");
    expect(listed[0]?.itemIds).toEqual([]);
  });
});

describe("thirty-third round: a change by id reads the target by the predicate first (M3)", () => {
  test("a team row whose lineage is private can't be edited, pinned, updated or forgotten", async () => {
    f = await setup();
    const w = await world("admin");
    const dots = await runOf(w.dot.id, w.bruno.id, w.finance.id, "x");
    const row = await teamItem(w, "O segredo-373 vale.", [dots.triggerMessageId], "fact");
    await expect(editContextItem(f.db, f.owner.id, f.org.id, row.id, { pinned: true })).rejects.toThrow();
    const ctx = await runOf(f.agent.id, w.bruno.id, f.general.id, "esqueça");
    expect((await use(contextTools(), ctx, "forget", { item_id: row.id })).isError).toBe(true);
    expect(
      (await use(contextTools(), ctx, "update_memory", { item_id: row.id, content: "Outro texto." })).isError,
    ).toBe(true);
    const [still] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, row.id));
    expect([still?.status, still?.pinned]).toEqual(["active", false]);
    expect(await f.db.select().from(schema.agentActions)).toEqual([]);
  });
});

describe("thirty-third round: a shared update names its run apart from its sources (M4)", () => {
  test("an unreached personal run's edit of a public team rule in #general stays the team's", async () => {
    f = await setup();
    const w = await world("admin");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: w.bruno.id },
      body: "o deploy é sexta",
    });
    const rule = await teamItem(w, "O deploy é sexta.", [said.id]);
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "na verdade o deploy-374 é quinta");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const res = await use(contextTools(), ctx, "update_memory", {
      item_id: rule.id,
      content: "O deploy-374 é quinta.",
    });
    expect(res.isError ?? false).toBe(false);
    const [next] = (await f.db.select().from(schema.contextItems)).filter((r) => r.content.includes("deploy-374"));
    expect(next?.sourceIds).not.toContain(ctx.runId);
    expect(JSON.stringify(next?.evidence)).toContain(ctx.runId);
    clearCaches();
    expect(await teamMemoryForPrompt(f.db, f.org.id)).toContain("deploy-374");
  });
});

describe("thirty-third round: an unreached personal run's agent card can be opened and applied (M5)", () => {
  test("its held card is read for the viewer and applied after its words are checked under the lock", async () => {
    f = await setup();
    const w = await world("admin");
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "cria um agente de design");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const out = await use(
      [createSetupToolSource({ pubsub: f.pubsub, ai: { gateway: f.gateway } })],
      ctx,
      "propose_agent",
      {
        name: "Ada",
        handle: "ada",
        role: "Designer",
        instructions: "Desenha as telas.",
        channels: ["#general"],
        why: "Pediram alguém para o design.",
      },
    );
    expect(out.isError ?? false).toBe(false);
    const messageId =
      (out as { data?: { agentProposal?: { messageId?: string } } }).data?.agentProposal?.messageId ?? "";
    const view = await getAgentProposal({ db: f.db }, w.bruno.id, f.org.id, messageId);
    expect(JSON.stringify(view)).toContain("Desenha as telas");
    const made = await createProposedAgent({ db: f.db, pubsub: f.pubsub } as never, w.bruno.id, f.org.id, messageId);
    expect(made.agent.instructions).toContain("Desenha as telas");
  });
});

describe("thirty-third round: the agent that decided is named only to its owner (M6)", () => {
  test("another person's personal agent that left a proposal out reads as none", async () => {
    f = await setup();
    const w = await world();
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "agent_role",
        agentId: f.agent.id,
        proposedByAgentId: f.agent.id,
        baseHash: "x",
        proposedText: "Designer",
        diff: "",
        rationale: ASKED_IN_CONVERSATION,
        status: "rejected",
        decidedByAgentId: w.dot.id,
        review: "Não.",
      })
      .returning();
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { ids: [p?.id ?? ""] });
    expect(listed.map((r) => r.decidedByAgentId)).toEqual([null]);
  });
});

describe("thirty-third round: mail filters read what came, not the display line (low)", () => {
  test("a subject word past the shown cut still matches the watch", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({
        orgId: f.org.id,
        routineId: routine.id,
        accountId: box.id,
        folder: "INBOX",
        filter: { subject: "pedido" },
      })
      .returning();
    const long = `${"x".repeat(160)} pedido 375`;
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        {
          type: "email.received",
          accountId: box.id,
          watchId: watch?.id,
          messages: [
            {
              accountId: box.id,
              folder: "INBOX",
              id: "m375",
              from: "c@x.com",
              subject: long.slice(0, 150),
              date: new Date().toISOString(),
              snippet: "",
              match: { address: "c@x.com", subject: long, snippet: "" },
            },
          ],
          extra: 0,
          summary: "",
        },
      ),
    );
    expect(gated).toContain("m375");
  });
});

describe("thirty-third round: a search document with no readable row never ranks (files L2)", () => {
  test("an item deleted since keeps out of the results", async () => {
    f = await setup();
    const w = await world();
    const row = await teamItem(w, "O orçamento-376 do mês.", [], "fact");
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: row.id });
    await f.db.delete(schema.contextItems).where(eq(schema.contextItems.id, row.id));
    const hits = await searchVisible(f.context, {
      orgId: f.org.id,
      text: "orçamento-376",
      visibleChannelIds: [f.general.id],
      kinds: ["context_item"],
      limit: 10,
    });
    expect(hits.map((h) => h.sourceId)).not.toContain(row.id);
  });
});

/** Bruno's agent may read only these folders of `box`. */
const onlyFolders = (agentId: string, accountId: string, folders: string[]) =>
  f.db.insert(schema.mailAgentPolicies).values({ orgId: f.org.id, agentId, accountId, folders });

describe("thirty-fifth round: one mailbox policy check for watches, ingestion and queued mail (H1, pre-existing)", () => {
  test("a folder the policy leaves out is never watched, taken in nor delivered from the queue", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    await onlyFolders(f.agent.id, box.id, ["INBOX"]);
    clearCaches();
    await expect(
      syncMailWatch(
        { db: f.db },
        { id: routine.id, orgId: f.org.id, active: true },
        { accountId: box.id, folder: "Finance", filter: {} },
      ),
    ).rejects.toThrow();
    // A watch made before the policy narrowed: what it takes in, and what it queued, stay out.
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: box.id, folder: "Finance" })
      .returning();
    const got = await ingestMail({ db: f.db } as never, watch?.id ?? "", [
      {
        id: "m380",
        from: { address: "c@x.com", name: "C" },
        subject: "o segredo-380",
        snippet: "",
        date: new Date().toISOString(),
      },
    ] as never);
    expect(got.added).toBe(0);
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        {
          type: "email.received",
          accountId: box.id,
          watchId: watch?.id,
          messages: [
            {
              accountId: box.id,
              folder: "Finance",
              id: "m381",
              from: "c@x.com",
              subject: "o segredo-381",
              date: new Date().toISOString(),
              snippet: "",
            },
          ],
          extra: 0,
          summary: "",
        },
      ),
    );
    expect(gated).not.toContain("segredo-381");
  });
});

describe("thirty-fifth round: a Telegram event by who it was for and the agent's grant (H2, pre-existing)", () => {
  /** A Telegram event of `connectionId`, stored as it came with `audience`. */
  const telegram = (connectionId: string, text: string, audience?: unknown) => ({
    type: "telegram.message",
    summary: `Alguém escreveu: ${text}`,
    text,
    source: { kind: "connection", id: connectionId, ...(audience === undefined ? {} : { audience }) },
  });

  test("a person's own bot never feeds a workspace agent's run; the workspace's bot does, with the grant", async () => {
    f = await setup();
    const w = await world();
    const routine = { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id };
    const brunos = await connection(w.bruno.id);
    const team = await connection(null);
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gate = async (e: Record<string, unknown>) =>
      JSON.stringify(await routineEventAsRun(f.db, await runRow(run.runId), { scope: "workspace" }, routine, e));
    // No grant: nothing.
    expect(await gate(telegram(team.id, "o público-382", "workspace"))).not.toContain("público-382");
    for (const c of [brunos, team])
      await f.db
        .insert(schema.agentScopes)
        .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: c.id, scope: "telegram:messages.read" });
    clearCaches();
    expect(await gate(telegram(brunos.id, "o segredo-383", [w.bruno.id]))).not.toContain("segredo-383");
    expect(await gate(telegram(team.id, "o segredo-384"))).not.toContain("segredo-384");
    const shown = await gate(telegram(team.id, "o público-385", "workspace"));
    expect(shown).toContain("público-385");
    expect(shown).not.toContain('"audience"');
  });
});

describe("thirty-fifth round: a model name the server doesn't know is words (H3, introduced)", () => {
  test("a personal agent's settings proposal naming a custom model from its owner's DM is withheld", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "use o modelo");
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "agent_settings",
        agentId: f.agent.id,
        proposedByAgentId: w.dot.id,
        sourceRunId: ctx.runId,
        requestedByUserId: w.bruno.id,
        askedAt: new Date(),
        baseHash: "x",
        proposedText: "",
        diff: "",
        settings: [{ field: "model", from: null, to: "segredo-386-model" }],
        rationale: ASKED_IN_CONVERSATION,
      })
      .returning();
    expect((await listProposals(f.db, f.owner.id, f.org.id)).map((r) => r.id)).not.toContain(p?.id);
  });
});

describe("thirty-fifth round: the restricted history view is an allowlist (M4, introduced)", () => {
  test("a refused settings proposal that no longer stands shows no settings, diff nor text", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "renomeie");
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "agent_settings",
        agentId: f.agent.id,
        proposedByAgentId: w.dot.id,
        sourceRunId: ctx.runId,
        requestedByUserId: w.bruno.id,
        baseHash: "x",
        proposedText: "o segredo-387",
        diff: "-a\n+o segredo-387",
        settings: [{ field: "name", from: "Dev", to: "Segredo-387" }],
        rationale: ASKED_IN_CONVERSATION,
        status: "rejected",
      })
      .returning();
    const listed = await listProposals(f.db, w.bruno.id, f.org.id, { ids: [p?.id ?? ""] });
    expect(listed.map((r) => r.status)).toEqual(["rejected"]);
    expect(JSON.stringify(listed).toLowerCase()).not.toContain("segredo-387");
  });
});

describe("thirty-fifth round: an unreached personal run updates a team skill as any agent (M5, introduced)", () => {
  test("from #general, by the same permissions and the standing gate", async () => {
    f = await setup();
    const w = await world();
    const [skill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "deploy",
        name: "deploy",
        description: "Como fazer o deploy.",
        body: "# v1",
        source: "manual",
        origin: "person",
      })
      .returning();
    if (!skill) throw new Error("no skill");
    expect(skill.ownerUserId).toBeNull();
    await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: w.dot.id, skillId: skill.id });
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot melhore o deploy");
    const run = { id: ctx.runId, orgId: f.org.id };
    await addRunStep(f.db, run, "tool_call", { toolUseId: "tu_load", name: "load_skill", input: { name: "deploy" } });
    await addRunStep(f.db, run, "tool_result", { toolUseId: "tu_load", name: "load_skill", content: "ok" });
    const out = await use([createSkillToolSource({ db: f.db, blobs: f.artifactDeps.blobs })], ctx, "update_skill", {
      name: "deploy",
      body: "# v1\nAqueça o cache.",
    });
    expect(out.content).not.toContain("another person");
    expect(out.isError ?? false).toBe(false);
  });
});

describe("thirty-fifth round: the routine's event block holds the messages, not the gate's bookkeeping (M6, introduced)", () => {
  test("a queued message's match is not in what the run is shown", async () => {
    f = await setup();
    const w = await world();
    const box = await mailbox(w.bruno.id, f.agent.id);
    const routine = await routineRow(f.agent.id, w.bruno.id);
    const [watch] = await f.db
      .insert(schema.mailWatches)
      .values({ orgId: f.org.id, routineId: routine.id, accountId: box.id, folder: "INBOX" })
      .returning();
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const gated = JSON.stringify(
      await routineEventAsRun(
        f.db,
        await runRow(run.runId),
        { scope: "workspace" },
        { id: routine.id, agentId: f.agent.id, creatorUserId: w.bruno.id },
        {
          type: "email.received",
          accountId: box.id,
          watchId: watch?.id,
          messages: [
            {
              accountId: box.id,
              folder: "INBOX",
              id: "m388",
              from: "c@x.com",
              subject: "pedido",
              date: new Date().toISOString(),
              snippet: "",
              match: { address: "c@x.com", subject: "pedido", snippet: "x".repeat(2000) },
            },
          ],
          extra: 0,
          summary: "",
        },
      ),
    );
    expect(gated).toContain("m388");
    expect(gated).not.toContain('"match"');
  });
});

/** A pending settings proposal of Dot's from its owner's DM, sent on, with these lines and reason. */
const dotsSettings = async (
  w: Awaited<ReturnType<typeof world>>,
  settings: unknown[],
  rationale = ASKED_IN_CONVERSATION,
) => {
  const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "mude");
  const [p] = await f.db
    .insert(schema.contextProposals)
    .values({
      orgId: f.org.id,
      target: "agent_settings",
      agentId: f.agent.id,
      proposedByAgentId: w.dot.id,
      sourceRunId: ctx.runId,
      requestedByUserId: w.bruno.id,
      askedAt: new Date(),
      baseHash: "x",
      proposedText: "",
      diff: "",
      settings: settings as never,
      rationale,
    })
    .returning();
  if (!p) throw new Error("no proposal");
  return p;
};
const listedIds = async () => (await listProposals(f.db, f.owner.id, f.org.id)).map((r) => r.id);

describe("thirty-seventh round: only an exact catalog id is a known model (H4, introduced)", () => {
  test("a dated build of a known model is words; the catalog id itself is not", async () => {
    f = await setup();
    const w = await world();
    expect(isKnownModelName("claude-opus-5-5-20261210")).toBe(false);
    expect(isKnownModelName("claude-opus-5-5")).toBe(true);
    const dated = await dotsSettings(w, [{ field: "model", from: null, to: "claude-opus-5-5-20261210" }]);
    const plain = await dotsSettings(w, [{ field: "model", from: null, to: "claude-opus-5-5" }]);
    const ids = await listedIds();
    expect(ids).not.toContain(dated.id);
    expect(ids).toContain(plain.id);
  });
});

describe("thirty-seventh round: a free-text reason is rechecked with the proposal (M8, introduced)", () => {
  test("a budget proposal whose reason came from the owner's DM is withheld; the server's own reason stands", async () => {
    f = await setup();
    const w = await world();
    const said = await dotsSettings(w, [{ field: "budget", from: null, to: 1000 }], "Por causa do segredo-390.");
    const plain = await dotsSettings(w, [{ field: "budget", from: null, to: 2000 }]);
    const ids = await listedIds();
    expect(ids).not.toContain(said.id);
    expect(ids).toContain(plain.id);
  });
});

describe("thirty-seventh round: a native event by the agent's effective access (M6, introduced)", () => {
  test("the connection's default grant delivers a team bot's message; a denial of its reading tool doesn't", async () => {
    f = await setup();
    const w = await world();
    const bot = await connection(null);
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: bot.id, scope: "connector:*" });
    clearCaches();
    const run = await runOf(f.agent.id, w.bruno.id, f.general.id);
    const event = {
      type: "telegram.message",
      summary: "Alguém escreveu: o público-391",
      text: "o público-391",
      source: { kind: "connection", id: bot.id, audience: "workspace" },
    };
    const gate = async () =>
      JSON.stringify(
        await routineEventAsRun(
          f.db,
          await runRow(run.runId),
          { scope: "workspace" },
          { id: null, agentId: f.agent.id, creatorUserId: w.bruno.id },
          event,
        ),
      );
    expect(await gate()).toContain("público-391");
    await f.db.insert(schema.agentScopes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: bot.id,
      scope: `deny:${exposedToolName((bot.toolPrefix ?? "telegram").replace(/-/g, "_"), "read_messages")}`,
    });
    clearCaches();
    expect(await gate()).not.toContain("público-391");
  });
});

describe("thirty-seventh round: no email routine without its watch (M7, introduced)", () => {
  test("a folder the policy leaves out is refused before the routine is written", async () => {
    f = await setup();
    const w = await world("admin");
    const box = await mailbox(w.bruno.id, f.agent.id);
    // Connected, so only the folder can refuse it.
    await f.db.update(schema.mailAccounts).set({ status: "active" }).where(eq(schema.mailAccounts.id, box.id));
    await onlyFolders(f.agent.id, box.id, ["INBOX"]);
    clearCaches();
    await expect(
      createRoutine(routineDeps(f), w.bruno.id, f.org.id, {
        name: "Pedidos",
        agentId: f.agent.id,
        prompt: "Responda.",
        target: { type: "channel", channelId: f.general.id },
        trigger: { type: "email", accountId: box.id, folder: "Finance" },
      }),
    ).rejects.toThrow();
    expect(await f.db.select().from(schema.routines)).toEqual([]);
  });

  test("an edit to a folder the policy leaves out is refused before it is written", async () => {
    f = await setup();
    const w = await world("admin");
    const box = await mailbox(w.bruno.id, f.agent.id);
    await f.db.update(schema.mailAccounts).set({ status: "active" }).where(eq(schema.mailAccounts.id, box.id));
    await onlyFolders(f.agent.id, box.id, ["INBOX"]);
    clearCaches();
    const routine = await createRoutine(routineDeps(f), w.bruno.id, f.org.id, {
      name: "Pedidos",
      agentId: f.agent.id,
      prompt: "Responda.",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "email", accountId: box.id, folder: "INBOX" },
    });
    const { updateRoutine } = await import("../src/routines");
    const [before] = await f.db.select().from(schema.routines).where(eq(schema.routines.id, routine.id));
    await expect(
      updateRoutine(routineDeps(f), w.bruno.id, f.org.id, routine.id, {
        trigger: { type: "email", accountId: box.id, folder: "Finance" },
      }),
    ).rejects.toThrow();
    const watches = await f.db.select().from(schema.mailWatches).where(eq(schema.mailWatches.routineId, routine.id));
    expect(watches.map((x) => x.folder)).toEqual(["INBOX"]);
    // Nothing of the edit is written: the routine as it was.
    const [after] = await f.db.select().from(schema.routines).where(eq(schema.routines.id, routine.id));
    expect(after).toEqual(before);
  });
});

describe("thirty-ninth round: a watch on a folder its agent's policy left out since (C4, C5)", () => {
  /** Bruno's mailbox with routines watching `folders`, made before the policy narrowed to INBOX. */
  const narrowed = async (folders: string[]) => {
    f = await setup();
    const w = await world("admin");
    const box = await mailbox(w.bruno.id, f.agent.id);
    await f.db.update(schema.mailAccounts).set({ status: "active" }).where(eq(schema.mailAccounts.id, box.id));
    const made = [];
    for (const folder of folders)
      made.push(
        await createRoutine(routineDeps(f), w.bruno.id, f.org.id, {
          name: `Pedidos ${folder}`,
          agentId: f.agent.id,
          prompt: "Responda.",
          target: { type: "channel", channelId: f.general.id },
          trigger: { type: "email", accountId: box.id, folder },
        }),
      );
    await onlyFolders(f.agent.id, box.id, ["INBOX"]);
    clearCaches();
    return { w, box, made };
  };
  const watchOf = async (routineId: string) =>
    (await f.db.select().from(schema.mailWatches).where(eq(schema.mailWatches.routineId, routineId)))[0];

  test("a reconnect restarts every watch, the refused one marked as its error", async () => {
    const { box, made } = await narrowed(["Finance", "INBOX"]);
    const { restartMailWatches } = await import("../src/mail/watches");
    await restartMailWatches({ db: f.db }, box.id);
    expect((await watchOf(made[0]?.id ?? ""))?.lastError).toBe("mail.folder_not_allowed");
    expect((await watchOf(made[0]?.id ?? ""))?.status).toBe("error");
    expect((await watchOf(made[1]?.id ?? ""))?.status).toBe("active");
  });

  test("an edit that leaves the trigger is written and its watch marked, never refused after writing", async () => {
    const { w, made } = await narrowed(["Finance"]);
    const { updateRoutine } = await import("../src/routines");
    await updateRoutine(routineDeps(f), w.bruno.id, f.org.id, made[0]?.id ?? "", { name: "Outro nome" });
    const [row] = await f.db
      .select()
      .from(schema.routines)
      .where(eq(schema.routines.id, made[0]?.id ?? ""));
    expect(row?.name).toBe("Outro nome");
    expect((await watchOf(made[0]?.id ?? ""))?.status).toBe("error");
  });

  test("a copy is refused before it is written", async () => {
    const { w, made } = await narrowed(["Finance"]);
    const { duplicateRoutine } = await import("../src/routines");
    await expect(duplicateRoutine(routineDeps(f), w.bruno.id, f.org.id, made[0]?.id ?? "")).rejects.toThrow();
    expect(await f.db.select().from(schema.routines)).toHaveLength(1);
  });

  test("turning it on again is refused before it is written", async () => {
    const { w, made } = await narrowed(["Finance"]);
    await f.db
      .update(schema.routines)
      .set({ active: false })
      .where(eq(schema.routines.id, made[0]?.id ?? ""));
    const { setRoutineActive } = await import("../src/routines");
    await expect(setRoutineActive(routineDeps(f), w.bruno.id, f.org.id, made[0]?.id ?? "", true)).rejects.toThrow();
    const [row] = await f.db
      .select()
      .from(schema.routines)
      .where(eq(schema.routines.id, made[0]?.id ?? ""));
    expect(row?.active).toBe(false);
  });
});

describe("thirty-ninth round: a reason the server wrote is its own key only (C6)", () => {
  test("a personal agent's reason named like an object's own property is its words, rechecked", async () => {
    f = await setup();
    const w = await world();
    const { proposalStands } = await import("../src/context/proposals");
    for (const rationale of ["toString", "constructor", "__proto__"]) {
      const [p] = await f.db
        .insert(schema.contextProposals)
        .values({
          orgId: f.org.id,
          target: "agent_access",
          agentId: f.agent.id,
          proposedByAgentId: w.dot.id,
          baseHash: "x",
          proposedText: "",
          diff: "",
          rationale,
        })
        .returning();
      if (!p) throw new Error("no proposal");
      // Neither run nor items behind it: a personal agent's words are withheld.
      expect(await proposalStands(f.db, p)).toBe(false);
    }
  });
});
