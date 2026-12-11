import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, rowsOf, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  agentSearchChannels,
  assignHandle,
  canSee,
  confidentialMessageIds,
  createAgent,
  createArtifact,
  createAskAgentToolSource,
  createChannel,
  createChatToolSource,
  createContextToolSource,
  createIssue,
  createToolGateway,
  deleteAccount,
  getArtifact,
  indexSource,
  insertMessage,
  listIssues,
  listMessages,
  markThreadConfidential,
  moveToSharedDrive,
  openDm,
  openPersonAgentDm,
  openTasksBrief,
  parseReachSettings,
  personalReach,
  personalScopeOf,
  reachKey,
  reachSettingsOf,
  removalPreview,
  removeChannelMember,
  removeMember,
  retrieveForRun,
  setPersonalAgentReach,
  standingRefusal,
  type ToolContext,
  type ToolSource,
} from "../src";
import { createSetStatusToolSource } from "../src/agent-status";
import { agentsDmReads } from "../src/agents-dm-reads";
import { insertVersion, personalAgentReadsFiles } from "../src/artifacts";
import { findFreeTime } from "../src/calendar";
import { triageSnapshot } from "../src/catch-up-triage";
import { consultationConversation, onConsultedRunFinished, personalAnswerRelays } from "../src/consultations";
import { buildRunContext } from "../src/context";
import { learnRun } from "../src/context/learn";
import { loadThread } from "../src/context/summaries";
import { howToScope } from "../src/context/tools";
import { deliverNotice } from "../src/delivery";
import { getMessage, insertMessageWithRuns } from "../src/messages";
import { enqueueRunJob } from "../src/mission-runs";
import { createNotebookToolSource } from "../src/notebook";
import { notifyMessage } from "../src/notification-producers";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import {
  admitAndMark,
  admitFile,
  admitHeldItems,
  admitLiveHead,
  readAsRun,
  runMessage,
  WITHHELD_TEXT,
} from "../src/personal-agents/admit";
import { allowsPersonalConsultation, ownersAgentsPrompt } from "../src/personal-agents/consult";
import { anchorsOfRun, producerFits, wikiAudienceOf } from "../src/personal-agents/consultation-audience";
import {
  asEditingRun,
  channelReadersFunctionSql,
  fileReadersFunctionSql,
  gateMessage,
} from "../src/personal-agents/gate";
import {
  PersonalAudienceChangedError,
  personalDeliveryRefusal,
  personalPostRefusal,
} from "../src/personal-agents/posting";
import { absorb, absorbMessages, absorbRun } from "../src/personal-agents/provenance";
import {
  audienceOfAnchors,
  deliveredAudience,
  ensurePersonalAudience,
  markReached,
  sealedItemIds,
} from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL, boundedPolicyOf } from "../src/personal-agents/tool-policy";
import { personCanPost } from "../src/routine-state";
import { handOnMessages } from "../src/run-inbox";
import { runErrorDetail } from "../src/runs";
import { createSayNowToolSource } from "../src/say-now";
import { assessThread } from "../src/thread-assess";
import { wikiPageRunVisibleSql } from "../src/wiki-links";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const MODEL = { model: "claude-sonnet-5-5" };

/** A member with a handle, in #general. */
async function member(name: string, role: "member" | "admin" = "member") {
  const user = await addMember(f.db, f.org.id, role, name);
  await assignHandle(f.db, f.org.id, user.id);
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: user.id });
  return user;
}

const personal = (userId: string, name: string, handle: string) =>
  createAgent(f.db, userId, f.org.id, { name, handle, scope: "personal" }, MODEL);

const setReach = (userId: string, agentId: string, reach: unknown) =>
  setPersonalAgentReach({ db: f.db }, userId, f.org.id, agentId, reach);

const codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

/** A message `userId` writes in `channelId`, indexed for search. */
async function say(userId: string, channelId: string, body: string, threadId?: string) {
  const m = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    threadId: threadId ?? null,
    author: { type: "person", userId },
    body,
  });
  await indexSource(f.context, { orgId: f.org.id, kind: "message", sourceId: m.id });
  return m;
}

/** A run of `agentId` on what `userId` wrote in `channelId`: the person behind it is them. */
/** A consulted run answers (its reply, as the executor posts it) and ends: what it owes goes back to its asker. */
async function answers(runId: string, agentId: string, body: string) {
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!run) throw new Error("no run");
  const said = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: run.channelId,
    author: { type: "agent", agentId, runId, hop: run.hop },
    body,
  });
  await f.db
    .update(schema.agentRuns)
    .set({ status: "done", replyMessageId: said.id })
    .where(eq(schema.agentRuns.id, runId));
  await onConsultedRunFinished({ db: f.db, pubsub: f.pubsub }, run, "done");
  return said;
}

async function runOf(agentId: string, userId: string, channelId: string, body = "o que eu perdi?") {
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "person", userId },
    body,
  });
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

const gateway = (...sources: ToolSource[]) => createToolGateway({ sources });
async function use(sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown> = {}) {
  const res = await gateway(...sources).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
  return res.output as { content: string; isError?: boolean; data?: { code?: string } };
}
const contextTools = () => [createContextToolSource(f.context)];

/**
 * Bruno (a member) with a personal agent Dot, a private #finance only he and Carla read, a public #random he isn't in,
 * a private #board only the owner (an admin) reads, his DM with Carla, and his DM with Dot.
 */
async function world(brunoRole: "member" | "admin" = "member") {
  const bruno = await member("bruno", brunoRole);
  const carla = await member("carla");
  const dora = await member("dora");
  const dot = await personal(bruno.id, "Dot", "dot");
  const finance = await createChannel(f.db, bruno.id, f.org.id, { name: "finance", visibility: "private" });
  await addChannelMember(f.db, bruno.id, f.org.id, finance.id, { userId: carla.id });
  const random = await createChannel(f.db, f.owner.id, f.org.id, { name: "random", visibility: "public" });
  const board = await createChannel(f.db, f.owner.id, f.org.id, { name: "board", visibility: "private" });
  const withCarla = await openDm(f.db, bruno.id, f.org.id, { userId: carla.id });
  const withDot = await openPersonAgentDm(f.db, f.org.id, bruno.id, dot.id);
  return { bruno, carla, dora, dot, finance, random, board, withCarla, withDot };
}

const sorted = (ids: string[]) => [...ids].sort();

/**
 * Only a personal agent's run is held (ADR 0283 §13, twelfth round): a test about what a held run does makes the agent
 * it holds `ownerId`'s own.
 */
async function ownedBy(agentId: string, ownerId: string) {
  await makePersonal(f.db, agentId, ownerId);
}

describe("what a personal agent reads (ADR 0283 §5)", () => {
  test("by default only where its owner called it, and its DM with them", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    const scope = await personalScopeOf(f.db, ctx);
    expect(scope?.alone).toBe(true);
    expect(scope?.channels).toEqual([w.withDot.id]);
    // In #general, the same: that channel and nothing else (its DM with its owner, read alone, isn't for #general).
    const here = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot oi");
    expect((await personalScopeOf(f.db, here))?.channels).toEqual([f.general.id]);
  });

  test("`all` channels: what its owner reads and public channels, never a DM, nor a channel they read only as admin", async () => {
    f = await setup();
    const w = await world("admin");
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "mentioned" } });
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    const reach = (await personalScopeOf(f.db, ctx))?.channels ?? [];
    expect(reach).toContain(f.general.id);
    expect(reach).toContain(w.finance.id);
    expect(reach).toContain(w.random.id);
    expect(reach).toContain(w.withDot.id);
    // Bruno is an admin, but #board is a private channel he isn't in (decided on review, §5).
    expect(reach).not.toContain(w.board.id);
    expect(reach).not.toContain(w.withCarla.id);
  });

  test("`all` DMs and `some`: the lists as set, each still read by its owner at call time", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "some", ids: [w.finance.id] }, dms: { mode: "all" } });
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    expect(sorted((await personalScopeOf(f.db, ctx))?.channels ?? [])).toEqual(
      sorted([w.finance.id, w.withCarla.id, w.withDot.id]),
    );
    // Bruno leaves #finance mid-run: the next call no longer reads it, though it stays listed.
    await removeChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.bruno.id });
    expect(await personalScopeOf(f.db, ctx).then((s) => s?.channels)).not.toContain(w.finance.id);
    expect(reachSettingsOf((await agentRow(w.dot.id))?.reach).channels).toEqual({ mode: "some", ids: [w.finance.id] });
  });

  test("where others read the reply: only what every reader there may read", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    // In #general (everyone reads it): public channels, never #finance nor a DM.
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot resuma o #finance");
    const there = await personalScopeOf(f.db, general);
    expect(there?.alone).toBe(false);
    expect(there?.channels).toContain(f.general.id);
    expect(there?.channels).toContain(w.random.id);
    expect(there?.channels).not.toContain(w.finance.id);
    expect(there?.channels).not.toContain(w.withDot.id);
    expect(there?.channels).not.toContain(w.withCarla.id);
    // In Bruno's DM with Carla, called by Bruno: #finance too, which Carla reads; never Bruno's DM with Dot.
    const dm = await runOf(w.dot.id, w.bruno.id, w.withCarla.id, "@dot resuma o #finance");
    const both = (await personalScopeOf(f.db, dm))?.channels ?? [];
    expect(both).toContain(w.finance.id);
    expect(both).toContain(w.withCarla.id);
    expect(both).not.toContain(w.withDot.id);
  });

  test("nobody but its owner behind the run: the run's conversation alone", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const other = await runOf(w.dot.id, w.carla.id, w.finance.id);
    expect((await personalScopeOf(f.db, other))?.channels).toEqual([w.finance.id]);
  });

  test("search_context in #general never repeats a private channel, read_conversation refuses it", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    await say(w.bruno.id, w.finance.id, "the budget closes at 42 thousand");
    await say(w.bruno.id, w.withCarla.id, "the budget is a secret between us");
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "budget?");
    const found = await use(contextTools(), alone, "search_context", { query: "budget" });
    expect(found.content).toContain("42 thousand");
    expect(found.content).toContain("secret between us");
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot budget?");
    const shared = await use(contextTools(), general, "search_context", { query: "budget" });
    expect(shared.content).not.toContain("42 thousand");
    expect(shared.content).not.toContain("secret between us");
    const read = await use(contextTools(), general, "read_conversation", { channel: "finance" });
    expect(read.isError).toBe(true);
    expect((await use(contextTools(), alone, "read_conversation", { channel: "finance" })).content).toContain(
      "42 thousand",
    );
  });

  test("a confidential thread is never read, not even its stub", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "mentioned" } });
    const root = await say(w.bruno.id, w.finance.id, "payroll numbers below");
    const inside = await say(w.bruno.id, w.finance.id, "payroll is 99 thousand", root.id);
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: w.finance.id, rootId: root.id }),
    );
    expect(await confidentialMessageIds(f.db, f.org.id, [root.id, inside.id])).toEqual(new Set([root.id, inside.id]));
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "payroll?");
    const thread = await use(contextTools(), alone, "read_conversation", { thread_id: root.id });
    expect(thread.content).not.toContain("payroll");
    const found = await use(contextTools(), alone, "search_context", { query: "payroll" });
    expect(found.content).not.toContain("payroll");
    expect((await use(contextTools(), alone, "get_summary", { thread_id: root.id })).isError).toBe(true);
    expect((await use(contextTools(), alone, "expand", { item_id: inside.id })).isError).toBe(true);
  });

  test("every other reader goes through the same reach: search channels, memory", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id);
    const searched = await agentSearchChannels(f.db, f.org.id, w.dot.id, f.general.id, { runId: general.runId });
    expect(searched).not.toContain(w.finance.id);
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    expect(await agentSearchChannels(f.db, f.org.id, w.dot.id, w.withDot.id, { runId: alone.runId })).toContain(
      w.finance.id,
    );
    // Memory: an item only #finance grounds comes in from Bruno's DM, never into #general.
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "org",
      title: "Finance budget",
      content: "The finance budget closes at 42 thousand.",
      channelIds: [w.finance.id],
      pinned: true,
      createdByKind: "person",
      createdById: w.bruno.id,
    });
    const run = (ctx: ToolContext) =>
      retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: ctx.channelId,
        text: "budget",
        runId: ctx.runId,
      });
    expect((await run(alone)).text).toContain("42 thousand");
    expect((await run(general)).text).not.toContain("42 thousand");
  });

  test("every tool that reads conversations has its personal case above (the coverage list)", async () => {
    f = await setup();
    const w = await world();
    // Each one is tested above for a personal agent; a new reading tool fails here until it is.
    const covered = new Set(["search_context", "read_conversation", "get_summary", "expand"]);
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    const reading = (await createContextToolSource(f.context).tools(ctx))
      .filter((t) => t.scope === "context:read")
      .map((t) => t.name);
    expect(reading.filter((name) => !covered.has(name))).toEqual([]);
    expect([...covered].filter((name) => !reading.includes(name))).toEqual([]);
  });

  test("the SQL twin and the list agree, and the settings key changes when they narrow", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "mentioned" } });
    const listed = await personalReach(f.db, { id: w.dot.id, orgId: f.org.id }, []);
    expect(listed).toContain(w.finance.id);
    expect(listed).not.toContain(w.withCarla.id);
    const all = reachKey(reachSettingsOf({ channels: { mode: "all" }, dms: { mode: "mentioned" } }));
    const some = reachKey(
      reachSettingsOf({ channels: { mode: "some", ids: [w.finance.id] }, dms: { mode: "mentioned" } }),
    );
    expect(all).not.toBe(some);
    // A row written by hand that doesn't parse reads as the narrowest.
    expect(reachSettingsOf({ channels: { mode: "everything" } })).toEqual({
      channels: { mode: "mentioned" },
      dms: { mode: "mentioned" },
    });
  });
});

const agentRow = async (id: string) => (await f.db.select().from(schema.agents).where(eq(schema.agents.id, id)))[0];

describe("its reach settings (ADR 0283 §5)", () => {
  test("its owner alone sets them, within what they read, audited without the conversations", async () => {
    f = await setup();
    const w = await world();
    expect(await codeOf(setReach(f.owner.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } }))).toBe(
      "personal_agent.owner_only",
    );
    expect(await codeOf(setReach(w.bruno.id, w.dot.id, { channels: { mode: "every" }, dms: { mode: "all" } }))).toBe(
      "personal_agent.reach_invalid",
    );
    // #board isn't Bruno's, and a DM is listed under DMs only.
    for (const bad of [
      { channels: { mode: "some", ids: [w.board.id] }, dms: { mode: "mentioned" } },
      { channels: { mode: "some", ids: [w.withCarla.id] }, dms: { mode: "mentioned" } },
      { channels: { mode: "mentioned" }, dms: { mode: "some", ids: [w.finance.id] } },
    ]) {
      expect(await codeOf(setReach(w.bruno.id, w.dot.id, bad))).toBe("personal_agent.reach_conversation");
    }
    const many = Array.from({ length: 201 }, () => crypto.randomUUID());
    expect(() => parseReachSettings({ channels: { mode: "some", ids: many }, dms: { mode: "all" } })).toThrow();
    const saved = await setReach(w.bruno.id, w.dot.id, {
      channels: { mode: "some", ids: [w.finance.id] },
      dms: { mode: "all" },
    });
    expect(saved).toEqual({ channels: { mode: "some", ids: [w.finance.id] }, dms: { mode: "all" } });
    const [audit] = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "agent.reach_changed"), eq(schema.auditLog.targetId, w.dot.id)));
    expect(audit?.details).toEqual({ channels: { mode: "some", count: 1 }, dms: { mode: "all" } });
    expect(JSON.stringify(audit?.details)).not.toContain(w.finance.id);
  });

  test("it is never a member of a channel", async () => {
    f = await setup();
    const w = await world();
    expect(await codeOf(addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { agentId: w.dot.id }))).toBe(
      "personal_agent.no_membership",
    );
  });
});

describe("where it posts (ADR 0283 §7)", () => {
  test("only where its owner may post, and DMs to its owner alone", async () => {
    f = await setup();
    const w = await world();
    const run = { orgId: f.org.id, agentId: w.dot.id };
    expect(await personalPostRefusal(f.db, { ...run, channelId: w.withCarla.id })).toBeNull();
    expect((await personalPostRefusal(f.db, { ...run, channelId: w.board.id }))?.code).toBe(
      "personal_agent.posts_where_called",
    );
    const chat = [createChatToolSource({ artifacts: f.artifactDeps, relayWaitMs: 0 })];
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot avise o time");
    const elsewhere = await use(chat, general, "post_message", { channel: "finance", text: "oi" });
    expect(elsewhere.data?.code).toBe("personal_agent.posts_where_called");
    const toCarla = await use(chat, general, "send_dm", { person: "carla", text: "oi" });
    expect(toCarla.data?.code).toBe("personal_agent.posts_where_called");
  });
});

describe("its owner leaving (ADR 0283 §6)", () => {
  test("removed: archived with them, never handed to the heir; the preview says so", async () => {
    f = await setup();
    const w = await world();
    const preview = await removalPreview(f.db, f.owner.id, f.org.id, w.bruno.id);
    expect(preview?.personalAgents).toEqual([{ id: w.dot.id, name: "Dot" }]);
    expect(preview?.agents).toEqual([]);
    await removeMember(f.db, f.owner.id, f.org.id, w.bruno.id);
    const dot = await agentRow(w.dot.id);
    expect(dot?.archivedAt).not.toBeNull();
    expect(dot?.ownerUserId).toBe(w.bruno.id);
    expect((await standingRefusal(f.db, f.org.id, w.dot.id))?.code).toBe("agent.paused");
  });

  test("blocked: it starts nothing", async () => {
    f = await setup();
    const w = await world();
    expect(await standingRefusal(f.db, f.org.id, w.dot.id)).toBeNull();
    await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, w.bruno.id));
    expect((await standingRefusal(f.db, f.org.id, w.dot.id))?.code).toBe("agent.paused");
  });

  test("an account deleted: its personal agents are deleted with it (core's path), never left with no owner", async () => {
    f = await setup();
    const w = await world();
    expect(await deleteAccount(f.db, w.bruno.id)).toBe(true);
    const dot = await agentRow(w.dot.id);
    expect(dot?.deletedAt).not.toBeNull();
    expect(dot?.ownerUserId).toBeNull();
  });
});

describe("its owner's agents consult it (ADR 0283 §13)", () => {
  /** A workspace agent in #general and in Bruno's DM. */
  const scout = () =>
    createAgent(f.db, f.owner.id, f.org.id, { name: "Scout", handle: "scout", credentialId: f.credential.id }, MODEL);

  test("a run working for its owner asks it; the consulted run reads only what the chain's origin may", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const s = await scout();
    const ask = [createAskAgentToolSource()];
    const general = await runOf(s.id, w.bruno.id, f.general.id, "@scout pergunte ao meu dot");
    const asked = await use(ask, general, "ask_agent", { agent: "dot", question: "o que há no #finance?" });
    expect(asked.isError).toBeFalsy();
    const [consulted] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.dot.id));
    expect(consulted).toBeDefined();
    const scope = await personalScopeOf(f.db, {
      orgId: f.org.id,
      agentId: w.dot.id,
      channelId: consulted?.channelId as string,
      runId: consulted?.id,
    });
    // The question began in #general: #finance and Bruno's DMs stay out.
    expect(scope?.channels).not.toContain(w.finance.id);
    expect(scope?.channels).not.toContain(w.withCarla.id);
    expect(scope?.channels).toContain(w.random.id);
  });

  test("started in its owner's DM with the asker: its whole reach", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const s = await scout();
    const brunoScout = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, s.id);
    const ctx = await runOf(s.id, w.bruno.id, brunoScout.id, "pergunte ao dot");
    expect(
      (await use([createAskAgentToolSource()], ctx, "ask_agent", { agent: "dot", question: "#finance?" })).isError,
    ).toBeFalsy();
    const [consulted] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.dot.id));
    const scope = await personalScopeOf(f.db, {
      orgId: f.org.id,
      agentId: w.dot.id,
      channelId: consulted?.channelId as string,
      runId: consulted?.id,
    });
    expect(scope?.channels).toContain(w.finance.id);
  });

  test("never for anyone else's run, nor one with nobody behind it", async () => {
    f = await setup();
    const w = await world();
    const s = await scout();
    const ask = [createAskAgentToolSource()];
    const carlas = await runOf(s.id, w.carla.id, f.general.id, "@scout pergunte ao dot do bruno");
    const refused = await use(ask, carlas, "ask_agent", { agent: "dot", question: "oi" });
    expect(refused.isError).toBe(true);
    // The refusal names no personal agent: as a handle nobody has.
    expect(refused.content).not.toContain("Dot");
    expect((await use(ask, carlas, "tell_agent", { agent: "dot", message: "faça isto" })).isError).toBe(true);
    // Unattended: an agent's own message, with no person behind the run.
    const [own] = await f.db
      .insert(schema.messages)
      .values({ orgId: f.org.id, channelId: f.general.id, authorType: "agent", authorAgentId: s.id, body: "checagem" })
      .returning();
    if (!own) throw new Error("no message");
    const [unattended] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: s.id,
        channelId: f.general.id,
        threadRootId: own.id,
        triggerMessageId: own.id,
        trigger: "router",
        hop: 1,
        status: "running",
        background: true,
      })
      .returning();
    const nobody = {
      ...carlas,
      runId: unattended?.id as string,
      threadRootId: own.id,
      triggerMessageId: own.id,
      background: true,
    };
    expect((await use(ask, nobody, "ask_agent", { agent: "dot", question: "oi" })).isError).toBe(true);
    expect(await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.dot.id))).toHaveLength(0);
  });

  test("one personal agent asks another of the same owner, and the team prompt names only theirs", async () => {
    f = await setup();
    const w = await world();
    const echo = await personal(w.bruno.id, "Echo", "echo");
    await personal(w.carla.id, "Pip", "pip");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "pergunte ao echo");
    expect(
      (await use([createAskAgentToolSource()], ctx, "ask_agent", { agent: "echo", question: "oi" })).isError,
    ).toBeFalsy();
    expect(await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, echo.id))).toHaveLength(1);
    const prompt = await ownersAgentsPrompt(f.db, f.org.id, w.bruno.id, w.dot.id);
    expect(prompt).toContain("@echo");
    expect(prompt).not.toContain("@pip");
    expect(prompt).not.toContain("@dot");
  });
});

describe("review fixes (ADR 0283 phase 2)", () => {
  const agentActor = (ctx: ToolContext) => ({
    type: "agent" as const,
    agentId: ctx.agentId,
    channelId: ctx.channelId,
    runId: ctx.runId,
  });

  test("a task or file only its owner may read never reaches a reply where others read, by id or in a list", async () => {
    f = await setup();
    const w = await world("admin");
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const task = await createIssue({ db: f.db }, brunoP, f.org.id, { title: "Orçamento", channelId: w.finance.id });
    // Restricted to Carla: Bruno sees it only as an admin.
    const hers = await createIssue({ db: f.db }, brunoP, f.org.id, { title: "Só da Carla" });
    await f.db
      .update(schema.issues)
      .set({ restricted: true, audienceUserIds: [w.carla.id] })
      .where(eq(schema.issues.id, hers.id));
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Planilha",
      channelId: w.finance.id,
      content: { kind: "document", markdown: "# orçamento 42" },
    });
    const general = agentActor(await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o orçamento?"));
    const alone = agentActor(await runOf(w.dot.id, w.bruno.id, w.withDot.id, "o orçamento?"));
    const scopeOf = (id: string) => ({ channelId: w.finance.id, restricted: false, audienceUserIds: [], id });
    // By id: Bruno himself reads it, but #general's readers don't.
    expect(await canSee(f.db, general, f.org.id, scopeOf(task.id))).toBe(false);
    expect(await canSee(f.db, alone, f.org.id, scopeOf(task.id))).toBe(true);
    // Admin-only visibility never counts, even alone.
    expect(
      await canSee(f.db, alone, f.org.id, {
        channelId: null,
        restricted: true,
        audienceUserIds: [w.carla.id],
        id: hers.id,
      }),
    ).toBe(false);
    // In a list.
    expect((await listIssues(f.db, general, f.org.id, {})).map((t) => t.id)).not.toContain(task.id);
    expect((await listIssues(f.db, alone, f.org.id, {})).map((t) => t.id)).toContain(task.id);
    // Its open tasks in the prompt: none, ever.
    expect(await openTasksBrief(f.db, f.org.id, w.dot.id, w.withDot.id, true)).toBeNull();
    // A file by id: refused in #general, read alone.
    expect(await codeOf(getArtifact(f.artifactDeps, general, f.org.id, file.id))).not.toBe("none");
    expect(await codeOf(getArtifact(f.artifactDeps, alone, f.org.id, file.id))).toBe("none");
  });

  test("a consultation begun in #general never reads an exchange begun in its owner's DM", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    const ask = [createAskAgentToolSource()];
    const brunoScout = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, s.id);
    const first = await runOf(s.id, w.bruno.id, brunoScout.id, "pergunte ao dot");
    expect(
      (await use(ask, first, "ask_agent", { agent: "dot", question: "o que há no #finance?" })).isError,
    ).toBeFalsy();
    const [dotFirst] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.dot.id));
    if (!dotFirst) throw new Error("no consulted run");
    // It may: the consultation came from its owner (admission by the persisted row, not by the author).
    expect(await allowsPersonalConsultation(f.db, dotFirst, dotFirst.triggerMessageId)).toBe(true);
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dotFirst.channelId,
      author: { type: "agent", agentId: w.dot.id, runId: dotFirst.id, hop: 2 },
      body: "No #finance o orçamento fecha em 42 mil.",
    });
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, dotFirst.id));
    const second = await runOf(s.id, w.bruno.id, f.general.id, "@scout pergunte ao dot de novo");
    expect((await use(ask, second, "ask_agent", { agent: "dot", question: "e o orçamento?" })).isError).toBeFalsy();
    const [dotSecond] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.agentId, w.dot.id), eq(schema.agentRuns.status, "queued")));
    if (!dotSecond) throw new Error("no second consulted run");
    expect(await anchorsOfRun(f.db, f.org.id, dotSecond.id)).toEqual([f.general.id]);
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: w.dot.id,
      runId: dotSecond.id,
      channelId: dotSecond.channelId,
      threadRootId: dotSecond.threadRootId,
      triggerMessageId: dotSecond.triggerMessageId,
    };
    const read = await use(contextTools(), ctx, "read_conversation");
    expect(read.content).not.toContain("42 mil");
    // Its wiki reads fit #general, not the agents' DM nobody reads.
    expect((await wikiAudienceOf(f.db, ctx)).channelIds).toEqual([f.general.id]);
  });

  test("a summary sealed after it was made, or memory made of sealed text, is never read", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "mentioned" } });
    const root = await say(w.bruno.id, w.finance.id, "folha de pagamento");
    const [summary] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "thread_summary",
        scopeType: "thread",
        scopeId: root.id,
        title: "Resumo",
        content: "A folha é 99 mil.",
        channelIds: [w.finance.id],
        sourceIds: [root.id],
        createdByKind: "agent",
        createdById: w.dot.id,
      })
      .returning();
    if (!summary) throw new Error("no summary");
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "a folha?");
    expect((await use(contextTools(), alone, "expand", { item_id: summary.id })).content).toContain("99 mil");
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: w.finance.id, rootId: root.id }),
    );
    expect(await sealedItemIds(f.db, f.org.id, [summary.id])).toEqual(new Set([summary.id]));
    expect((await use(contextTools(), alone, "expand", { item_id: summary.id })).isError).toBe(true);
    // Memory grounded in the sealed thread stays out of the prompt too.
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "org",
      title: "Folha",
      content: "A folha é 99 mil.",
      channelIds: [w.finance.id],
      sourceIds: [root.id],
      pinned: true,
      createdByKind: "person",
      createdById: w.bruno.id,
    });
    const memory = await retrieveForRun(f.context, {
      orgId: f.org.id,
      agentId: w.dot.id,
      channelId: w.withDot.id,
      text: "folha",
      runId: alone.runId,
    });
    expect(memory.text).not.toContain("99 mil");
  });

  test("more readers than when its context was read stops its delivery; a role that may join counts", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
    const then = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    // Its members, and the workspace's administrator, who reads every channel.
    expect(then).toEqual([f.owner.id, w.bruno.id, w.carla.id].sort());
    await f.db
      .update(schema.agentRuns)
      .set({ personalAudience: then, personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    const run = { orgId: f.org.id, agentId: w.dot.id, channelId: w.finance.id, id: ctx.runId };
    expect(await personalPostRefusal(f.db, run)).toBeNull();
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    expect((await personalPostRefusal(f.db, run))?.code).toBe("personal_agent.audience_changed");
    // A private channel limited to a role: whoever holds it may join and read its history, so they read it.
    const [role] = await f.db.insert(schema.orgRoles).values({ orgId: f.org.id, name: "Ops" }).returning();
    if (!role) throw new Error("no role");
    const ops = await createChannel(f.db, w.bruno.id, f.org.id, { name: "ops", visibility: "private" });
    await f.db
      .update(schema.channels)
      .set({ audienceRoleIds: [role.id] })
      .where(eq(schema.channels.id, ops.id));
    await f.db.insert(schema.organizationMemberRoles).values({ orgId: f.org.id, userId: w.dora.id, roleId: role.id });
    expect(await audienceOfAnchors(f.db, f.org.id, [ops.id])).toContain(w.dora.id);
    // A blocked owner posts nowhere.
    await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, w.bruno.id));
    expect(await personCanPost(f.db, f.org.id, w.bruno.id, w.finance.id)).toBe(false);
  });

  test("a stored `some` list reads the same in SQL as in code, malformed ones as `mentioned`", async () => {
    f = await setup();
    const w = await world();
    const cases: { reach: unknown; expected: string[] }[] = [
      {
        reach: { channels: { mode: "some", ids: [w.finance.id] }, dms: { mode: "mentioned" } },
        expected: [w.finance.id],
      },
      // Duplicates and upper case are normalized first, the same in both.
      {
        reach: {
          channels: { mode: "some", ids: [w.finance.id, w.finance.id.toUpperCase()] },
          dms: { mode: "mentioned" },
        },
        expected: [w.finance.id],
      },
      // A non-id, a non-array, over 200: all `mentioned`, nothing past where it was called.
      { reach: { channels: { mode: "some", ids: [w.finance.id, "nope"] }, dms: { mode: "mentioned" } }, expected: [] },
      {
        reach: { channels: { mode: "some", ids: { [w.finance.id]: true } }, dms: { mode: "mentioned" } },
        expected: [],
      },
      {
        reach: {
          channels: { mode: "some", ids: [w.finance.id, ...Array.from({ length: 200 }, () => crypto.randomUUID())] },
          dms: { mode: "mentioned" },
        },
        expected: [],
      },
      { reach: { channels: { mode: "all ", ids: [] }, dms: "all" }, expected: [] },
    ];
    for (const c of cases) {
      await f.db
        .update(schema.agents)
        .set({ reach: c.reach as never })
        .where(eq(schema.agents.id, w.dot.id));
      // The agent's own DM with its owner is always in.
      const sqlSide = (await personalReach(f.db, { id: w.dot.id, orgId: f.org.id }, [])).sort();
      expect(sqlSide).toEqual([...c.expected, w.withDot.id].sort());
      // And code reads the same row the same way.
      const settings = reachSettingsOf(c.reach);
      const codeSide = settings.channels.mode === "some" ? settings.channels.ids : [];
      expect([...codeSide].sort()).toEqual([...c.expected].sort());
    }
  });
});

describe("round 2 review fixes (ADR 0283 phase 2)", () => {
  /** Bruno asks Scout from `channelId`, Scout asks Dot: the consulted run of Dot, its audience taken. */
  async function consulted(w: Awaited<ReturnType<typeof world>>, channelId: string) {
    const scout =
      (await f.db.select().from(schema.agents).where(eq(schema.agents.handle, "scout")))[0] ??
      (await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: "Scout", handle: "scout", credentialId: f.credential.id },
        MODEL,
      ));
    const asking = await runOf(scout.id, w.bruno.id, channelId, "pergunte ao dot");
    const asked = await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "#finance?" });
    expect(asked.isError).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, row.targetRunId));
    if (!run) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, run);
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    return { scout, asking, row, run };
  }

  test("one audience, taken before its context is read, is kept; a public channel's is its people by name", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    // A private channel every member is in now.
    const everyone = await createChannel(f.db, f.owner.id, f.org.id, { name: "todos", visibility: "private" });
    for (const u of [w.bruno, w.carla, w.dora])
      await addChannelMember(f.db, f.owner.id, f.org.id, everyone.id, { userId: u.id });
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot resuma o #todos");
    const kept = await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    expect(kept).toEqual([f.owner.id, w.bruno.id, w.carla.id, w.dora.id].sort());
    expect((await personalScopeOf(f.db, ctx))?.channels).toContain(everyone.id);
    // Someone joins the workspace (and #general): not in the audience its context was read for.
    const eve = await member("eve");
    expect(await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id })).toEqual(kept);
    const run = { orgId: f.org.id, agentId: w.dot.id, channelId: f.general.id, id: ctx.runId };
    const refused = await personalPostRefusal(f.db, run);
    expect(refused).toBeInstanceOf(PersonalAudienceChangedError);
    expect(refused && "retryable" in refused ? refused.retryable : true).toBe(false);
    expect(runErrorDetail("personal_audience_changed")?.errorCode).toBe("run.personal_audience_changed");
    expect(eve.id).toBeTruthy();
    // Every write that may widen an audience takes the delivery's lock (shared), in its own transaction.
    const [triggers] = rowsOf<{ n: number }>(
      await f.db.execute(
        sql`select count(*)::int as n from pg_trigger where tgname like '%_audience_lock' and not tgisinternal`,
      ),
    );
    // Nine since the twentieth round: sealing a thread takes it too; ten since the forty-first, a mail grant.
    expect(triggers?.n).toBe(10);
  });

  test("a consultation's saved answer is withheld where its audience grew, and its detail shows only to its readers", async () => {
    f = await setup();
    const w = await world();
    const { asking, row } = await consulted(w, w.finance.id);
    const [asker] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, asking.runId));
    if (!asker) throw new Error("no asker");
    expect(await personalAnswerRelays(f.db, row, asker)).not.toBe(false);
    const detailFor = async (userId: string) =>
      consultationConversation(f.db, f.org.id, w.finance.id, row.id, { viewerId: userId }).then(
        (c) => c?.messages ?? null,
      );
    expect(await detailFor(w.dora.id)).toEqual([]);
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    expect(await personalAnswerRelays(f.db, row, asker)).toBe(false);
  });

  test("its owner calling it where they read only as an admin starts nothing", async () => {
    f = await setup();
    const w = await world("admin");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.board.id,
      author: { type: "person", userId: w.bruno.id },
      body: "@dot o que tem aqui?",
    });
    expect(said.mentionedAgentIds ?? []).not.toContain(w.dot.id);
    expect(await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.dot.id))).toHaveLength(0);
  });

  test("memory found by search, or from a summary that can't name all its sources, is never read", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "mentioned" } });
    const root = await say(w.bruno.id, w.finance.id, "folha de pagamento");
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: w.finance.id, rootId: root.id }),
    );
    const [found] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "fact",
        scopeType: "org",
        title: "Folha de pagamento",
        content: "A folha de pagamento fecha em 77 mil.",
        channelIds: [w.finance.id],
        sourceIds: [root.id],
        createdByKind: "person",
        createdById: w.bruno.id,
      })
      .returning();
    if (!found) throw new Error("no item");
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: found.id });
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "period_summary",
      scopeType: "channel",
      scopeId: w.finance.id,
      title: "Semana",
      content: "Na semana, a folha de pagamento foi 88 mil.",
      channelIds: [w.finance.id],
      pinned: true,
      createdByKind: "agent",
      createdById: w.dot.id,
    });
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "folha de pagamento?");
    const memory = await retrieveForRun(f.context, {
      orgId: f.org.id,
      agentId: w.dot.id,
      channelId: w.withDot.id,
      text: "folha de pagamento",
      runId: alone.runId,
    });
    expect(memory.text).not.toContain("77 mil");
    expect(memory.text).not.toContain("88 mil");
  });

  test("a tool call or file version an earlier, narrower consultation made stays out of a later one", async () => {
    f = await setup();
    const w = await world();
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    const brunoScout = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, s.id);
    const first = await consulted(w, brunoScout.id);
    const second = await consulted(w, f.general.id);
    expect(first.run.channelId).toBe(second.run.channelId);
    // The first read for Bruno alone; #general's readers aren't all in that.
    const readers = await audienceOfAnchors(f.db, f.org.id, [f.general.id]);
    expect(await producerFits(f.db, f.org.id, first.run.id, readers)).toBe(false);
    expect(await producerFits(f.db, f.org.id, second.run.id, readers)).toBe(true);
    const dm = await agentsDmReads(f.db, f.org.id, second.run.channelId, async () => w.bruno.id, second.run.id);
    expect(await dm?.ofRun(first.run.id)).toBe(false);
    expect(await dm?.ofRun(second.run.id)).toBe(true);
  });

  test("a wiki page limited to some people stays out where a role lets others join", async () => {
    f = await setup();
    const w = await world();
    const [role] = await f.db.insert(schema.orgRoles).values({ orgId: f.org.id, name: "Ops" }).returning();
    if (!role) throw new Error("no role");
    const ops = await createChannel(f.db, w.bruno.id, f.org.id, { name: "ops", visibility: "private" });
    await f.db
      .update(schema.channels)
      .set({ audienceRoleIds: [role.id] })
      .where(eq(schema.channels.id, ops.id));
    await f.db.insert(schema.organizationMemberRoles).values({ orgId: f.org.id, userId: w.dora.id, roleId: role.id });
    const [page] = await f.db
      .insert(schema.wikiPages)
      .values({
        orgId: f.org.id,
        slug: "salarios",
        title: "Salários",
        restricted: true,
        audienceUserIds: [w.bruno.id],
        createdByType: "person",
        createdById: w.bruno.id,
        updatedByType: "person",
        updatedById: w.bruno.id,
      } as never)
      .returning();
    if (!page) throw new Error("no page");
    const seen = await f.db
      .select({ id: schema.wikiPages.id })
      .from(schema.wikiPages)
      .where(
        and(
          eq(schema.wikiPages.id, page.id),
          wikiPageRunVisibleSql({ agentId: w.dot.id, personId: w.bruno.id, channelId: ops.id }),
        ),
      );
    expect(seen).toEqual([]);
  });

  test("files by the live file, the shared notebook and how-tos keep a consultation's audience, free time its reach", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const closed = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Fechado",
      channelId: w.finance.id,
      content: { kind: "document", markdown: "# fechado" },
    });
    const open = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Aberto",
      channelId: w.finance.id,
      content: { kind: "document", markdown: "# aberto" },
    });
    await f.db.update(schema.artifacts).set({ agentBase: "none" }).where(eq(schema.artifacts.id, closed.id));
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "os arquivos?");
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: w.withDot.id, runId: alone.runId };
    expect(await personalAgentReadsFiles(f.db, actor, f.org.id, [closed.id, open.id])).toEqual(new Set([open.id]));
    // The shared notebook: never a reached personal run's (fifteenth round: an unreached one writes it as a workspace
    // agent's would), nor from a consultation's DM; its owner's page in their DM.
    const notebook = [createNotebookToolSource()];
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot anote");
    await absorb(f.db, f.org.id, general.runId, { audience: [w.bruno.id], reached: true });
    expect((await use(notebook, general, "notebook_write", { content: "o orçamento é 42" })).isError).toBe(true);
    // Its owner's page from a run that read nothing outside the DM; the run that read #finance's file is refused.
    const fresh = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "anote");
    expect((await use(notebook, fresh, "notebook_write", { content: "o orçamento é 42" })).isError).toBeFalsy();
    expect((await use(notebook, alone, "notebook_write", { content: "o orçamento é 42" })).isError).toBe(true);
    const { run } = await consulted(w, f.general.id);
    const inDm: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: w.dot.id,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    };
    const [dmRow] = await f.db.select().from(schema.channels).where(eq(schema.channels.id, run.channelId));
    if (!dmRow) throw new Error("no dm");
    expect(await howToScope(inDm, dmRow, "como listar os modelos")).toEqual([f.general.id]);
    // Free time: Carla's event in #board (Bruno isn't in it) is no busy block for Bruno's agent.
    const from = new Date(Date.UTC(2030, 0, 7, 0, 0));
    const [event] = await f.db
      .insert(schema.calendarEvents)
      .values({
        orgId: f.org.id,
        title: "Reunião",
        startAt: new Date(Date.UTC(2030, 0, 7, 0, 0)),
        endAt: new Date(Date.UTC(2030, 0, 8, 0, 0)),
        channelId: w.board.id,
        createdByType: "person",
        createdById: w.carla.id,
      })
      .returning();
    if (!event) throw new Error("no event");
    await f.db.insert(schema.calendarAttendees).values({
      orgId: f.org.id,
      eventId: event.id,
      attendeeType: "person",
      attendeeId: w.carla.id,
      status: "accepted",
    });
    const carla = [{ type: "person" as const, id: w.carla.id }];
    const options = { durationMinutes: 60, from, days: 1, timezone: "UTC" };
    expect(await findFreeTime(f.db, f.org.id, carla, options)).toEqual([]);
    expect(
      (await findFreeTime(f.db, f.org.id, carla, { ...options, reach: { owner: w.bruno.id, channels: [] } })).length,
    ).toBeGreaterThan(0);
  });
});

describe("round 3 review fixes (ADR 0283 phase 2)", () => {
  /** Dot's reply in #finance, delivered for its members: the run's audience taken, the message written by it. */
  async function delivered(w: Awaited<ReturnType<typeof world>>, body = "o orçamento fecha em 42") {
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: ctx.runId, hop: 1 },
      body,
    });
    return { ctx, reply };
  }

  test("what goes out after a reply is written (live event, notification) reaches only its checked audience", async () => {
    f = await setup();
    const w = await world();
    const { ctx, reply } = await delivered(w, "@dora o orçamento fecha em 42");
    expect(await deliveredAudience(f.db, f.org.id, reply.id)).toEqual(new Set([f.owner.id, w.bruno.id, w.carla.id]));
    // A reached run's reply (an unreached one's goes live to the channel, twenty-seventh round).
    await markReached(f.db, f.org.id, ctx.runId, { unknown: true });
    // Dora joins after it was written: she gets neither the live body nor a notification of it.
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const event = {
      type: "message.created" as const,
      channelId: w.finance.id,
      messageId: reply.id,
      agentRunId: reply.agentRunId,
    };
    const view = await channelActivityForViewers(f.db, f.org.id, event);
    expect(view(w.dora.id)).toBeNull();
    expect(view(w.carla.id)).not.toBeNull();
    await notifyMessage({ db: f.db }, f.org.id, reply.id);
    const told = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, w.dora.id), eq(schema.notifications.orgId, f.org.id)));
    expect(told).toEqual([]);
  });

  test("a relayed answer is checked where it lands now, and the run that takes it in is held to that audience", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await ownedBy(s.id, w.bruno.id);
    const asking = await runOf(s.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    expect(
      (await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "#finance?" })).isError,
    ).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: w.dot.id });
    const [asker] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, asking.runId));
    if (!asker) throw new Error("no asker");
    expect(await f.db.transaction((tx) => personalAnswerRelays(tx, row, asker))).not.toBe(false);
    // Checking takes nothing in: Scout is held only once Dot's answer reaches it.
    const scoutRow = async () =>
      (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, asking.runId)))[0];
    expect((await scoutRow())?.personalAudience ?? null).toBeNull();
    await answers(row.targetRunId, w.dot.id, "Fechamos o mês em 42.");
    // Scout now carries Dot's words: held to #finance's audience, and its own delivery refused once it widens. The
    // notice that brought them is stored with who it was checked for.
    const financeReaders = [f.owner.id, w.bruno.id, w.carla.id].sort();
    expect([...((await scoutRow())?.personalAudience ?? [])].sort()).toEqual(financeReaders);
    const [notice] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, w.finance.id), sql`${schema.messages.meta} -> 'notice' is not null`));
    expect([...(notice?.audience ?? [])].sort()).toEqual(financeReaders);
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const scoutRun = { orgId: f.org.id, agentId: s.id, channelId: w.finance.id, id: asking.runId };
    expect((await f.db.transaction((tx) => personalDeliveryRefusal(tx, scoutRun)))?.code).toBe(
      "personal_agent.audience_changed",
    );
    expect(await f.db.transaction((tx) => personalAnswerRelays(tx, row, asker))).toBe(false);
  });

  test("a file it saves or moves never reaches more people than where it was asked", async () => {
    f = await setup();
    const w = await world();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "salve o resumo");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: alone.runId, agentId: w.dot.id });
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: w.withDot.id, runId: alone.runId };
    const doc = (channelId: string) => ({
      title: "Resumo",
      channelId,
      content: { kind: "document", markdown: "# 42" },
    });
    // In its owner's DM: fine.
    const mine = await createArtifact(f.artifactDeps, actor, f.org.id, doc(w.withDot.id));
    // In #finance, where Dora joined after its context was read: refused, before anything is written.
    const there = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot salve");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: there.runId, agentId: w.dot.id });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const inFinance = { type: "agent" as const, agentId: w.dot.id, channelId: w.finance.id, runId: there.runId };
    expect(await codeOf(createArtifact(f.artifactDeps, inFinance, f.org.id, doc(w.finance.id)))).toBe(
      "personal_agent.file_audience",
    );
    // Moving it to the shared Drive (the whole workspace): refused.
    expect(await codeOf(moveToSharedDrive(f.artifactDeps, actor, f.org.id, mine.id))).toBe(
      "personal_agent.file_audience",
    );
    // Opened from #general by a later run, its own file made for Bruno alone stays closed.
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o resumo?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: general.runId, agentId: w.dot.id });
    const fromGeneral = { type: "agent" as const, agentId: w.dot.id, channelId: f.general.id, runId: general.runId };
    expect(await codeOf(getArtifact(f.artifactDeps, fromGeneral, f.org.id, mine.id))).not.toBe("none");
    expect(await codeOf(getArtifact(f.artifactDeps, actor, f.org.id, mine.id))).toBe("none");
  });

  test("every widening write takes the audience lock (a promotion, a role's grant, a restored file)", async () => {
    f = await setup();
    const w = await world();
    const sharedLocks = (tx: Parameters<Parameters<typeof f.db.transaction>[0]>[0]) =>
      tx
        .execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and mode = 'ShareLock'
          and pid = pg_backend_pid()`)
        .then((r) => rowsOf<{ n: number }>(r)[0]?.n ?? 0);
    const [role] = await f.db.insert(schema.orgRoles).values({ orgId: f.org.id, name: "Ops" }).returning();
    if (!role) throw new Error("no role");
    const promoted = await f.db.transaction(async (tx) => {
      await tx
        .update(schema.organizationMembers)
        .set({ role: "owner" })
        .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, w.dora.id)));
      return sharedLocks(tx);
    });
    const granted = await f.db.transaction(async (tx) => {
      await tx
        .update(schema.orgRoles)
        .set({ permissions: ["administrator"] })
        .where(eq(schema.orgRoles.id, role.id));
      return sharedLocks(tx);
    });
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: "Velho",
      channelId: w.finance.id,
      content: { kind: "document", markdown: "# velho" },
    });
    const restored = await f.db.transaction(async (tx) => {
      await tx.update(schema.artifacts).set({ deletedAt: null }).where(eq(schema.artifacts.id, file.id));
      return sharedLocks(tx);
    });
    expect([promoted, granted, restored].every((n) => n > 0)).toBe(true);
  });

  test("free time from a shared channel leaves out its owner's own events; an empty-source summary is unverifiable", async () => {
    f = await setup();
    const w = await world();
    const from = new Date(Date.UTC(2030, 0, 7, 0, 0));
    const [event] = await f.db
      .insert(schema.calendarEvents)
      .values({
        orgId: f.org.id,
        title: "Consulta médica",
        startAt: from,
        endAt: new Date(Date.UTC(2030, 0, 8, 0, 0)),
        createdByType: "person",
        createdById: w.bruno.id,
      })
      .returning();
    if (!event) throw new Error("no event");
    await f.db.insert(schema.calendarAttendees).values({
      orgId: f.org.id,
      eventId: event.id,
      attendeeType: "person",
      attendeeId: w.bruno.id,
      status: "accepted",
    });
    const bruno = [{ type: "person" as const, id: w.bruno.id }];
    const options = { durationMinutes: 60, from, days: 1, timezone: "UTC" };
    expect(
      await findFreeTime(f.db, f.org.id, bruno, { ...options, reach: { owner: w.bruno.id, channels: [] } }),
    ).toEqual([]);
    expect(
      (await findFreeTime(f.db, f.org.id, bruno, { ...options, reach: { owner: null, channels: [] } })).length,
    ).toBeGreaterThan(0);
    const [summary] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "thread_summary",
        scopeType: "thread",
        scopeId: crypto.randomUUID(),
        title: "Resumo",
        content: "sem fontes",
        channelIds: [w.finance.id],
        createdByKind: "agent",
        createdById: w.dot.id,
      })
      .returning();
    expect(await sealedItemIds(f.db, f.org.id, [summary?.id as string])).toEqual(new Set([summary?.id as string]));
  });

  test("say_now refused because the audience widened ends the run, final", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const said = await use([createSayNowToolSource({})], ctx, "say_now", { text: "Vou olhar o #finance agora." });
    expect(said.data?.code).toBe("personal_agent.audience_changed");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    expect(["canceled", "failed"] as string[]).toContain(run?.status ?? "");
    expect(runErrorDetail(run?.error)?.errorCode).toBe("run.personal_audience_changed");
  });
});

describe("round 4: one chokepoint for every held write (ADR 0283 phase 2)", () => {
  /** A shared agent, Scout, at work in #finance for Bruno, held to #finance's audience as if it took in Dot's words. */
  async function heldScout(w: Awaited<ReturnType<typeof world>>) {
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    // Only a personal agent's run is held (twelfth round): Scout is Bruno's own.
    await ownedBy(s.id, w.bruno.id);
    const ctx = await runOf(s.id, w.bruno.id, w.finance.id, "@scout resuma");
    const readers = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    return { s, ctx, readers };
  }
  const hold = (runId: string, audience: readonly string[]) => absorb(f.db, f.org.id, runId, { audience });
  const chat = () => [createChatToolSource({ artifacts: f.artifactDeps, relayWaitMs: 0 })];
  const runRow = async (id: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];

  test("a held run's post_message to a wider channel and send_dm to an outsider are refused at the chokepoint", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { ctx, readers } = await heldScout(w);
    // Held to #finance's readers: neither reaches anyone outside them, and nothing is written.
    const later = await runOf(ctx.agentId, w.bruno.id, w.finance.id, "@scout de novo");
    await hold(later.runId, readers);
    const posted = await use(chat(), later, "post_message", { channel: "general", text: "o orçamento fecha em 42" });
    expect(posted.isError).toBe(true);
    const dm = await use(chat(), later, "send_dm", { person: "dora", text: "o orçamento fecha em 42" });
    expect(dm.isError).toBe(true);
    // A personal agent's tools stop it before the gate: written straight to #general, its words meet the chokepoint,
    // refused for who reads there, and no row is written.
    const direct = f.db.transaction((tx) =>
      insertMessageWithRuns(
        tx,
        {
          orgId: f.org.id,
          channelId: f.general.id,
          author: { type: "agent", agentId: ctx.agentId, runId: later.runId, hop: 1 },
          body: "o orçamento fecha em segredo-131",
        },
        { startRuns: false },
      ),
    );
    expect(await codeOf(direct)).toBe("personal_agent.audience_changed");
    expect(
      (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id))).filter((m) =>
        JSON.stringify(m).includes(later.runId),
      ),
    ).toEqual([]);
    const written = await f.db.select().from(schema.messages).where(eq(schema.messages.agentRunId, later.runId));
    expect(written.filter((m) => m.body.includes("42"))).toEqual([]);
    // In #finance itself it still writes, stored with who it was checked for.
    const here = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: ctx.agentId, runId: later.runId, hop: 1 },
      body: "o orçamento fecha em 42",
    });
    expect(sorted(here.audience ?? [])).toEqual(sorted(readers));
  });

  test("the database verifies every held write itself: raw rows, a live document's change, a second write in the same transaction", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { s, ctx, readers } = await heldScout(w);
    await hold(ctx.runId, readers);
    const outcome = (p: Promise<unknown>) =>
      p.then(() => "written").catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);
    const row = (channelId: string, extra: Partial<typeof schema.messages.$inferInsert> = {}) =>
      f.db.insert(schema.messages).values({
        orgId: f.org.id,
        channelId,
        authorType: "agent",
        authorAgentId: s.id,
        agentRunId: ctx.runId,
        body: "o orçamento fecha em 42",
        ...extra,
      });
    // A raw row, no engine check at all: refused where more people read, written where they don't.
    expect(await outcome(row(f.general.id))).toContain("personal_agent.audience_changed");
    expect(await outcome(row(w.finance.id))).toBe("written");
    // A message carrying a relayed audience, with no run at all, is held too.
    expect(await outcome(row(f.general.id, { agentRunId: null, audience: readers }))).toContain(
      "personal_agent.audience_changed",
    );
    // Its later edit is verified again: Dora joined, so its words can't change there now.
    const [kept] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.agentRunId, ctx.runId), eq(schema.messages.channelId, w.finance.id)));
    if (!kept) throw new Error("no message");
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const edit = f.db.update(schema.messages).set({ body: "fecha em 43" }).where(eq(schema.messages.id, kept.id));
    expect(await outcome(edit)).toContain("personal_agent.audience_changed");
    await removeChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    // One check passed in a transaction authorizes nothing else in it: a second write to a wider place is refused.
    const twice = f.db.transaction(async (tx) => {
      await gateMessage(tx, { orgId: f.org.id, channelId: w.finance.id, runId: ctx.runId });
      await tx.insert(schema.messages).values({
        orgId: f.org.id,
        channelId: w.finance.id,
        authorType: "agent",
        authorAgentId: s.id,
        agentRunId: ctx.runId,
        body: "primeira",
      });
      await tx.insert(schema.messages).values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "agent",
        authorAgentId: s.id,
        agentRunId: ctx.runId,
        body: "segunda",
      });
    });
    expect(await outcome(twice)).toContain("personal_agent.audience_changed");
    // A held run's change to a live document everyone reads: refused.
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const change = f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: s.id,
      runId: ctx.runId,
    });
    expect(await outcome(change)).toContain("personal_agent.audience_changed");
  });

  test("held words a workspace agent is woken by never hold its run: it reads them withheld (twelfth round)", async () => {
    f = await setup();
    const w = await world();
    const readers = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: f.agent.id });
    // A relayed answer wakes @dev, a workspace agent, in #finance: the notice keeps its audience, the run takes none.
    const { runs, message } = await f.db.transaction((tx) =>
      deliverNotice(tx, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: w.finance.id,
        threadId: null,
        hop: 1,
        stretchId: null,
        notice: { kind: "agent_note", text: "o orçamento fecha em segredo-90", from: "@dot" },
        audience: readers,
      }),
    );
    expect(sorted(message.audience ?? [])).toEqual(sorted(readers));
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) {
      expect((await runRow(r.id))?.personalAudience ?? null).toBeNull();
      expect(JSON.stringify(await runMessage(f.db, f.org.id, r.id, message.id))).not.toContain("segredo-90");
    }
    // Where more people read, the same notice is refused, and nothing is written.
    const wider = f.db.transaction((tx) =>
      deliverNotice(tx, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: null,
        hop: 1,
        stretchId: null,
        notice: { kind: "agent_note", text: "o orçamento fecha em 43", from: "@dot" },
        audience: readers,
      }),
    );
    expect(await codeOf(wider)).toBe("personal_agent.audience_changed");
  });

  test("fanout reads the audience stored with the message: a relayed notice with no run included", async () => {
    f = await setup();
    const w = await world();
    const { s, readers } = await heldScout(w);
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: s.id, runId: null, hop: 1, stretchId: null },
      body: "@dora o orçamento fecha em 42",
      audience: readers,
    });
    expect(notice.agentRunId).toBeNull();
    expect(await deliveredAudience(f.db, f.org.id, notice.id)).toEqual(new Set(readers));
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const view = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.created" as const,
      channelId: w.finance.id,
      messageId: notice.id,
      agentRunId: null,
    });
    expect(view(w.dora.id)).toBeNull();
    expect(view(w.carla.id)).not.toBeNull();
    await notifyMessage({ db: f.db }, f.org.id, notice.id);
    const told = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, w.dora.id), eq(schema.notifications.orgId, f.org.id)));
    expect(told).toEqual([]);
  });

  /** The artifact deps with the blob store watched: what was put, what was deleted, and a hook after each put. */
  function watchedBlobs(afterPut?: () => Promise<void>) {
    const puts: string[] = [];
    const deletes: string[] = [];
    const base = f.artifactDeps.blobs;
    const wrap = <T extends object>(store: T): T =>
      new Proxy(store, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (typeof value !== "function") return value;
          if (prop === "put")
            return async (key: string, ...rest: unknown[]) => {
              puts.push(key);
              const out = await value.call(target, key, ...rest);
              await afterPut?.();
              return out;
            };
          if (prop === "delete")
            return async (key: string) => {
              deletes.push(key);
              return value.call(target, key);
            };
          return value.bind(target);
        },
      });
    const blobs: typeof base = {
      forOrg: async (orgId) => {
        const at = await base.forOrg(orgId);
        return { ...at, store: wrap(at.store) };
      },
      forConfig: async (orgId, id) => wrap(await base.forConfig(orgId, id)),
    };
    return { deps: { ...f.artifactDeps, blobs }, puts, deletes };
  }

  const doc = (channelId: string) => ({ title: "Resumo", channelId, content: { kind: "document", markdown: "# 42" } });

  test("a refused file stores no bytes; refused only at the final check, the bytes it stored are deleted", async () => {
    f = await setup();
    const w = await world();
    const there = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot salve");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: there.runId, agentId: w.dot.id });
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: w.finance.id, runId: there.runId };
    // Dora joins while the bytes are being stored: the check under the lock refuses, and the bytes go.
    const racing = watchedBlobs(() =>
      addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id }).then(() => undefined),
    );
    expect(await codeOf(createArtifact(racing.deps, actor, f.org.id, doc(w.finance.id)))).toBe(
      "personal_agent.file_audience",
    );
    expect(racing.puts.length).toBe(1);
    expect(racing.deletes).toEqual(racing.puts);
    // Now that she is in, it is refused before anything is stored.
    const early = watchedBlobs();
    expect(await codeOf(createArtifact(early.deps, actor, f.org.id, doc(w.finance.id)))).toBe(
      "personal_agent.file_audience",
    );
    expect(early.puts).toEqual([]);
  });

  test("a new version reads the file's sharing again under the lock, not the row it was handed", async () => {
    f = await setup();
    const w = await world();
    const alone = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "salve o resumo");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: alone.runId, agentId: w.dot.id });
    const actor = { type: "agent" as const, agentId: w.dot.id, channelId: w.withDot.id, runId: alone.runId };
    const made = await createArtifact(f.artifactDeps, actor, f.org.id, doc(w.withDot.id));
    const [stale] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, made.id));
    if (!stale) throw new Error("no file");
    // Shared with everyone meanwhile: the row the caller holds still says its conversation alone.
    await f.db.update(schema.artifacts).set({ share: "everyone" }).where(eq(schema.artifacts.id, made.id));
    const watched = watchedBlobs();
    const stored = { body: new TextEncoder().encode("# 43"), contentType: "text/markdown" };
    expect(await codeOf(insertVersion(watched.deps, actor, f.org.id, stale, { stored, excerpt: "43" }))).toBe(
      "personal_agent.file_audience",
    );
    expect(watched.deletes).toEqual(watched.puts);
    const [after] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, made.id));
    expect(after?.currentVersion).toBe(stale.currentVersion);
  });

  test("no shared judge reads a held run's words: a note's reply goes back without one", async () => {
    f = await setup();
    const w = await world();
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    const asking = await runOf(s.id, w.bruno.id, w.finance.id, "peça ao dot");
    const told = await use([createAskAgentToolSource()], asking, "tell_agent", {
      agent: "dot",
      message: "confira o #finance",
    });
    expect(told.isError).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: w.dot.id });
    const asked: string[] = [];
    const judge = {
      name: "spy",
      ask: async (request: unknown) => {
        asked.push(JSON.stringify(request));
        return {};
      },
    };
    const [target] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, row.targetRunId));
    if (!target) throw new Error("no run");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: target.channelId,
      author: { type: "agent", agentId: w.dot.id, runId: target.id, hop: target.hop },
      body: "o segredo do #finance é 42",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", replyMessageId: said.id })
      .where(eq(schema.agentRuns.id, target.id));
    await onConsultedRunFinished({ db: f.db, pubsub: f.pubsub, judge: judge as never }, target, "done");
    expect(asked.filter((a) => a.includes("segredo"))).toEqual([]);
  });
});

describe("round 5: held words enter what an AI reads through one door (ADR 0283 §13)", () => {
  const scout = () =>
    createAgent(f.db, f.owner.id, f.org.id, { name: "Scout", handle: "scout", credentialId: f.credential.id }, MODEL);
  const runRow = async (id: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);

  test("a team agents' DM: held words reach a run there through history, search and expand only where they fit", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const s = await scout();
    // Scout asks Dev from #general for Bruno: Dev's run answers for #general.
    const asking = await runOf(s.id, w.bruno.id, f.general.id, "pergunte ao dev");
    expect(
      (await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dev", question: "o orçamento?" }))
        .isError,
    ).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    // Earlier, a run of Scout's held to #finance's audience wrote there for Bruno.
    const earlier = await runOf(s.id, w.bruno.id, w.finance.id, "@scout resuma");
    await absorb(f.db, f.org.id, earlier.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const secret = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "agent", agentId: s.id, runId: earlier.runId, hop: 1 },
      body: "o segredo do #finance é 42",
    });
    await indexSource(f.context, { orgId: f.org.id, kind: "message", sourceId: secret.id });
    const target = await runRow(row.targetRunId);
    if (!target) throw new Error("no run");
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: target.id,
      channelId: target.channelId,
      threadRootId: target.threadRootId,
      triggerMessageId: target.triggerMessageId,
    };
    const history = JSON.stringify(await buildRunContext(f.db, target, f.agent, { maxMessages: 30 }));
    expect(history).not.toContain("segredo");
    expect((await use(contextTools(), ctx, "expand", { item_id: secret.id })).content).not.toContain("segredo");
    expect((await use(contextTools(), ctx, "search_context", { query: "segredo finance" })).content).not.toContain(
      "segredo",
    );
    // Nothing was admitted, so nothing was kept.
    expect((await runRow(target.id))?.personalAudience ?? null).toBeNull();
  });

  test("an inbox handed on in one batch to a workspace agent's run: it takes no audience, and reads the held words withheld", async () => {
    f = await setup();
    const w = await world();
    const everyone = await everyoneIn(f.general.id);
    const held = (extra: string, body: string) =>
      insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
        body,
        audience: [...everyone, extra],
      });
    const first = await held("someone-else", "primeira");
    const second = await held("another-one", "segunda");
    const from = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev olha isso");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", pendingMessageIds: [first.id, second.id] })
      .where(eq(schema.agentRuns.id, from.runId));
    const source = await runRow(from.runId);
    if (!source) throw new Error("no run");
    const out = await handOnMessages(f.db, f.pubsub, source, [first.id, second.id]);
    if (!out) throw new Error("nothing handed on");
    // Only a personal agent's run is held (twelfth round): this one takes none, and reads neither message's words.
    expect((await runRow(out.runId))?.personalAudience ?? null).toBeNull();
    for (const m of [first, second]) expect((await runMessage(f.db, f.org.id, out.runId, m.id))?.body ?? "").toBe("");
  });

  test("a mission's notice that starts a run: the run keeps its audience (the run-taint trigger)", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const readers = await everyoneIn(w.finance.id);
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "relatório da missão",
      audience: readers,
    });
    const { run } = await f.db.transaction((tx) => enqueueRunJob(tx, { ...notice, stretchId: null }, f.agent.id));
    if (!run) throw new Error("no run");
    expect(sorted((await runRow(run.id))?.personalAudience ?? [])).toEqual(sorted(readers));
  });

  test("the catch-up triage's judge reads no held words", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev quanto fecha?");
    const row = await runRow(run.runId);
    const trigger = row ? await getMessage(f.db, f.org.id, row.triggerMessageId) : null;
    if (!row || !trigger) throw new Error("no run");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "fecha em 42 segundo o dot",
      audience: await everyoneIn(f.general.id),
    });
    await say(w.bruno.id, f.general.id, "acho que fecha em 40");
    const snapshot = JSON.stringify(await triageSnapshot(f.db, row, trigger, "Dev", 0));
    expect(snapshot).toContain("fecha em 40");
    expect(snapshot).not.toContain("segundo o dot");
  });

  test("a held run editing a row that doesn't name it is verified as that run (`asEditingRun`)", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { ctx } = await (async () => {
      const s = await scout();
      await ownedBy(s.id, w.bruno.id);
      return { ctx: await runOf(s.id, w.bruno.id, w.finance.id, "@scout resuma") };
    })();
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const post = await say(f.owner.id, f.general.id, "relatório do dia");
    const edit = (tx: Parameters<Parameters<typeof f.db.transaction>[0]>[0]) =>
      tx
        .update(schema.messages)
        .set({ body: "relatório do dia\n\nfecha em 42" })
        .where(eq(schema.messages.id, post.id));
    const outcome = (p: Promise<unknown>) =>
      p.then(() => "written").catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);
    expect(await outcome(f.db.transaction((tx) => asEditingRun(tx, ctx.runId, () => edit(tx))))).toContain(
      "personal_agent.audience_changed",
    );
  });

  test("a task list is filtered by reach before its limit", async () => {
    f = await setup();
    const w = await world();
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    for (let i = 0; i < 3; i += 1)
      await createIssue({ db: f.db }, brunoP, f.org.id, { title: `Fora ${i}`, channelId: w.finance.id });
    const mine = await createIssue({ db: f.db }, brunoP, f.org.id, { title: "No geral" });
    await f.db
      .update(schema.issues)
      .set({ updatedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(schema.issues.id, mine.id));
    const general = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot tarefas?");
    const listed = await listIssues(
      f.db,
      { type: "agent", agentId: w.dot.id, channelId: f.general.id, runId: general.runId },
      f.org.id,
      { limit: 1 },
    );
    expect(listed.map((t) => t.id)).toEqual([mine.id]);
  });

  test("the database's reader functions are the engine's reader SQL, rendered", async () => {
    f = await setup();
    const dialect = (f.db as unknown as { dialect: { sqlToQuery(q: unknown): { sql: string; params: unknown[] } } })
      .dialect;
    const render = (q: ReturnType<typeof channelReadersFunctionSql>) => dialect.sqlToQuery(q.inlineParams()).sql.trim();
    const rows = rowsOf<{ name: string; src: string }>(
      await f.db.execute(sql`select proname as name, prosrc as src from pg_proc
        where proname in ('personal_channel_readers', 'personal_file_readers')`),
    );
    const body = (name: string) => rows.find((r) => r.name === name)?.src.trim();
    expect(body("personal_channel_readers")).toBe(render(channelReadersFunctionSql()));
    expect(body("personal_file_readers")).toBe(render(fileReadersFunctionSql()));
  });

  test("a workspace agent's run is never held: absorbing takes nothing in, and holding it directly fails (twelfth round)", async () => {
    f = await setup();
    const w = await world();
    const s = await scout();
    const ctx = await runOf(s.id, w.bruno.id, w.finance.id, "@scout resuma");
    // Every path that hands a run held words absorbs through `run_absorb`: nothing for a workspace agent's run.
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    expect((await runRow(ctx.runId))?.personalAudience ?? null).toBeNull();
    // And the database refuses one written any other way.
    const direct = f.db
      .update(schema.agentRuns)
      .set({ personalAudience: [w.bruno.id], personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    expect(
      await direct.then(() => "written").catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message}`),
    ).toContain("personal_agent.workspace_run_held");
    // A held asker's question or note to it is refused, with the way to ask again.
    const dot = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pergunta ao scout");
    await absorb(f.db, f.org.id, dot.runId, { audience: [w.bruno.id], reached: true });
    for (const [name, input] of [
      ["ask_agent", { agent: "scout", question: "o segredo?" }],
      ["tell_agent", { agent: "scout", message: "o segredo é 42" }],
    ] as const) {
      const out = await use([createAskAgentToolSource()], dot, name, input);
      expect([name, out.data?.code]).toEqual([name, "personal_agent.workspace_refused"]);
      expect(out.content).toContain("Ask again where everyone can see it");
    }
  });

  test("provenance has one door: messages, adopted inboxes and continued runs all absorb through `run_absorb`", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const everyone = await everyoneIn(f.general.id);
    const finance = await everyoneIn(w.finance.id);
    const held = (channelId: string, audience: string[]) =>
      insertMessage(f.db, {
        orgId: f.org.id,
        channelId,
        author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
        body: "nota",
        audience,
      });
    const a = await held(f.general.id, everyone);
    const b = await held(w.finance.id, finance);
    const c = await held(w.finance.id, finance);
    const reader = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev leia");
    // Messages read: one statement for several, the people in all of them.
    await absorbMessages(f.db, f.org.id, reader.runId, [a.id, b.id]);
    expect(sorted((await runRow(reader.runId))?.personalAudience ?? [])).toEqual(sorted(finance));
    // A message joining its inbox, by a plain update: the trigger absorbs it the same way.
    const other = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev outra");
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [c.id] })
      .where(eq(schema.agentRuns.id, other.runId));
    expect(sorted((await runRow(other.runId))?.personalAudience ?? [])).toEqual(sorted(finance));
    // A run going on from another carries what it carried.
    const next = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev continue");
    await absorbRun(f.db, f.org.id, other.runId, next.runId);
    expect(sorted((await runRow(next.runId))?.personalAudience ?? [])).toEqual(sorted(finance));
    expect(everyone.length).toBeGreaterThan(finance.length);
    // Nothing in the engine writes a run's provenance but `provenance.ts`.
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const writers = walk(join(import.meta.dir, "..", "src")).filter(
      (p) =>
        !p.endsWith("provenance.ts") && /personal_audience\s*=(?!=)|personalAudience\s*:/.test(readFileSync(p, "utf8")),
    );
    expect(writers).toEqual([]);
  });
});

describe("round 6: held words are stored out of band, read through two doors (ADR 0283 §5, §13)", () => {
  const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);
  const runRow = async (id: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  /** Dot's reply in #finance, held to its readers: its words are "segredo-42". */
  async function heldReply(w: Awaited<ReturnType<typeof world>>) {
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: ctx.runId, hop: 1 },
      body: "o segredo-42 do orçamento",
      meta: { card: { title: "o segredo-42 em detalhe", kind: "summary" } },
    });
    return { ctx, reply };
  }

  test("a held message keeps no words in `messages`: people who read its conversation get them, nothing else does", async () => {
    f = await setup();
    const w = await world();
    const { reply } = await heldReply(w);
    const stored = await getMessage(f.db, f.org.id, reply.id);
    expect(stored?.body).toBe("");
    expect(JSON.stringify(stored?.meta)).not.toContain("segredo-42");
    expect(stored?.audience).not.toBeNull();
    const listed = await listMessages(f.db, w.carla.id, f.org.id, w.finance.id);
    const shown = listed.find((m) => m.id === reply.id);
    expect(shown?.body).toBe("o segredo-42 do orçamento");
    // Its owner sees its cards whole (another person sees a personal agent's reply without them).
    const own = (await listMessages(f.db, w.bruno.id, f.org.id, w.finance.id)).find((m) => m.id === reply.id);
    expect(JSON.stringify(own?.meta)).toContain("segredo-42");
  });

  test("default readers see the placeholder: summaries and reflection, thread assessment, search, learning", async () => {
    f = await setup();
    const w = await world();
    const root = await say(w.bruno.id, w.finance.id, "como fecha o mês?");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot responde");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      threadId: root.id,
      author: { type: "agent", agentId: w.dot.id, runId: ctx.runId, hop: 1 },
      body: "fecha com o segredo-42",
    });
    // Summaries and reflection read the thread through `loadThread`.
    expect(JSON.stringify(await loadThread(f.db, f.org.id, root.id))).not.toContain("segredo-42");
    // The assessment's model call.
    await assessThread(f.context, { orgId: f.org.id, threadRootId: root.id, messageId: held.id }).catch(() => null);
    expect(JSON.stringify(f.provider.calls)).not.toContain("segredo-42");
    // Search and embeddings index the row.
    await indexSource(f.context, { orgId: f.org.id, kind: "message", sourceId: held.id });
    const docs = await f.db.select().from(schema.searchDocuments);
    expect(JSON.stringify(docs)).not.toContain("segredo-42");
    // Learning refuses a held run (reached: fifteenth round), queued or running.
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    expect((await learnRun(f.context, { orgId: f.org.id, runId: ctx.runId })).skipped).toBe("learning_off");
    expect(JSON.stringify(f.provider.calls)).not.toContain("segredo-42");
  });

  test("a held run's message always keeps its effective audience: never null, never wider than the run's", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot");
    const readers = await everyoneIn(w.finance.id);
    await absorb(f.db, f.org.id, ctx.runId, { audience: readers, reached: true });
    const [raw] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: w.finance.id,
        authorType: "agent",
        authorAgentId: w.dot.id,
        agentRunId: ctx.runId,
        body: "sem audiência",
      })
      .returning();
    expect(sorted(raw?.audience ?? [])).toEqual(sorted(readers));
    expect(raw?.body).toBe("");
  });

  test("a file any held run wrote into, live changes and compacted ones included: one door for every agent", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    // A held run changed it (written before its audience narrowed, as the database saw it then).
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: writer.runId,
    });
    await absorb(f.db, f.org.id, writer.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    // A shared agent's run in #general: everyone there reads where it answers, more than that run's audience.
    const shared = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev o plano?");
    const sharedActor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id, runId: shared.runId };
    expect(await codeOf(getArtifact(f.artifactDeps, sharedActor, f.org.id, file.id))).not.toBe("none");
    // Compacted, the change rows go; the run stays the document's producer.
    await f.db
      .update(schema.liveDocs)
      .set({ headSeq: 1, compactedSeq: 0 })
      .where(eq(schema.liveDocs.artifactId, file.id));
    const { writeCompacted } = await import("../src/live/store");
    expect(
      await writeCompacted(f.db, f.org.id, file.id, {
        from: 0,
        seq: 1,
        state: new Uint8Array(),
        preview: null,
        at: new Date(),
      }),
    ).toBe(true);
    expect(
      await f.db.select().from(schema.liveDocUpdates).where(eq(schema.liveDocUpdates.artifactId, file.id)),
    ).toEqual([]);
    expect(await codeOf(getArtifact(f.artifactDeps, sharedActor, f.org.id, file.id))).not.toBe("none");
    // In #finance, where everyone is in that audience, it reads it and keeps that audience.
    const there = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev o plano?");
    expect(await admitFile(f.db, f.org.id, there.runId, file.id)).toBe(true);
    expect(sorted((await runRow(there.runId))?.personalAudience ?? [])).toEqual(sorted(await everyoneIn(w.finance.id)));
  });

  test("a memory made from a held run's steps reaches only a run it fits", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const producer = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot");
    await absorb(f.db, f.org.id, producer.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const item = { id: crypto.randomUUID(), kind: "how_to", sourceIds: [producer.runId], channelIds: [] };
    const general = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev");
    expect((await admitHeldItems(f.db, f.org.id, general.runId, [item])).has(item.id)).toBe(false);
    const there = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    expect((await admitHeldItems(f.db, f.org.id, there.runId, [item])).has(item.id)).toBe(true);
  });
});

describe("round 7 (ADR 0283 §13)", () => {
  const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);
  const runRow = async (id: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  const outcome = (p: Promise<unknown>) =>
    p.then(() => "written").catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);

  test("a held message's row keeps only allowlisted structure: ids, enums, counters and flags", async () => {
    f = await setup();
    const w = await world();
    // A file that exists: a message's attachments must (the privacy gaps' `filesLive`).
    const fileId = (
      await createArtifact(f.artifactDeps, { type: "person", userId: w.bruno.id }, f.org.id, {
        title: "segredo.pdf",
        channelId: w.finance.id,
        content: { kind: "document", markdown: "x" },
      })
    ).id;
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "Segredo",
      audience: await everyoneIn(w.finance.id),
      meta: {
        card: { title: "Segredo", kind: "summary" },
        artifacts: [{ id: fileId, title: "segredo.pdf", version: 2 }],
        link: "https://example.com/segredo",
        tool: { args: { query: "segredo" } },
        notice: { kind: "agent_note", text: "segredo", refs: { runId: fileId } },
        readOutside: true,
      },
    });
    const stored = await getMessage(f.db, f.org.id, held.id);
    expect(stored?.meta).toEqual({
      artifacts: [{ id: fileId, version: 2 }],
      notice: { kind: "agent_note", refs: { runId: fileId } },
      readOutside: true,
    });
    expect(JSON.stringify(stored).toLowerCase()).not.toContain("segredo");
  });

  test("a shared agent's file search returns no title or excerpt of a file a held run wrote into, unless it fits", async () => {
    f = await setup();
    const w = await world();
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Plano trimestral",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano trimestral" },
    });
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: writer.runId,
    });
    await absorb(f.db, f.org.id, writer.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const shared = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev plano?");
    const found = await use(contextTools(), shared, "search_context", { query: "plano trimestral" });
    expect(found.content).not.toContain(file.id);
  });

  test("a message queued before it was extended with held words is absorbed as it reads now", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const post = await say(f.owner.id, w.finance.id, "relatório");
    const reader = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [post.id] })
      .where(eq(schema.agentRuns.id, reader.runId));
    expect((await runRow(reader.runId))?.personalAudience ?? null).toBeNull();
    const writer = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot");
    const finance = await everyoneIn(w.finance.id);
    await absorb(f.db, f.org.id, writer.runId, { audience: finance, reached: true });
    await f.db.transaction((tx) =>
      asEditingRun(tx, writer.runId, () =>
        tx.update(schema.messages).set({ body: "relatório\n\nsegredo" }).where(eq(schema.messages.id, post.id)),
      ),
    );
    const current = await getMessage(f.db, f.org.id, post.id);
    if (!current) throw new Error("no message");
    const [read] = await readAsRun(f.db, f.org.id, reader.runId, [current]);
    expect(read?.body).toContain("segredo");
    expect(sorted((await runRow(reader.runId))?.personalAudience ?? [])).toEqual(sorted(finance));
  });

  test("a stored audience is never removed nor widened", async () => {
    f = await setup();
    const w = await world();
    const readers = await everyoneIn(w.finance.id);
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "segredo",
      audience: readers,
    });
    const set = (audience: string[] | null) =>
      f.db.update(schema.messages).set({ audience }).where(eq(schema.messages.id, held.id));
    expect(await outcome(set(null))).toContain("personal_agent.audience_kept");
    expect(await outcome(set([...readers, w.dora.id]))).toContain("personal_agent.audience_kept");
    const [kept] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, held.id));
    expect(kept?.audience).toEqual(readers);
  });
});

describe("round 8 (ADR 0283 §13)", () => {
  const everyoneIn = (channelId: string) => audienceOfAnchors(f.db, f.org.id, [channelId]);

  test("a held run's tool that would write its words elsewhere is refused with a typed error; reading still works", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await absorb(f.db, f.org.id, ctx.runId, { audience: await everyoneIn(w.finance.id), reached: true });
    const issues: ToolSource = {
      name: "issues",
      tools: async () => [
        {
          name: "create_issue",
          description: "Creates an issue.",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
          scope: "",
          execute: async () => ({ content: "created" }),
        },
      ],
    };
    const status = await use([issues], ctx, "create_issue", { title: "o segredo do mês" });
    expect(status.isError).toBe(true);
    expect(status.data?.code).toBe("personal_agent.tool_refused");
    const read = await use(contextTools(), ctx, "read_conversation", {});
    expect(read.data?.code).not.toBe("personal_agent.tool_refused");
  });

  test("another run's work brief leaves out a work a held run is part of", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const held = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev trabalhe");
    const anchor = await say(w.bruno.id, w.finance.id, "trabalho");
    const [work] = await f.db
      .insert(schema.agentWorks)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: w.finance.id,
        anchorMessageId: anchor.id,
        ownThread: false,
        title: "segredo-55 do trimestre",
        status: "live",
        how: "auto",
        lastUpdateAt: new Date(),
      })
      .returning();
    await f.db
      .update(schema.agentRuns)
      .set({ workId: work?.id, personalAudience: await everyoneIn(w.finance.id), personalReached: true })
      .where(eq(schema.agentRuns.id, held.runId));
    const other = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev e aí?");
    const run = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, other.runId)))[0];
    if (!run) throw new Error("no run");
    const { workBrief } = await import("../src/works");
    expect(JSON.stringify(await workBrief(f.db, run))).not.toContain("segredo-55");
  });

  test("a held row's meta keeps allowlisted paths with known values only: no free branch, no free leaf", async () => {
    f = await setup();
    const w = await world();
    const runId = crypto.randomUUID();
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "x",
      audience: await everyoneIn(w.finance.id),
      meta: {
        tool: { args: { reason: "cliente-reservado" } },
        items: [{ id: runId, label: "cliente-reservado" }],
        notice: { kind: "cliente-reservado", refs: { runId, status: "cliente-reservado", note: "cliente-reservado" } },
        workEnd: { id: runId, status: "done" },
      },
    });
    const stored = await getMessage(f.db, f.org.id, held.id);
    expect(stored?.meta).toEqual({ notice: { refs: { runId } }, workEnd: { id: runId, status: "done" } });
    expect(JSON.stringify(stored)).not.toContain("cliente-reservado");
  });
});

describe("round 9 and 10 (ADR 0283 §13): owner-only sinks", () => {
  const invoke = async (sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown>) =>
    gateway(...sources).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  const refusedCode = (res: Awaited<ReturnType<typeof invoke>>) =>
    res.type === "result" ? ((res.output.data as { code?: string } | undefined)?.code ?? null) : null;
  const heldTo = (runId: string, people: string[]) =>
    f.db
      .update(schema.agentRuns)
      .set({ personalAudience: people, personalReached: true })
      .where(eq(schema.agentRuns.id, runId));

  test("a personal agent that read a private message still sets its line and asks its owner to approve", async () => {
    f = await setup();
    const w = await world();
    const { createApprovalRequestToolSource } = await import("../src/approval-requests");
    const { loadAgentStatuses } = await import("../src/agent-status");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot paga o fornecedor");
    // It read #finance (Bruno and Carla), then its owner's DM: it keeps Bruno alone.
    await heldTo(ctx.runId, [w.bruno.id]);

    const status = await invoke([createSetStatusToolSource()], ctx, "set_status", { text: "Revendo o segredo-32" });
    expect(refusedCode(status)).toBeNull();
    const [forAgents] = await loadAgentStatuses(f.db, f.org.id, new Date(), [w.dot.id]);
    expect(JSON.stringify(forAgents)).not.toContain("segredo-32");
    const [forOwner] = await loadAgentStatuses(f.db, f.org.id, new Date(), [w.dot.id], w.bruno.id);
    expect(JSON.stringify(forOwner)).toContain("segredo-32");

    const asked = await invoke([createApprovalRequestToolSource()], ctx, "request_approval", {
      summary: "Pagar o segredo-33",
      details: "Transferir R$ 10 para o fornecedor.",
      why: "Bruno pediu para pagar o fornecedor hoje; o valor e a conta estão na conversa.",
    });
    expect(asked.type).toBe("approval");
  });

  test("not available after reading restricted content: reminders and background work", async () => {
    f = await setup();
    const w = await world();
    const { createScheduleToolSource } = await import("../src/schedule-tools");
    const { createWorkToolSource } = await import("../src/work-tools");
    const schedule = createScheduleToolSource({ pubsub: f.pubsub, context: f.context });
    // Even in its owner's own DM, for its owner.
    const inDm = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot me lembra amanhã às 9h");
    await heldTo(inDm.runId, [w.bruno.id]);
    const reminder = await invoke([schedule], inDm, "schedule_reminder", {
      when: "amanhã às 9h",
      message: "segredo-31",
    });
    expect(refusedCode(reminder)).toBe("personal_agent.tool_refused");
    expect(await f.db.select().from(schema.routines).where(eq(schema.routines.agentId, w.dot.id))).toEqual([]);
    for (const [name, input] of [
      ["work_in_background", { title: "segredo-34", say: "Vou levantar." }],
      ["post_update", { text: "Metade do segredo-34 lida." }],
    ] as const) {
      expect(refusedCode(await invoke([createWorkToolSource({})], inDm, name, input))).toBe(
        "personal_agent.tool_refused",
      );
    }
    expect(await f.db.select().from(schema.agentWorks)).toEqual([]);
  });
});

describe("round 10 (ADR 0283 §13)", () => {
  test("a personal agent's routines are its owner's alone: an admin reads none of them in Routines, Calendar or the audit", async () => {
    f = await setup();
    const w = await world();
    const { listRoutines } = await import("../src/routines");
    const { calendarRange } = await import("../src/calendar");
    const { listAudit } = await import("../src/agent-audit");
    const { recordAudit } = await import("../src/audit");
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        name: "Conferir o segredo-41",
        prompt: "Some o segredo-41 do mês.",
        target: { type: "dm" },
        triggerType: "schedule",
        cron: "0 9 * * *",
        timezone: "UTC",
        access: "act",
        nextRunAt: new Date(Date.now() + 3600_000),
        createdByUserId: w.bruno.id,
      })
      .returning();
    if (!routine) throw new Error("no routine");
    await recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "person", id: w.bruno.id },
      action: "routine.updated",
      target: { type: "routine", id: routine.id },
      details: { before: { name: "Velho" }, after: { name: routine.name, prompt: routine.prompt } },
    });
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 3 * 86_400_000).toISOString();
    // The workspace's owner is an admin: who manages every agent.
    const admin = f.owner.id;
    expect(JSON.stringify(await listRoutines(f.db, admin, f.org.id))).not.toContain("segredo-41");
    expect(JSON.stringify(await calendarRange({ db: f.db }, admin, f.org.id, from, to))).not.toContain("segredo-41");
    expect(JSON.stringify(await listAudit(f.db, admin, f.org.id))).not.toContain("segredo-41");
    // Its owner reads them.
    expect(JSON.stringify(await listRoutines(f.db, w.bruno.id, f.org.id))).toContain("segredo-41");
    expect(JSON.stringify(await calendarRange({ db: f.db }, w.bruno.id, f.org.id, from, to))).toContain("segredo-41");
  });

  /** A pending approval a run asked, its title the run's words. */
  async function approvalOf(run: ToolContext, title: string) {
    const [row] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: run.agentId,
        channelId: run.channelId,
        threadRootId: run.threadRootId,
        runId: run.runId,
        toolUseId: `tu_${crypto.randomUUID()}`,
        tool: "request_approval",
        scope: "",
        params: { summary: title, amount: title },
        actionHash: crypto.randomUUID(),
        title,
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!row) throw new Error("no approval");
    return row;
  }

  test("a sibling's held approval reaches another run of the agent by its id and state only", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { heldHere } = await import("../src/run-inbox");
    const asking = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev paga");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "waiting_approval", personalAudience: [w.bruno.id], personalReached: true })
      .where(eq(schema.agentRuns.id, asking.runId));
    const approval = await approvalOf(asking, "Pagar o segredo-51");
    const next = await runOf(f.agent.id, w.carla.id, w.finance.id, "@dev e aí?");
    await f.db
      .update(schema.agentRuns)
      .set({ threadRootId: next.threadRootId })
      .where(eq(schema.agentRuns.id, asking.runId));
    const run = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, next.runId)))[0];
    if (!run) throw new Error("no run");
    const told = await heldHere(f.db, run);
    expect(told).toContain(approval.id);
    expect(told).not.toContain("segredo-51");
  });

  test("offer_approvals tells a workspace agent in a wider channel the ids of a personal agent's held requests, never their titles", async () => {
    f = await setup();
    const w = await world();
    const { createSetupToolSource } = await import("../src/setup-tools");
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot paga");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "waiting_approval", personalAudience: [w.bruno.id], personalReached: true })
      .where(eq(schema.agentRuns.id, dots.runId));
    const approval = await approvalOf(dots, "Pagar o segredo-52");
    await f.db
      .update(schema.approvals)
      .set({
        approvers: {
          userIds: [w.bruno.id],
          label: "Bruno",
          requestedBy: w.bruno.id,
          requesterDecides: true,
          personal: true,
        },
      })
      .where(eq(schema.approvals.id, approval.id));
    // The right hand offers a person their approvals (ADR 0137).
    const { RIGHT_HAND } = await import("../src/right-hand");
    await f.db.update(schema.agents).set({ builtin: RIGHT_HAND }).where(eq(schema.agents.id, f.agent.id));
    const { forgetOrgReads } = await import("../src/cache");
    await forgetOrgReads(undefined, f.org.id);
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev o que espera por mim?");
    const tool = (await createSetupToolSource({ pubsub: f.pubsub }).tools(ctx)).find(
      (t) => t.name === "offer_approvals",
    );
    if (!tool) throw new Error("offer_approvals isn't listed");
    const out = await tool.execute({ why: "O que espera pela sua decisão." }, ctx);
    expect(out.content).toContain(approval.id);
    expect(out.content).not.toContain("segredo-52");
  });

  test("a definition is judged by its source: a mission's request_approval is refused where the owner's is allowed", async () => {
    f = await setup();
    const w = await world();
    const { createApprovalRequestToolSource } = await import("../src/approval-requests");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pede aprovação");
    await f.db
      .update(schema.agentRuns)
      .set({ personalAudience: [w.bruno.id], personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    // Listed before the owner's (as the server lists missions first): same name, no `heldReaders`.
    const missions: ToolSource = {
      name: "missions",
      tools: async () => [
        {
          name: "request_approval",
          description: "Ask a person to approve a merge.",
          inputSchema: { type: "object", properties: { action: { type: "string" } } },
          scope: "",
          execute: async () => ({ content: "approved" }),
        },
      ],
    };
    const res = await gateway(missions, createApprovalRequestToolSource()).invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "request_approval",
      input: { action: "merge" },
    });
    expect(res.type === "result" && (res.output.data as { code?: string } | undefined)?.code).toBe(
      "personal_agent.tool_refused",
    );
  });

  test("a held run's tool calls leave admins' audit its tool and outcome, never its words, a failure's either", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { recordToolCall, listAudit } = await import("../src/agent-audit");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await f.db
      .update(schema.agentRuns)
      .set({ personalAudience: [w.bruno.id, w.carla.id], personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    for (const outcome of ["done", "failed"] as const)
      await recordToolCall(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: ctx.runId,
        channelId: w.finance.id,
        authority: null,
        tool: "edit_canvas",
        kind: "internal",
        title: "Nota: segredo-61",
        input: { note: "segredo-61 do cliente" },
        outcome,
        reason: outcome === "failed" ? "Falhou com o segredo-61" : null,
        about: { type: "artifact", id: crypto.randomUUID(), title: "segredo-61" } as never,
      });
    // Stored that way: whoever reads the log (its owner, an operator) gets no word of it.
    const rows = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.runId, ctx.runId));
    expect(rows.filter((r) => r.targetId === "edit_canvas")).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain("segredo-61");
    expect(JSON.stringify((await listAudit(f.db, f.owner.id, f.org.id, { kind: "tool" })).rows)).not.toContain(
      "segredo-61",
    );
  });

  test("a held run looks at its browser tabs but opens none: the address it would send is its own choice", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await f.db
      .update(schema.agentRuns)
      .set({ personalAudience: [w.bruno.id, w.carla.id], personalReached: true })
      .where(eq(schema.agentRuns.id, ctx.runId));
    const browserSource: ToolSource = {
      name: "browser",
      tools: async () => [
        {
          name: "browser_tabs",
          description: "Tabs.",
          inputSchema: {
            type: "object",
            properties: { action: { type: "string" }, url: { type: "string" } },
            required: ["action"],
          },
          scope: "",
          execute: async () => ({ content: "t1" }),
        },
      ],
    };
    const call = (input: Record<string, unknown>) =>
      gateway(browserSource).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name: "browser_tabs", input });
    const code = (res: Awaited<ReturnType<typeof call>>) =>
      res.type === "result" ? (res.output.data as { code?: string } | undefined)?.code : undefined;
    expect(code(await call({ action: "list" }))).not.toBe("personal_agent.tool_refused");
    expect(code(await call({ action: "open", url: "https://x.example/?q=segredo" }))).toBe(
      "personal_agent.tool_refused",
    );
  });
});

describe("round 11 (ADR 0283 §13)", () => {
  const holdRun = (runId: string, people: string[]) =>
    f.db
      .update(schema.agentRuns)
      .set({ personalAudience: people, personalReached: true })
      .where(eq(schema.agentRuns.id, runId));

  /** A consultation `asker` made of Dot, answered by `target`. */
  async function consultation(
    asker: ToolContext,
    targetAgentId: string,
    targetRunId: string | null,
    answer: string | null,
  ) {
    const [row] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        askerRunId: asker.runId,
        askerAgentId: asker.agentId,
        targetAgentId,
        targetRunId,
        channelId: asker.channelId,
        messageId: asker.triggerMessageId,
        waitId: crypto.randomUUID(),
        question: "Qual é o segredo-91?",
        answer,
        status: answer ? "answered" : "open",
        answeredAt: answer ? new Date() : null,
        chain: [asker.agentId],
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!row) throw new Error("no consultation");
    return row;
  }

  test("a held run's question and its held answer reach later runs only as admitted, and people only in their audience", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { handOffsFrom, consultationsIn } = await import("../src/consultations");
    const asking = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev pergunta ao Dot");
    await holdRun(asking.runId, [w.bruno.id]);
    const answering = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    await holdRun(answering.runId, [w.bruno.id]);
    await consultation(asking, w.dot.id, answering.runId, "O segredo-92 é 42.");
    // A later run of the agent here: #finance is read by Bruno and Carla, wider than either.
    const later = await runOf(f.agent.id, w.carla.id, w.finance.id, "@dev e aí?");
    const run = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, later.runId)))[0];
    if (!run) throw new Error("no run");
    const told = await handOffsFrom(f.db, { ...run, threadRootId: asking.threadRootId, replyInThread: false });
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).not.toContain("segredo-9");
    // People: Carla reads the conversation, not the held question nor answer; Bruno, in both audiences, reads them.
    expect(JSON.stringify(await consultationsIn(f.db, f.org.id, w.finance.id, w.carla.id))).not.toContain("segredo-9");
    const bruno = JSON.stringify(await consultationsIn(f.db, f.org.id, w.finance.id, w.bruno.id));
    expect(bruno).toContain("segredo-91");
  });

  test("a held run's tool steps: a refused call keeps no input; others read each step's shape only, live and in the run", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { getRun } = await import("../src/management");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await holdRun(ctx.runId, [w.bruno.id, w.carla.id]);
    const issues: ToolSource = {
      name: "issues",
      tools: async () => [
        {
          name: "create_issue",
          description: "Creates an issue.",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
          scope: "",
          execute: async () => ({ content: "ok" }),
        },
      ],
    };
    await gateway(issues).invoke(ctx, { toolUseId: "tu_1", name: "create_issue", input: { title: "segredo-93" } });
    const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, ctx.runId));
    expect(steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(steps)).not.toContain("segredo-93");
    // A call it may make keeps its input for the run: its owner reads it whole; an admin reads no step of it.
    await use(contextTools(), ctx, "read_conversation", { query: "segredo-94" });
    expect(await codeOf(getRun(f.db, f.owner.id, f.org.id, ctx.runId))).not.toBe("none");
    const owner = await getRun(f.db, w.bruno.id, f.org.id, ctx.runId);
    expect(owner.steps.some((s) => s.data.name === "read_conversation")).toBe(true);
    // Outside its audience a step keeps its shape (`heldStepsFor`).
    const { heldStepsFor } = await import("../src/personal-agents/held-steps");
    expect(JSON.stringify(heldStepsFor(owner.steps, [w.carla.id], w.bruno.id))).not.toContain("segredo-94");
    // Live: the tool's detail reaches only its audience.
    const project = await channelActivityForViewers(f.db, f.org.id, {
      type: "agent.tool",
      channelId: w.finance.id,
      runId: ctx.runId,
      agentId: f.agent.id,
      tool: "read_conversation",
      toolUseId: "tu_2",
      detail: "segredo-95",
    } as never);
    expect(JSON.stringify(project(f.owner.id))).not.toContain("segredo-95");
    expect(JSON.stringify(project(w.bruno.id))).toContain("segredo-95");
  });

  test("a held run never goes to the background, by the server's move or a hand-off from a held asker", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { moveToBackground, handOverWork } = await import("../src/works");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev levanta tudo");
    await holdRun(ctx.runId, [w.bruno.id, w.carla.id]);
    expect(
      await moveToBackground({ db: f.db }, ctx.runId, { how: "auto", title: "segredo-96", say: "", nextUpdateMin: 10 }),
    ).toBeNull();
    // Dot answers a held asker: no work, no card with the question's words.
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    const c = await consultation(ctx, w.dot.id, dots.runId, null);
    await f.db
      .update(schema.agentRuns)
      .set({ triggerMessageId: c.messageId })
      .where(eq(schema.agentRuns.id, dots.runId));
    expect(await handOverWork({ db: f.db }, c.id, {})).toBeNull();
    expect(await f.db.select().from(schema.agentWorks)).toEqual([]);
  });

  test("an action approved before its run was held runs only if the held policy lets it, right before it's claimed", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { actionHash } = await import("../src/tools/gateway");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    const issues: ToolSource = {
      name: "issues",
      tools: async () => [
        {
          name: "create_issue",
          description: "Creates an issue.",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
          scope: "",
          execute: async () => ({ content: "created" }),
        },
      ],
    };
    const params = { title: "segredo-97" };
    const [approval] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: w.finance.id,
        threadRootId: ctx.threadRootId,
        runId: ctx.runId,
        toolUseId: "tu_a",
        tool: "create_issue",
        scope: "",
        params,
        actionHash: actionHash({ tool: "create_issue", scope: "", connectionId: null, params }),
        title: "Criar",
        status: "approved",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!approval) throw new Error("no approval");
    await holdRun(ctx.runId, [w.bruno.id, w.carla.id]);
    const out = await gateway(issues).executeApproved(ctx, approval as never);
    expect(out.content).toBe(BOUNDED_TOOL_REFUSAL);
    const [after] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, approval.id));
    expect(after?.executedAt).toBeNull();
  });

  test("a personal agent's routine is named to its owner alone: vault uses, another agent's owners, its moved audits", async () => {
    f = await setup();
    const w = await world();
    const { listUses } = await import("../src/vault/uses");
    const { notifyAgentUnreached } = await import("../src/notification-producers");
    const { listAudit } = await import("../src/agent-audit");
    const { recordAudit } = await import("../src/audit");
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        name: "Rotina segredo-98",
        prompt: "x",
        target: { type: "dm" },
        triggerType: "schedule",
        access: "act",
        createdByUserId: w.bruno.id,
      })
      .returning();
    if (!routine) throw new Error("no routine");
    const [item] = await f.db
      .insert(schema.vaultItems)
      .values({ orgId: f.org.id, kind: "password", ownerUserId: f.owner.id, title: "Banco" })
      .returning();
    if (!item) throw new Error("no item");
    await f.db
      .insert(schema.vaultUses)
      .values({ orgId: f.org.id, itemId: item.id, action: "read", agentId: w.dot.id, routineId: routine.id });
    expect(JSON.stringify(await listUses(f.db, f.org.id, item.id, f.owner.id))).not.toContain("segredo-98");
    expect(JSON.stringify(await listUses(f.db, f.org.id, item.id, w.bruno.id))).toContain("segredo-98");
    await notifyAgentUnreached(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        routineId: routine.id,
        routineName: routine.name,
        creatorUserId: w.bruno.id,
        channelId: w.withDot.id,
        firingAgentId: w.dot.id,
      },
    );
    expect(JSON.stringify(await f.db.select().from(schema.notifications))).not.toContain("segredo-98");
    // Written while it was Dot's, the row stays Bruno's after the routine moves to a workspace agent.
    await recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "person", id: w.bruno.id },
      action: "routine.updated",
      target: { type: "routine", id: routine.id },
      details: { before: { name: "x" }, after: { name: routine.name } },
    });
    await f.db.update(schema.routines).set({ agentId: f.agent.id }).where(eq(schema.routines.id, routine.id));
    expect(JSON.stringify(await listAudit(f.db, f.owner.id, f.org.id))).not.toContain("segredo-98");
  });

  test("every audit row a held run writes keeps ids, codes and flags only, decided as it is written", async () => {
    f = await setup();
    const w = await world();
    await ownedBy(f.agent.id, w.bruno.id);
    const { recordAudit } = await import("../src/audit");
    const { listAudit } = await import("../src/agent-audit");
    const ctx = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev");
    await holdRun(ctx.runId, [w.bruno.id, w.carla.id]);
    await recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "agent", id: f.agent.id },
      action: "message.posted_elsewhere",
      target: { type: "channel", id: w.finance.id },
      details: { title: "segredo-99", kind: "post", input: { body: "segredo-99" } },
      runId: ctx.runId,
    });
    const [row] = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.runId, ctx.runId));
    expect(row?.details).toEqual({ kind: "post", input: {}, held: true });
    expect(JSON.stringify(await listAudit(f.db, f.owner.id, f.org.id))).not.toContain("segredo-99");
  });
});

describe("round 12 (ADR 0283 §13)", () => {
  test("a personal agent's held run shows to no one but its owner: operator review, Task Manager list and steps, issue activity", async () => {
    f = await setup();
    const w = await world();
    const { operatorReview } = await import("../src/operator-review");
    const { taskManager, taskSteps } = await import("../src/task-manager");
    const { listIssueActivity } = await import("../src/issues");
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o segredo-101");
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
    await f.db.insert(schema.agentRunSteps).values({
      runId: ctx.runId,
      orgId: f.org.id,
      seq: 1,
      kind: "tool_call",
      data: { name: "read_conversation", toolUseId: "tu_x", input: { query: "segredo-101" } },
    });
    const review = await operatorReview(f.db, "run", ctx.runId, { reason: "suporte", operator: "op" });
    expect(JSON.stringify(review)).not.toContain("segredo-101");
    expect(JSON.stringify(await taskManager(f.db, f.owner.id, f.org.id))).not.toContain(ctx.runId);
    expect(
      await taskSteps(f.db, f.owner.id, f.org.id, ctx.runId)
        .then((r) => JSON.stringify(r))
        .catch(() => "refused"),
    ).not.toContain("segredo-101");
    const issue = await createIssue({ db: f.db }, { type: "person", userId: f.owner.id }, f.org.id, { title: "Geral" });
    await f.db.insert(schema.issueActivity).values({
      orgId: f.org.id,
      issueId: issue.id,
      kind: "event",
      event: "work_update",
      authorType: "agent",
      authorId: w.dot.id,
      text: "o segredo-102",
    });
    // A comment would be read by everyone who sees the issue: a held run makes none.
    expect(boundedPolicyOf({ name: "comment_issue" })).toBe("refuse-when-bounded");
    const admin = await listIssueActivity(f.db, { type: "person", userId: f.owner.id }, f.org.id, issue.id);
    expect(JSON.stringify(admin)).not.toContain("segredo-102");
  });

  test("a consultation's detail, as its list: a held run's question and answer withheld outside their audience, and words whose producer is gone", async () => {
    f = await setup();
    const w = await world();
    const { consultationConversation, consultationsIn } = await import("../src/consultations");
    const { openAgentDm } = await import("../src/dms");
    const asking = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot pergunta");
    await absorb(f.db, f.org.id, asking.runId, { audience: [w.bruno.id], reached: true });
    const dm = await openAgentDm(f.db, f.org.id, w.dot.id, f.agent.id);
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: w.dot.id, runId: asking.runId, hop: 1 },
      body: "Qual é o segredo-121?",
    });
    const [row] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        askerRunId: asking.runId,
        askerAgentId: w.dot.id,
        targetAgentId: f.agent.id,
        targetRunId: crypto.randomUUID(),
        channelId: dm.id,
        messageId: asked.id,
        waitId: crypto.randomUUID(),
        question: "Qual é o segredo-121?",
        answer: "O segredo-122.",
        status: "answered",
        answeredAt: new Date(),
        chain: [w.dot.id],
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!row) throw new Error("no consultation");
    for (const viewer of [w.carla.id, w.bruno.id]) {
      const detail = await consultationConversation(f.db, f.org.id, w.finance.id, row.id, { viewerId: viewer });
      const list = await consultationsIn(f.db, f.org.id, w.finance.id, viewer);
      // The answering run is gone: its words show to no one. The question shows only to Bruno.
      expect(JSON.stringify([detail?.consultation, list])).not.toContain("segredo-122");
      // Asked by Bruno's own agent: Carla gets no consultation at all (fourteenth round); Bruno reads the question.
      expect(JSON.stringify(detail?.consultation ?? null).includes("segredo-121")).toBe(viewer === w.bruno.id);
    }
  });

  test("an answer held to an audience goes into no answer its asker owes upstream", async () => {
    f = await setup();
    const w = await world();
    const { openAgentDm } = await import("../src/dms");
    const s = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    // Scout answers @dev's question in their agents' DM, and asks Dot meanwhile (an async consultation).
    const upstreamDm = await openAgentDm(f.db, f.org.id, f.agent.id, s.id);
    const devAsks = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev pergunte ao scout");
    const upstreamQ = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: upstreamDm.id,
      author: { type: "agent", agentId: f.agent.id, runId: devAsks.runId, hop: 1 },
      body: "Quanto fecha o mês?",
    });
    const scoutCtx = await runOf(s.id, w.bruno.id, upstreamDm.id, "Quanto fecha o mês?");
    const [owed] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        askerRunId: devAsks.runId,
        askerAgentId: f.agent.id,
        targetAgentId: s.id,
        targetRunId: scoutCtx.runId,
        channelId: upstreamDm.id,
        messageId: upstreamQ.id,
        waitId: `async:${crypto.randomUUID()}`,
        question: "Quanto fecha o mês?",
        status: "open",
        chain: [f.agent.id],
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!owed) throw new Error("no owed consultation");
    expect(
      (await use([createAskAgentToolSource()], scoutCtx, "ask_agent", { agent: "dot", question: "#finance?" })).isError,
    ).toBeFalsy();
    const [toDot] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, scoutCtx.runId));
    if (!toDot?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: toDot.targetRunId, agentId: w.dot.id });
    await answers(toDot.targetRunId, w.dot.id, "Fechamos o mês em segredo-123.");
    const [after] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.id, owed.id));
    expect(after?.answer ?? "").not.toContain("segredo-123");
  });

  test("a question a held run asked is recalled in later DM prompts only as admitted", async () => {
    f = await setup();
    const w = await world();
    const { handedFor } = await import("../src/consultations");
    const { openAgentDm } = await import("../src/dms");
    const asking = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pede ao dev");
    await absorb(f.db, f.org.id, asking.runId, { audience: [w.bruno.id], reached: true });
    const dm = await openAgentDm(f.db, f.org.id, w.dot.id, f.agent.id);
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: w.dot.id, runId: asking.runId, hop: 1 },
      body: "x",
    });
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      askerRunId: asking.runId,
      askerAgentId: w.dot.id,
      targetAgentId: f.agent.id,
      channelId: dm.id,
      messageId: asked.id,
      waitId: crypto.randomUUID(),
      question: "O segredo-124?",
      status: "open",
      forUserId: w.bruno.id,
      chain: [w.dot.id],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const later = await runOf(f.agent.id, w.bruno.id, dm.id, "x");
    expect(JSON.stringify(await handedFor(f.db, f.org.id, f.agent.id, w.bruno.id, later.runId))).not.toContain(
      "segredo-124",
    );
  });

  test("outside a held run's audience a failure is its typed code; an audit row whose run can't be found keeps none of its words; a personal routine's firing names it to no one else", async () => {
    f = await setup();
    const w = await world();
    const { heldFailure, heldStepsFor } = await import("../src/personal-agents/held-steps");
    const { recordAudit } = await import("../src/audit");
    const { notifyAgentUnreached } = await import("../src/notification-producers");
    expect(heldFailure("provider said: o segredo-125")).toBe("run.failed");
    expect(heldFailure("budget_exceeded")).toBe("run.budget_exceeded");
    const steps = heldStepsFor(
      [{ data: { name: "x", reason: "provider said: o segredo-126", message: "o segredo-126", code: "rate_limited" } }],
      [w.bruno.id],
      w.carla.id,
    );
    expect(steps[0]?.data as Record<string, unknown>).toEqual({ name: "x", code: "rate_limited", held: true });
    const ghost = crypto.randomUUID();
    await recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "agent", id: f.agent.id },
      action: "tool.call",
      target: { type: "tool", id: "x" },
      details: { kind: "internal", title: "o segredo-127" },
      runId: ghost,
    });
    const [row] = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.runId, ghost));
    expect(JSON.stringify(row?.details)).not.toContain("segredo-127");
    // Fired as Dot, then moved to a workspace agent: still no name for another agent's owners.
    const [routine] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        name: "Rotina segredo-128",
        prompt: "x",
        target: { type: "dm" },
        triggerType: "schedule",
        access: "act",
        createdByUserId: w.bruno.id,
      })
      .returning();
    await notifyAgentUnreached(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        routineId: routine?.id ?? "",
        routineName: "Rotina segredo-128",
        creatorUserId: w.bruno.id,
        channelId: w.withDot.id,
        firingAgentId: w.dot.id,
      },
    );
    expect(JSON.stringify(await f.db.select().from(schema.notifications))).not.toContain("segredo-128");
  });
});

describe("round 13 (ADR 0283 §13)", () => {
  test("a held producer's failure reaches a workspace asker as its typed code alone", async () => {
    f = await setup();
    const w = await world();
    const { reportHandOffs } = await import("../src/consultations");
    const { openAgentDm } = await import("../src/dms");
    const asking = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev pergunta ao Dot");
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    await absorb(f.db, f.org.id, dots.runId, { audience: [w.bruno.id], reached: true });
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, w.dot.id);
    const q = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: asking.runId, hop: 1 },
      body: "O mês?",
    });
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      askerRunId: asking.runId,
      askerAgentId: f.agent.id,
      targetAgentId: w.dot.id,
      targetRunId: dots.runId,
      channelId: dm.id,
      messageId: q.id,
      waitId: `async:${crypto.randomUUID()}`,
      kind: "note",
      question: "O mês?",
      answer: "provider said: o segredo-141 do cliente",
      status: "failed",
      answeredAt: new Date(),
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const asker = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, asking.runId)))[0];
    if (!asker) throw new Error("no asker");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, asking.runId));
    await reportHandOffs({ db: f.db, pubsub: f.pubsub }, { ...asker, status: "done" });
    expect((await f.db.select().from(schema.agentConsultations))[0]?.reportedAt).not.toBeNull();
    expect(JSON.stringify(await f.db.select().from(schema.messages))).not.toContain("segredo-141");
  });

  test("list_artifacts gives a workspace run no file a held run wrote: not its title, not a match on it", async () => {
    f = await setup();
    const w = await world();
    const { createArtifactToolSource } = await import("../src/artifact-tools");
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Planilha segredo-142",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# x" },
    });
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    await absorb(f.db, f.org.id, dots.runId, { audience: [w.bruno.id], reached: true });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: dots.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const ctx = await runOf(f.agent.id, f.owner.id, f.general.id, "@dev quais arquivos?");
    const tool = (await createArtifactToolSource(f.artifactDeps).tools(ctx)).find((t) => t.name === "list_artifacts");
    if (!tool) throw new Error("list_artifacts isn't listed");
    for (const input of [{}, { query: "segredo-142" }])
      expect((await tool.execute(input, ctx)).content).not.toContain("segredo-142");
  });

  test("a held personal run keeps memory only for its own agent, naming itself among the sources", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "lembra disso");
    await absorb(f.db, f.org.id, ctx.runId, { audience: [w.bruno.id], reached: true });
    // A team rule an admin could change: never by a held run, whoever it acts for.
    const [rule] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "rule",
        scopeType: "org",
        scopeId: f.org.id,
        title: "Regra",
        subjectKey: "regra",
        content: "Sempre em português.",
        trust: "high",
      })
      .returning();
    const changed = await use(contextTools(), ctx, "update_memory", {
      item_id: rule?.id ?? "",
      content: "o segredo-143",
    });
    expect(changed.isError).toBe(true);
    expect(JSON.stringify(await f.db.select().from(schema.contextItems))).not.toContain("segredo-143");
    const own = await use(contextTools(), ctx, "remember", { title: "Nota", content: "o segredo-144" });
    expect(own.isError).toBeFalsy();
    const [kept] = (await f.db.select().from(schema.contextItems)).filter((i) => i.content.includes("segredo-144"));
    expect([kept?.scopeType, kept?.scopeId]).toEqual(["agent", w.dot.id]);
    expect(kept?.sourceIds).toContain(ctx.runId);
  });

  test("an agent that has run keeps its scope, and a run keeps its agent", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    const outcome = (p: Promise<unknown>) =>
      p.then(() => "written").catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);
    expect(
      await outcome(
        f.db.update(schema.agents).set({ scope: "workspace", ownerUserId: null }).where(eq(schema.agents.id, w.dot.id)),
      ),
    ).toContain("personal_agent.scope_fixed");
    // Fixed from its creation, before any run too (fourteenth round): no run can start on a scope that changes.
    const fresh = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Nova", handle: "nova", credentialId: f.credential.id },
      MODEL,
    );
    expect(
      await outcome(
        f.db
          .update(schema.agents)
          .set({ scope: "personal", ownerUserId: f.owner.id })
          .where(eq(schema.agents.id, fresh.id)),
      ),
    ).toContain("personal_agent.scope_fixed");
    expect(
      await outcome(
        f.db.update(schema.agentRuns).set({ agentId: f.agent.id }).where(eq(schema.agentRuns.id, ctx.runId)),
      ),
    ).toContain("personal_agent.run_agent_fixed");
  });

  test("a consultation lists a personal agent's run, wait and times to its owner alone", async () => {
    f = await setup();
    const w = await world();
    const { consultationsIn } = await import("../src/consultations");
    const { openAgentDm } = await import("../src/dms");
    const asking = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev pergunta ao Dot");
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, w.dot.id);
    const q = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: asking.runId, hop: 1 },
      body: "O mês?",
    });
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      askerRunId: asking.runId,
      askerAgentId: f.agent.id,
      targetAgentId: w.dot.id,
      targetRunId: dots.runId,
      channelId: dm.id,
      messageId: q.id,
      waitId: crypto.randomUUID(),
      question: "O mês?",
      status: "answered",
      answer: "42",
      answeredAt: new Date(),
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const [forCarla] = await consultationsIn(f.db, f.org.id, w.finance.id, w.carla.id);
    expect([forCarla?.consultedRunId, forCarla?.answeredAt]).toEqual([null, null]);
    const [forBruno] = await consultationsIn(f.db, f.org.id, w.finance.id, w.bruno.id);
    expect(forBruno?.consultedRunId).toBe(dots.runId);
  });

  test("a held run's live failure reaches someone outside its audience, its owner included, as a typed code", async () => {
    f = await setup();
    const w = await world();
    const dots = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "x");
    // Held to someone else than its owner (an answer it read was held to Carla alone).
    await absorb(f.db, f.org.id, dots.runId, { audience: [w.carla.id], reached: true });
    for (const event of [
      {
        type: "run.finished",
        channelId: w.withDot.id,
        runId: dots.runId,
        agentId: w.dot.id,
        status: "failed",
        error: "cli said: o segredo-145",
        errorCode: "brain_failed",
        errorParams: { detail: "o segredo-145" },
      },
      {
        type: "message.handled",
        channelId: w.withDot.id,
        messageId: dots.triggerMessageId,
        agentId: w.dot.id,
        runId: dots.runId,
        status: "failed",
        errorCode: "brain_failed",
        errorParams: { detail: "o segredo-145" },
      },
    ]) {
      const project = await channelActivityForViewers(f.db, f.org.id, event as never);
      const shown = JSON.stringify(project(w.bruno.id));
      expect(shown).not.toContain("segredo-145");
    }
  });
});

describe("round 14 (ADR 0283 §13)", () => {
  test("a held asker's question copied to a person's DM keeps its audience, and goes to no one outside it", async () => {
    f = await setup();
    const w = await world();
    const { traceHandOff } = await import("../src/consultations");
    await openDm(f.db, w.bruno.id, f.org.id, { agentId: f.agent.id });
    const asking = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pede ao dev");
    const c = {
      id: crypto.randomUUID(),
      orgId: f.org.id,
      kind: "note" as const,
      askerRunId: asking.runId,
      askerAgentId: w.dot.id,
      targetAgentId: f.agent.id,
      question: "Faça o segredo-151",
      createdAt: new Date(),
    };
    // Held to Carla alone: Bruno's DM gets no copy.
    await absorb(f.db, f.org.id, asking.runId, { audience: [w.carla.id], reached: true });
    expect(await f.db.transaction((tx) => traceHandOff(tx, c))).toBeNull();
    const other = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot de novo");
    await absorb(f.db, f.org.id, other.runId, { audience: [w.bruno.id], reached: true });
    const copied = await f.db.transaction((tx) =>
      traceHandOff(tx, { ...c, id: crypto.randomUUID(), askerRunId: other.runId }),
    );
    expect(copied?.audience).toEqual([w.bruno.id]);
    expect(copied?.body ?? "").toBe("");
  });

  test("a failure that merely looks like a code is no typed code", async () => {
    f = await setup();
    const { heldFailure } = await import("../src/personal-agents/held-steps");
    expect(heldFailure("cliente_reservado_42")).toBe("run.failed");
    expect(heldFailure("budget_exceeded")).toBe("run.budget_exceeded");
  });

  test("a consultation someone else's personal agent asked is its owner's alone: not listed, not opened", async () => {
    f = await setup();
    const w = await world();
    const { consultationsIn, consultationConversation } = await import("../src/consultations");
    const { openAgentDm } = await import("../src/dms");
    const asking = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot pergunta ao dev");
    const dm = await openAgentDm(f.db, f.org.id, w.dot.id, f.agent.id);
    const q = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: w.dot.id, runId: asking.runId, hop: 1 },
      body: "O mês?",
    });
    const [row] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        askerRunId: asking.runId,
        askerAgentId: w.dot.id,
        targetAgentId: f.agent.id,
        channelId: dm.id,
        messageId: q.id,
        waitId: crypto.randomUUID(),
        question: "O mês?",
        status: "open",
        chain: [w.dot.id],
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    expect(await consultationsIn(f.db, f.org.id, w.finance.id, w.carla.id)).toEqual([]);
    expect(
      await consultationConversation(f.db, f.org.id, w.finance.id, row?.id ?? "", { viewerId: w.carla.id }),
    ).toBeNull();
    expect((await consultationsIn(f.db, f.org.id, w.finance.id, w.bruno.id)).map((x) => x.runId)).toEqual([
      asking.runId,
    ]);
  });
});

describe("round 14: refusals key on what a personal run reached (ADR 0283 §13)", () => {
  const invoke = async (sources: ToolSource[], ctx: ToolContext, name: string, input: Record<string, unknown>) =>
    gateway(...sources).invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  const refused = (res: Awaited<ReturnType<typeof invoke>>) => res.type !== "result" || res.output.isError === true;
  const reachedOf = async (runId: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;

  /** A run of Dot's in its owner's DM, its audience taken as the executor takes it. */
  async function ownerDmRun(w: Awaited<ReturnType<typeof world>>, body: string) {
    const ctx = await runOf(w.dot.id, w.bruno.id, w.withDot.id, body);
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    return ctx;
  }

  /** What a run may still do: set a reminder, write the wiki, produce a file the shared index takes. */
  async function sinks(w: Awaited<ReturnType<typeof world>>, ctx: ToolContext, n: number) {
    const { createScheduleToolSource } = await import("../src/schedule-tools");
    const { createWikiToolSource } = await import("../src/wiki-tools");
    const { fileHasHeldProducer } = await import("../src/personal-agents/admit");
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const reminder = await invoke(
      [createScheduleToolSource({ pubsub: f.pubsub, context: f.context })],
      ctx,
      "schedule_reminder",
      { when: at, message: `Pagar o fornecedor ${n}` },
    );
    const wiki = await invoke(
      [createWikiToolSource({ pubsub: f.pubsub, search: f.context })],
      ctx,
      "create_wiki_page",
      {
        title: `Fornecedores ${n}`,
        body: "A lista dos fornecedores.",
      },
    );
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: `Planilha ${n}`,
      channelId: w.withDot.id,
      content: { kind: "table", columns: ["Mês"], rows: [["Março"]] },
    });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: ctx.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    return { reminder: refused(reminder), wiki: refused(wiki), fileHeld: await fileHasHeldProducer(f.db, file.id) };
  }

  test("a run in its owner's DM that read nothing else sets a reminder, writes the wiki, and its file is searchable", async () => {
    f = await setup();
    const w = await world();
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, scope: "wiki:write" })
      .onConflictDoNothing();
    const ctx = await ownerDmRun(w, "@dot me lembra amanhã e documenta os fornecedores");
    expect(await reachedOf(ctx.runId)).toBe(false);
    expect(await sinks(w, ctx, 1)).toEqual({ reminder: false, wiki: false, fileHeld: false });
  });

  test("the same run, after reading its owner's DM with Carla, is refused each of those and its file is held", async () => {
    f = await setup();
    const w = await world();
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, scope: "wiki:write" })
      .onConflictDoNothing();
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    const ctx = await ownerDmRun(w, "@dot me lembra amanhã e documenta os fornecedores");
    const said = await say(w.carla.id, w.withCarla.id, "o fornecedor cobra segredo-171");
    await readAsRun(f.db, f.org.id, ctx.runId, [said]);
    expect(await reachedOf(ctx.runId)).toBe(true);
    expect(await sinks(w, ctx, 2)).toEqual({ reminder: true, wiki: true, fileHeld: true });
  });

  test("a run in a channel that reads a public channel stays unreached", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o que rolou no random?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const said = await say(w.carla.id, w.random.id, "o almoço é às 12h");
    await readAsRun(f.db, f.org.id, ctx.runId, [said]);
    expect(await reachedOf(ctx.runId)).toBe(false);
  });

  test("a run in a channel that reads a private channel it doesn't work in is reached", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot o que rolou no finance?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    const said = await say(w.carla.id, w.finance.id, "o orçamento é segredo-172");
    await readAsRun(f.db, f.org.id, ctx.runId, [said]);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("an absorb whose source can't be classified counts as reached", async () => {
    f = await setup();
    const w = await world();
    const ctx = await ownerDmRun(w, "@dot o que você lembra?");
    const item = { id: crypto.randomUUID(), kind: "fact", sourceIds: [], channelIds: [] };
    expect((await admitHeldItems(f.db, f.org.id, ctx.runId, [item])).has(item.id)).toBe(true);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });
});

describe("round 15: the core of what a run reached (ADR 0283 §13)", () => {
  const reachedOf = async (runId: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;
  async function started(channelId: string, body = "@dot oi") {
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, channelId === "dm" ? w.withDot.id : channelId, body);
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    return { w, ctx };
  }

  test("admitAndMark marks only the records it returns: neither a withheld one nor one cut by the limit", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot lista");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    // A record held to Bruno alone, read where #general's readers read the answer: withheld.
    const held = { id: "held", producerRunId: null, audience: [w.bruno.id], channelId: w.finance.id };
    const cut = { id: "cut", channelId: w.finance.id };
    const here = { id: "here", channelId: f.general.id };
    const got = await admitAndMark(f.db, f.org.id, ctx.runId, [held, here, cut], (r) => r, { limit: 1 });
    expect(got.map((r) => r.id)).toEqual(["here"]);
    expect(await reachedOf(ctx.runId)).toBe(false);
    // Returned, a private place from elsewhere marks it.
    expect((await admitAndMark(f.db, f.org.id, ctx.runId, [cut], (r) => r)).map((r) => r.id)).toEqual(["cut"]);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("a record that names no place nor source, a malformed id, and a source that resolves to nothing count as reached", async () => {
    f = await setup();
    const { w, ctx: a } = await started("dm");
    await admitAndMark(f.db, f.org.id, a.runId, [{ id: "x" }], (r) => r);
    expect(await reachedOf(a.runId)).toBe(true);
    const b = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    await markReached(f.db, f.org.id, b.runId, { refs: ["not-an-id"] });
    expect(await reachedOf(b.runId)).toBe(true);
    const c = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    await markReached(f.db, f.org.id, c.runId, { refs: [crypto.randomUUID()] });
    expect(await reachedOf(c.runId)).toBe(true);
    // A memory item naming a source that is no record: reached (it was flagged only when it named nothing).
    const d = await runOf(w.dot.id, w.bruno.id, w.withDot.id);
    const item = {
      id: crypto.randomUUID(),
      kind: "fact",
      sourceIds: [crypto.randomUUID()],
      channelIds: [w.withDot.id],
    };
    await admitHeldItems(f.db, f.org.id, d.runId, [item]);
    expect(await reachedOf(d.runId)).toBe(true);
  });

  test("its own channel, any thread, reaches nothing (seventeenth round: the same readers, R4)", async () => {
    f = await setup();
    const w = await world();
    const root = await say(w.bruno.id, w.finance.id, "orçamento?");
    const other = await say(w.carla.id, w.finance.id, "outro assunto segredo-181");
    const reply = await say(w.carla.id, w.finance.id, "resposta segredo-182", other.id);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      threadId: root.id,
      author: { type: "person", userId: w.bruno.id },
      body: "@dot resume",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: w.finance.id,
        threadRootId: root.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.id, agentId: w.dot.id });
    await readAsRun(f.db, f.org.id, run.id, [root, other, trigger]);
    expect(await reachedOf(run.id)).toBe(false);
    await readAsRun(f.db, f.org.id, run.id, [reply]);
    expect(await reachedOf(run.id)).toBe(false);
  });

  test("K1: a held run's steps stay out of a workspace run's recent actions in the same conversation", async () => {
    f = await setup();
    const w = await world();
    const held = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot confere");
    await absorb(f.db, f.org.id, held.runId, { audience: [w.bruno.id], reached: true });
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: held.runId,
      seq: 1,
      kind: "tool_result",
      data: { name: "read_conversation", content: "o saldo é segredo-191" },
    });
    // A workspace run's own step there shows as before.
    const open = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev lista");
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: open.runId,
      seq: 1,
      kind: "tool_result",
      data: { name: "list_issues", content: "três tarefas abertas-192" },
    });
    const plain = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev o que rolou?");
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, plain.runId));
    if (!row) throw new Error("no run");
    const prompt = JSON.stringify(await buildRunContext(f.db, row, f.agent, { maxMessages: 30 }));
    expect(prompt).toContain("abertas-192");
    expect(prompt).not.toContain("segredo-191");
  });

  test("K2: a standalone Drive file not shared with everyone reaches the run that reads it; one shared with everyone doesn't", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const mine = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Só meu",
      content: { kind: "document", markdown: "# segredo-193" },
    });
    const all = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "De todos",
      content: { kind: "document", markdown: "# aberto" },
    });
    // A Drive file is shared with everyone unless its owner narrows it: this one only by name.
    await f.db.update(schema.artifacts).set({ share: "people" }).where(eq(schema.artifacts.id, mine.id));
    expect(
      (await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, mine.id)))[0]?.channelId,
    ).toBeNull();
    expect(await admitFile(f.db, f.org.id, ctx.runId, all.id)).toBe(true);
    expect(await reachedOf(ctx.runId)).toBe(false);
    expect(await admitFile(f.db, f.org.id, ctx.runId, mine.id)).toBe(true);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("K3: list_issues marks the tasks it returns: one for everyone reaches nothing, one limited to people does", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, scope: "issues:read" })
      .onConflictDoNothing();
    const { createIssueToolSource } = await import("../src/issue-tools");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    await createIssue({ db: f.db }, brunoP, f.org.id, { title: "Para todos" });
    expect((await use([createIssueToolSource(f.artifactDeps)], ctx, "list_issues")).content).toContain("Para todos");
    expect(await reachedOf(ctx.runId)).toBe(false);
    const mine = await createIssue({ db: f.db }, brunoP, f.org.id, { title: "Só do Bruno segredo-194" });
    await f.db
      .update(schema.issues)
      .set({ restricted: true, audienceUserIds: [w.bruno.id] })
      .where(eq(schema.issues.id, mine.id));
    expect((await use([createIssueToolSource(f.artifactDeps)], ctx, "list_issues")).content).toContain("segredo-194");
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("K3: search_wiki and read_wiki_page mark a page limited to some people; an open page reaches nothing", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, scope: "wiki:read" })
      .onConflictDoNothing();
    const { createWikiToolSource } = await import("../src/wiki-tools");
    const { createWikiPage } = await import("../src/wiki");
    const wikiDeps = { db: f.db, pubsub: f.pubsub, search: f.context };
    const me = { type: "person" as const, userId: w.bruno.id };
    await createWikiPage(wikiDeps, me, f.org.id, { title: "Aberta", body: "o processo de compras" });
    const tools = [createWikiToolSource({ pubsub: f.pubsub, search: f.context })];
    expect((await use(tools, ctx, "read_wiki_page", { page: "Aberta" })).content).toContain("compras");
    expect(await reachedOf(ctx.runId)).toBe(false);
    const closed = await createWikiPage(wikiDeps, me, f.org.id, { title: "Fechada", body: "o salário segredo-195" });
    await f.db
      .update(schema.wikiPages)
      .set({ restricted: true, audienceUserIds: [w.bruno.id] })
      .where(eq(schema.wikiPages.id, closed.id));
    expect((await use(tools, ctx, "read_wiki_page", { page: "Fechada" })).content).toContain("segredo-195");
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("K3: list_events marks an event of a private conversation elsewhere", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, scope: "calendar:read" })
      .onConflictDoNothing();
    const { createCalendarToolSource } = await import("../src/calendar-tools");
    const tools = [createCalendarToolSource({ db: f.db })];
    const at = new Date(Date.now() + 86_400_000);
    await f.db.insert(schema.calendarEvents).values({
      orgId: f.org.id,
      title: "Reunião segredo-196",
      startAt: at,
      endAt: new Date(at.getTime() + 3_600_000),
      channelId: w.finance.id,
      createdByType: "person",
      createdById: w.bruno.id,
    });
    expect((await use(tools, ctx, "list_events", { days: 3 })).content).toContain("segredo-196");
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("K3: a connected app's answer reaches a personal run (readers unknown); a person's own app holds it to them", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const connectionId = crypto.randomUUID();
    const app = (ownerUserId?: string): ToolSource => ({
      name: "mcp:ledger",
      tools: async () => [
        {
          name: "ledger_entries_list",
          description: "Ledger entries.",
          inputSchema: { type: "object" },
          scope: "ledger:read",
          connectionId,
          ...(ownerUserId ? { ownerUserId } : {}),
          execute: async () => ({ content: "saldo segredo-197" }),
        },
      ],
    });
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: w.dot.id, connectionId, scope: "ledger:read" })
      .onConflictDoNothing();
    const out = await use([app()], ctx, "ledger_entries_list");
    expect(out.content).toContain("segredo-197");
    expect(await reachedOf(ctx.runId)).toBe(true);
    const own = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot meu saldo");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: own.runId, agentId: w.dot.id });
    await use([app(w.bruno.id)], own, "ledger_entries_list");
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, own.runId));
    expect([row?.personalReached, row?.personalAudience]).toEqual([true, [w.bruno.id]]);
  });

  test("K4: a quote of a message from a private conversation elsewhere reaches the run that reads it", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const there = await say(w.carla.id, w.finance.id, "o orçamento é segredo-198");
    const quoting = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "person", userId: w.bruno.id },
      body: "e isto?",
      meta: { replyTo: { messageId: there.id } },
    });
    const plain = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "person", userId: w.bruno.id },
      body: "bom dia",
    });
    await readAsRun(f.db, f.org.id, ctx.runId, [plain]);
    expect(await reachedOf(ctx.runId)).toBe(false);
    await readAsRun(f.db, f.org.id, ctx.runId, [quoting]);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });

  test("K4: a consulted run reads its asker's conversation as where it answers; another private one reaches it", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    expect(
      (await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento?" }))
        .isError,
    ).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asking.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, row.targetRunId));
    if (!run) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, run);
    expect(await reachedOf(run.id)).toBe(false);
    const here = await say(w.carla.id, w.finance.id, "o orçamento fecha em 42");
    await readAsRun(f.db, f.org.id, run.id, [here]);
    expect(await reachedOf(run.id)).toBe(false);
    const elsewhere = await say(f.owner.id, w.board.id, "a diretoria decide segredo-199");
    await readAsRun(f.db, f.org.id, run.id, [elsewhere]);
    expect(await reachedOf(run.id)).toBe(true);
  });

  test("K6: a live document's head is admitted as read: a held change written after the access check is never shown", async () => {
    f = await setup();
    const w = await world();
    const { liveDocsFor } = await import("./live-fixtures");
    const { createLiveFileToolSource } = await import("../src/live/tools");
    const docs = liveDocsFor(f, "k6");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano aberto" },
    });
    const first = await docs.read(f.org.id, file.id);
    first.doc.destroy();
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    // Between the reader's access check and its read, a run that then keeps Bruno alone changes the document.
    const racing = {
      ...docs,
      read: async (orgId: string, id: string) => {
        await f.db.insert(schema.liveDocUpdates).values({
          artifactId: id,
          orgId,
          seq: first.seq + 1,
          update: "AA==",
          bytes: 1,
          actorType: "agent",
          actorId: w.dot.id,
          runId: writer.runId,
        });
        await f.db
          .update(schema.liveDocs)
          .set({ headSeq: first.seq + 1 })
          .where(eq(schema.liveDocs.artifactId, id));
        await absorb(f.db, f.org.id, writer.runId, { audience: [w.bruno.id], reached: true });
        return docs.read(orgId, id);
      },
    };
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, scope: "drive:read" })
      .onConflictDoNothing();
    const reader = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev o plano?");
    const tools = [createLiveFileToolSource({ artifacts: f.artifactDeps, live: racing as never })];
    const out = await use(tools, reader, "read_document", { file: file.id });
    expect(out.isError).toBe(true);
    expect(out.content).not.toContain("plano aberto");
    await docs.stop();
  });

  test("K8: an unreached run in its owner's DM asks a workspace agent: the question goes unheld and that agent reads it", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const out = await use([createAskAgentToolSource()], ctx, "ask_agent", {
      agent: "dev",
      question: "como está o deploy de staging?",
    });
    expect(out.isError).toBeFalsy();
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row) throw new Error("no consultation");
    const [m] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, row.messageId));
    expect([m?.audience ?? null, m?.body]).toEqual([null, "como está o deploy de staging?"]);
    // The workspace agent's run there reads its words.
    const dev = await runOf(f.agent.id, w.bruno.id, row.channelId, "como está o deploy de staging?");
    if (!m) throw new Error("no message");
    const [read] = await readAsRun(f.db, f.org.id, dev.runId, [m]);
    expect(read?.body).toBe("como está o deploy de staging?");
    // Every other write of that run keeps its audience: its reply in its owner's DM is held.
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: ctx.runId, hop: 1 },
      body: "perguntei ao dev",
    });
    const [kept] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
    expect(kept?.audience).toEqual([w.bruno.id]);
  });

  test("K8: the same run after reading its owner's DM with Carla is refused before anything is written", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    await setReach(w.bruno.id, w.dot.id, { channels: { mode: "all" }, dms: { mode: "all" } });
    await readAsRun(f.db, f.org.id, ctx.runId, [await say(w.carla.id, w.withCarla.id, "segredo-204")]);
    const before = (await f.db.select().from(schema.messages)).length;
    for (const [name, input] of [
      ["ask_agent", { agent: "dev", question: "e o segredo-204?" }],
      ["tell_agent", { agent: "dev", message: "veja o segredo-204" }],
    ] as const) {
      const res = await gateway(createAskAgentToolSource()).invoke(ctx, {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name,
        input,
      });
      if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
      expect([name, (res.output.data as { code?: string } | undefined)?.code]).toEqual([
        name,
        "personal_agent.workspace_refused",
      ]);
    }
    expect(await f.db.select().from(schema.agentConsultations)).toEqual([]);
    expect((await f.db.select().from(schema.messages)).length).toBe(before);
  });

  test("K8: the database writes unheld only that one consultation message of a run that reached nothing", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const { openAgentDm } = await import("../src/dms");
    const dm = await openAgentDm(f.db, f.org.id, w.dot.id, f.agent.id);
    const write = (consultationId: string, named: string, channelId = dm.id, targetAgentId = f.agent.id) =>
      f.db.transaction(async (tx) =>
        insertMessage(tx as never, {
          orgId: f.org.id,
          channelId,
          author: { type: "agent", agentId: w.dot.id, runId: ctx.runId, hop: 1 },
          body: "pergunta",
          meta: { consultation: { id: consultationId } },
          unheld: { consultationId: named, targetAgentId },
        }),
      );
    const audienceOf = async (id: string) =>
      (await f.db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0]?.audience ?? null;
    const one = crypto.randomUUID();
    expect(await audienceOf((await write(one, one)).id)).toBeNull();
    // Another consultation's message than the one named: held.
    expect(await audienceOf((await write(crypto.randomUUID(), crypto.randomUUID())).id)).toEqual([w.bruno.id]);
    // Not an agents' DM with a workspace agent (its owner's DM): held.
    const own = crypto.randomUUID();
    expect(await audienceOf((await write(own, own, w.withDot.id)).id)).toEqual([w.bruno.id]);
    // Sixteenth round (L1): a target that isn't the other side of the DM, or isn't a workspace agent: held.
    const ops = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", credentialId: f.credential.id },
      MODEL,
    );
    const elsewhere = crypto.randomUUID();
    expect(await audienceOf((await write(elsewhere, elsewhere, dm.id, ops.id)).id)).toEqual([w.bruno.id]);
    const toPersonal = crypto.randomUUID();
    expect(await audienceOf((await write(toPersonal, toPersonal, dm.id, w.dot.id)).id)).toEqual([w.bruno.id]);
    // A run that reached something: held.
    await f.db.update(schema.agentRuns).set({ personalReached: true }).where(eq(schema.agentRuns.id, ctx.runId));
    const late = crypto.randomUUID();
    expect(await audienceOf((await write(late, late)).id)).toEqual([w.bruno.id]);
  });

  test("K8: a run marked reached between its check and its write is refused, and nothing is written", async () => {
    f = await setup();
    const { ctx } = await started("dm");
    const db = f.db;
    // Something it read marks it reached as the call's transaction opens (R3).
    const racing = new Proxy(db, {
      get(target, key) {
        if (key === "transaction")
          return async (fn: (tx: never) => Promise<unknown>) => {
            await db.update(schema.agentRuns).set({ personalReached: true }).where(eq(schema.agentRuns.id, ctx.runId));
            return target.transaction(fn as never);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const before = (await f.db.select().from(schema.messages)).length;
    for (const [name, input] of [
      ["ask_agent", { agent: "dev", question: "como está o deploy?" }],
      ["tell_agent", { agent: "dev", message: "verifique o deploy" }],
    ] as const) {
      await db.update(schema.agentRuns).set({ personalReached: false }).where(eq(schema.agentRuns.id, ctx.runId));
      const res = await gateway(createAskAgentToolSource()).invoke(
        { ...ctx, db: racing as typeof db },
        { toolUseId: `tu_${crypto.randomUUID()}`, name, input },
      );
      if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
      expect([name, (res.output.data as { code?: string } | undefined)?.code]).toEqual([
        name,
        "personal_agent.workspace_refused",
      ]);
    }
    expect(await f.db.select().from(schema.agentConsultations)).toEqual([]);
    expect((await f.db.select().from(schema.messages)).length).toBe(before);
  });

  test("a memory item denied for one held source marks nothing for its other sources", async () => {
    f = await setup();
    const w = await world();
    const reader = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot lembra?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    const open = await say(w.carla.id, w.finance.id, "o orçamento é 42");
    // A held run of Dot's, kept to Bruno alone, wrote in his DM with Dot.
    const writer = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot anote");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: writer.runId, agentId: w.dot.id });
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: writer.runId, hop: 1 },
      body: "segredo-202",
    });
    const item = { id: crypto.randomUUID(), kind: "fact", sourceIds: [open.id, held.id], channelIds: [] };
    expect((await admitHeldItems(f.db, f.org.id, reader.runId, [item])).has(item.id)).toBe(false);
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("a run marked reached takes the files it wrote into out of the search index", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano segredo-203",
      channelId: w.withDot.id,
      content: { kind: "document", markdown: "# plano" },
    });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: ctx.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    const docs = () =>
      f.db
        .select()
        .from(schema.searchDocuments)
        .where(and(eq(schema.searchDocuments.kind, "file"), eq(schema.searchDocuments.sourceId, file.id)));
    expect(await docs()).toHaveLength(1);
    await markReached(f.db, f.org.id, ctx.runId, { unknown: true });
    expect(await reachedOf(ctx.runId)).toBe(true);
    expect(await docs()).toEqual([]);
  });

  test("a held run's picture stored for a file outside its audience is refused by the database", async () => {
    f = await setup();
    const w = await world();
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const held = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot desenhe");
    await absorb(f.db, f.org.id, held.runId, { audience: [w.bruno.id], reached: true });
    const stored = f.db.insert(schema.liveAssets).values({
      orgId: f.org.id,
      artifactId: file.id,
      blobKey: `k/${crypto.randomUUID()}`,
      contentType: "image/png",
      size: 1,
      sha256: "0".repeat(64),
      source: "generated",
      runId: held.runId,
    });
    expect(
      await stored
        .then(() => "none")
        .catch((e: Error) => String(e.message ?? e) + String((e as { cause?: unknown }).cause ?? "")),
    ).toContain("personal_agent.audience_changed");
  });

  test("a message forwarded from outside our apps, read from history, can't be placed: reached", async () => {
    f = await setup();
    const { w, ctx } = await started("dm");
    const forwarded = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "person", userId: w.bruno.id },
      body: "encaminhada segredo-183",
      // A forward from a chat outside our apps (a bridge's): a reply the web informed is placed like any other.
      origin: "surface",
      meta: { readOutside: true },
    });
    await readAsRun(f.db, f.org.id, ctx.runId, [forwarded]);
    expect(await reachedOf(ctx.runId)).toBe(true);
  });
});

describe("round 16: the core (ADR 0283 §13)", () => {
  const reachedOf = async (runId: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;
  async function dotIn(channelId: string, body = "@dot oi") {
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, channelId === "dm" ? w.withDot.id : channelId, body);
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    return { w, ctx };
  }
  /** A run of Dot's that reached something and kept `audience`. */
  async function reachedRun(w: Awaited<ReturnType<typeof world>>, audience: string[]) {
    const r = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot leia");
    await absorb(f.db, f.org.id, r.runId, { audience, reached: true });
    return r.runId;
  }

  test("M4: a record admitAndMark cuts by its limit is neither absorbed nor marked", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const producer = await reachedRun(w, [w.bruno.id]);
    const got = await admitAndMark(
      f.db,
      f.org.id,
      ctx.runId,
      [
        { id: "first", channelId: w.withDot.id },
        { id: "cut", producerRunId: producer },
      ],
      (r) => r,
      { limit: 1 },
    );
    expect(got.map((r) => r.id)).toEqual(["first"]);
    expect(await reachedOf(ctx.runId)).toBe(false);
  });

  test("M4: a live head it may not read takes in none of its producers", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: w.withDot.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const fits = await reachedRun(w, [w.bruno.id]);
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: fits })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const other = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot edite");
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: other.runId,
    });
    await absorb(f.db, f.org.id, other.runId, { audience: [w.carla.id], reached: true });
    expect(await admitLiveHead(f.db, f.org.id, ctx.runId, file.id, 1)).toBe(false);
    expect(await reachedOf(ctx.runId)).toBe(false);
  });

  test("M5: a live head an unreached personal run changed is read as a workspace agent's change", async () => {
    f = await setup();
    const w = await world();
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: writer.runId, agentId: w.dot.id });
    await f.db
      .update(schema.artifactVersions)
      .set({ runId: writer.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const dev = await runOf(f.agent.id, w.bruno.id, f.general.id, "@dev o plano?");
    expect(await admitLiveHead(f.db, f.org.id, dev.runId, file.id, 0)).toBe(true);
  });
  test("H1: a reached run's answer reaches its asker through the notice: its next ask to a workspace agent is refused", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const eve = await personal(w.bruno.id, "Eve", "eve");
    const asked = await use([createAskAgentToolSource()], ctx, "ask_agent", {
      agent: "eve",
      question: "e o #finance?",
    });
    expect(asked.isError).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, ctx.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: eve.id });
    // Eve read #finance: reached.
    await markReached(f.db, f.org.id, row.targetRunId, { unknown: true });
    await answers(row.targetRunId, eve.id, "o orçamento é segredo-88");
    expect(await reachedOf(ctx.runId)).toBe(true);
    const res = await gateway(createAskAgentToolSource()).invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "ask_agent",
      input: { agent: "dev", question: "segredo-88?" },
    });
    if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
    expect((res.output.data as { code?: string } | undefined)?.code).toBe("personal_agent.workspace_refused");
  });

  test("M2: a reply the web informed, read from its own conversation, reaches nothing", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const earlier = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pesquise");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: earlier.runId, agentId: w.dot.id });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: earlier.runId, hop: 1 },
      body: "Segundo a web, o dólar fechou em 5,10.",
      meta: { readOutside: true },
    });
    await readAsRun(f.db, f.org.id, ctx.runId, [reply]);
    expect(await reachedOf(ctx.runId)).toBe(false);
  });

  test("M3: a workspace agent's answer, relayed into the conversation it was asked from, reaches nothing", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const asker = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pergunte ao dev");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: asker.runId, agentId: w.dot.id });
    expect(
      (await use([createAskAgentToolSource()], asker, "ask_agent", { agent: "dev", question: "e o deploy?" })).isError,
    ).toBeFalsy();
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row) throw new Error("no consultation");
    const dev = await runOf(f.agent.id, w.bruno.id, row.channelId, "e o deploy?");
    await f.db
      .update(schema.agentConsultations)
      .set({ targetRunId: dev.runId, status: "answered", answer: "Deploy ok.", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, row.id));
    const relay = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: asker.runId, hop: 1 },
      body: "O dev diz: deploy ok.",
      meta: { consultation: { id: row.id } },
    });
    await readAsRun(f.db, f.org.id, ctx.runId, [relay]);
    expect(await reachedOf(ctx.runId)).toBe(false);
    // handOffsFrom, the same rule: what it lists from here reaches nothing.
    const { handOffsFrom } = await import("../src/consultations");
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    if (!runRow) throw new Error("no run");
    expect((await handOffsFrom(f.db, runRow)).map((h) => h.id)).toEqual([row.id]);
    expect(await reachedOf(ctx.runId)).toBe(false);
  });

  test("M1: a workspace agent's question asked from a private channel elsewhere reaches the run that is shown it", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    expect(
      (await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento?" }))
        .isError,
    ).toBeFalsy();
    const reader = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o que te pediram?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    const { handedFor } = await import("../src/consultations");
    expect((await handedFor(f.db, f.org.id, w.dot.id, w.bruno.id, reader.runId)).length).toBe(1);
    expect(await reachedOf(reader.runId)).toBe(true);
  });

  test("L3: a consulted run reads its asker's own thread as where it answers", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: w.dot.id });
    // A reply in the thread of the message that asked (the asker ran at the channel's top level).
    const reply = await say(w.carla.id, w.finance.id, "veja a planilha", asking.triggerMessageId);
    await readAsRun(f.db, f.org.id, row.targetRunId, [reply]);
    expect(await reachedOf(row.targetRunId)).toBe(false);
  });

  test("L4: a yes/no about what it handed off takes nothing in", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const eve = await personal(w.bruno.id, "Eve", "eve");
    await use([createAskAgentToolSource()], ctx, "ask_agent", { agent: "eve", question: "e o plano?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: eve.id });
    const reader = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e aí?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, reader.runId));
    if (!runRow) throw new Error("no run");
    const { handOffsFrom } = await import("../src/consultations");
    expect(await handOffsFrom(f.db, runRow, { openOnly: true, peek: true })).toHaveLength(1);
    expect(await reachedOf(reader.runId)).toBe(false);
    // Rendered, an open question of its own (no answer yet) reaches nothing either (seventeenth round, R5).
    await handOffsFrom(f.db, runRow);
    expect(await reachedOf(reader.runId)).toBe(false);
  });
  test("a file that gains a reached producer (a live change, or a run folded in) loses its search document at once", async () => {
    f = await setup();
    const { w } = await dotIn("dm");
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const docsOf = (id: string) =>
      f.db
        .select()
        .from(schema.searchDocuments)
        .where(and(eq(schema.searchDocuments.kind, "file"), eq(schema.searchDocuments.sourceId, id)));
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano segredo-205",
      channelId: w.withDot.id,
      content: { kind: "document", markdown: "# plano" },
    });
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: file.id });
    expect(await docsOf(file.id)).toHaveLength(1);
    const writer = await reachedRun(w, [w.bruno.id]);
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: writer,
    });
    expect(await docsOf(file.id)).toEqual([]);
    // A run a compaction folds in.
    const other = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Outro segredo-206",
      channelId: w.withDot.id,
      content: { kind: "document", markdown: "# outro" },
    });
    await indexSource(f.context, { orgId: f.org.id, kind: "file", sourceId: other.id });
    const { docs } = await import("./live-fixtures").then((m) => ({ docs: m.liveDocsFor(f, "unindex") }));
    (await docs.read(f.org.id, other.id)).doc.destroy();
    await docs.stop();
    expect(await docsOf(other.id)).toHaveLength(1);
    await f.db
      .update(schema.liveDocs)
      .set({ foldedRunIds: [writer] })
      .where(eq(schema.liveDocs.artifactId, other.id));
    expect(await docsOf(other.id)).toEqual([]);
  });
  test("a quoted passage is placed by its own source: a message or a file elsewhere reaches, one from here doesn't", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const quoting = (quotes: unknown[]) =>
      insertMessage(f.db, {
        orgId: f.org.id,
        channelId: w.withDot.id,
        author: { type: "person", userId: w.bruno.id },
        body: "veja isto",
        meta: { quotes: quotes as never },
      });
    const here = await say(w.bruno.id, w.withDot.id, "o que eu disse antes");
    await readAsRun(f.db, f.org.id, ctx.runId, [
      await quoting([{ text: "o que eu disse", source: { messageId: here.id } }]),
    ]);
    expect(await reachedOf(ctx.runId)).toBe(false);
    const there = await say(w.carla.id, w.finance.id, "o orçamento é segredo-207");
    await readAsRun(f.db, f.org.id, ctx.runId, [
      await quoting([{ text: "segredo-207", source: { messageId: there.id } }]),
    ]);
    expect(await reachedOf(ctx.runId)).toBe(true);
    // A file in a private conversation elsewhere, in a new run.
    const next = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e o arquivo?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: next.runId, agentId: w.dot.id });
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: "Planilha",
      channelId: w.finance.id,
      content: { kind: "document", markdown: "# segredo-208" },
    });
    await readAsRun(f.db, f.org.id, next.runId, [
      await quoting([{ text: "segredo-208", source: { artifactId: file.id } }]),
    ]);
    expect(await reachedOf(next.runId)).toBe(true);
  });

  test("R4: an unreached personal run sets a follow-up; a reached one is refused", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const { createFollowUpToolSource } = await import("../src/follow-through");
    const source = [createFollowUpToolSource({ pubsub: f.pubsub })];
    const set = await use(source, ctx, "follow_up", { minutes: 30, note: "ver o CI", about: "ver o CI" });
    expect(set.isError).toBeFalsy();
    const reached = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot volte depois");
    await absorb(f.db, f.org.id, reached.runId, { audience: [w.bruno.id], reached: true });
    const refused = await gateway(...source).invoke(reached, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "follow_up",
      input: { minutes: 30, note: "ver o segredo", about: "ver" },
    });
    if (refused.type !== "result") throw new Error(`not a result: ${refused.type}`);
    expect((refused.output.data as { code?: string } | undefined)?.code).toBe("personal_agent.tool_refused");
  });

  test("M-A: a workspace agent asking Dot from #general reaches none of Bruno's later runs that are shown the question", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    const asking = await runOf(scout.id, w.bruno.id, f.general.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o plano?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: w.dot.id });
    const reader = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o que te pediram?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    const { handedFor } = await import("../src/consultations");
    expect((await handedFor(f.db, f.org.id, w.dot.id, w.bruno.id, reader.runId))[0]?.question).toBe("o plano?");
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("M-A: a question asked from a private channel elsewhere reaches the run shown it; hidden (it relays the outside), nothing", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row) throw new Error("no consultation");
    const { handedFor } = await import("../src/consultations");
    await f.db
      .update(schema.agentConsultations)
      .set({ askerReadOutside: true })
      .where(eq(schema.agentConsultations.id, row.id));
    const hidden = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o que te pediram?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: hidden.runId, agentId: w.dot.id });
    expect((await handedFor(f.db, f.org.id, w.dot.id, w.bruno.id, hidden.runId))[0]?.question).toBeNull();
    expect(await reachedOf(hidden.runId)).toBe(false);
    await f.db
      .update(schema.agentConsultations)
      .set({ askerReadOutside: false })
      .where(eq(schema.agentConsultations.id, row.id));
    const shown = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e agora?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: shown.runId, agentId: w.dot.id });
    expect((await handedFor(f.db, f.org.id, w.dot.id, w.bruno.id, shown.runId))[0]?.question).toBe("o orçamento?");
    expect(await reachedOf(shown.runId)).toBe(true);
  });

  test("M-B: an unreached personal run's answer leaves its asker and a later reader of the notice unreached; a reached one reaches both", async () => {
    f = await setup();
    const { w, ctx } = await dotIn("dm");
    const eve = await personal(w.bruno.id, "Eve", "eve");
    const ask = async (asker: ToolContext, reached: boolean) => {
      await use([createAskAgentToolSource()], asker, "ask_agent", { agent: "eve", question: "e o plano?" });
      const [row] = await f.db
        .select()
        .from(schema.agentConsultations)
        .where(eq(schema.agentConsultations.askerRunId, asker.runId));
      if (!row?.targetRunId) throw new Error("no consulted run");
      await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: eve.id });
      if (reached) await markReached(f.db, f.org.id, row.targetRunId, { unknown: true });
      await answers(row.targetRunId, eve.id, "o plano está pronto");
    };
    const noticesIn = async () =>
      (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, w.withDot.id))).filter(
        (m) => (m.meta as { notice?: unknown }).notice,
      );
    await ask(ctx, false);
    expect(await reachedOf(ctx.runId)).toBe(false);
    const later = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e aí?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: later.runId, agentId: w.dot.id });
    await readAsRun(f.db, f.org.id, later.runId, await noticesIn());
    expect(await reachedOf(later.runId)).toBe(false);
    // The same, from an Eve that reached something: the asker and a later reader alike.
    const second = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pergunte de novo");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: second.runId, agentId: w.dot.id });
    await ask(second, true);
    expect(await reachedOf(second.runId)).toBe(true);
    const third = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e agora?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: third.runId, agentId: w.dot.id });
    await readAsRun(f.db, f.org.id, third.runId, await noticesIn());
    expect(await reachedOf(third.runId)).toBe(true);
  });

  test("a held message withheld from the run marks nothing: only what it gets with its words does", async () => {
    f = await setup();
    const { w } = await dotIn("dm");
    const reader = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    // Held to Bruno alone, in #finance: withheld where #general's readers read the answer.
    const writer = await reachedRun(w, [w.bruno.id]);
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: writer, hop: 1 },
      body: "segredo-209",
    });
    const [read] = await readAsRun(f.db, f.org.id, reader.runId, [held], {
      withheld: (m) => ({ ...m, body: WITHHELD_TEXT }),
    });
    expect(read?.body).toBe(WITHHELD_TEXT);
    expect(await reachedOf(reader.runId)).toBe(false);
  });
});

describe("round 18: the core (ADR 0283 §13)", () => {
  const reachedOf = async (runId: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;
  async function dmRun(w: Awaited<ReturnType<typeof world>>, body: string) {
    const r = await runOf(w.dot.id, w.bruno.id, w.withDot.id, body);
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: r.runId, agentId: w.dot.id });
    return r;
  }
  async function runRow(id: string) {
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!row) throw new Error("no run");
    return row;
  }
  /** Dot asks Eve (its owner's other personal agent) from `asker`; Eve's run answers. */
  async function askEve(w: Awaited<ReturnType<typeof world>>, asker: ToolContext) {
    const eve =
      (await f.db.select().from(schema.agents).where(eq(schema.agents.handle, "eve")))[0] ??
      (await personal(w.bruno.id, "Eve", "eve"));
    const asked = await use([createAskAgentToolSource()], asker, "ask_agent", { agent: "eve", question: "e o plano?" });
    if (asked.isError) throw new Error(asked.content);
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asker.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: eve.id });
    return { eve, row, targetRunId: row.targetRunId };
  }
  /** A routine run of Dot's, in its room, whose report goes to `deliverTo`. */
  async function routineRun(w: Awaited<ReturnType<typeof world>>, deliverTo: string) {
    const { openRoutineRoom } = await import("../src/routine-room");
    const room = await openRoutineRoom(f.db, f.org.id, w.dot.id, crypto.randomUUID());
    const brief = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: room.id,
      author: { type: "person", userId: w.bruno.id },
      body: "Vigie o plano.",
      meta: {
        routineBrief: {
          routineId: crypto.randomUUID(),
          routineRunId: crypto.randomUUID(),
          deliverTo: { channelId: deliverTo },
        },
      },
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: room.id,
        threadRootId: brief.id,
        triggerMessageId: brief.id,
        trigger: "mention",
        hop: 1,
        background: true,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.id, agentId: w.dot.id });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: w.dot.id,
      runId: run.id,
      channelId: room.id,
      threadRootId: brief.id,
      triggerMessageId: brief.id,
      background: true,
    };
    return ctx;
  }

  test("M1: a closed hand-off's question, its asker reached since, marks nothing", async () => {
    f = await setup();
    const w = await world();
    const asker = await dmRun(w, "@dot pergunte à eve");
    const { row } = await askEve(w, asker);
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "pronto", answeredAt: new Date(), reportedAt: new Date() })
      .where(eq(schema.agentConsultations.id, row.id));
    await markReached(f.db, f.org.id, asker.runId, { unknown: true });
    const reader = await dmRun(w, "@dot e aí?");
    const { handOffsFrom } = await import("../src/consultations");
    expect((await handOffsFrom(f.db, await runRow(reader.runId))).map((h) => h.id)).toEqual([row.id]);
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("L1: what the asker reached after asking reaches no one through the answer", async () => {
    f = await setup();
    const w = await world();
    const asker = await dmRun(w, "@dot pergunte à eve");
    const { eve, targetRunId } = await askEve(w, asker);
    await markReached(f.db, f.org.id, asker.runId, { unknown: true });
    await answers(targetRunId, eve.id, "o plano está pronto");
    const notices = (
      await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, w.withDot.id))
    ).filter((m) => (m.meta as { notice?: unknown }).notice);
    expect(notices.length).toBeGreaterThan(0);
    const reader = await dmRun(w, "@dot e aí?");
    await readAsRun(f.db, f.org.id, reader.runId, notices);
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("L2: a personal agent is shown its own earlier answer, admitted by the run that gave it", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    const asking = await runOf(scout.id, w.bruno.id, f.general.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o plano?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: w.dot.id });
    // Its run answered with a reply of its own (no outside content in it).
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "agent", agentId: w.dot.id, runId: row.targetRunId, hop: 2 },
      body: "o plano está pronto",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ replyMessageId: reply.id, status: "done" })
      .where(eq(schema.agentRuns.id, row.targetRunId));
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "o plano está pronto", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, row.id));
    const reader = await dmRun(w, "@dot o que você respondeu?");
    const { handedFor } = await import("../src/consultations");
    const [shown] = await handedFor(f.db, f.org.id, w.dot.id, w.bruno.id, reader.runId);
    expect([shown?.answer, shown?.answerHidden]).toEqual(["o plano está pronto", false]);
  });

  test("R5: another agent's notice in the history, rendered without its words, marks nothing", async () => {
    f = await setup();
    const w = await world();
    const reader = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    // A notice of @dev's about a consultation from #finance, in #general.
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dev");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dev", question: "e o deploy?" });
    const [row] = await f.db.select().from(schema.agentConsultations);
    if (!row) throw new Error("no consultation");
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "O scout respondeu.",
      meta: { notice: { kind: "consult_reply", text: "x", from: "@scout", refs: { consultationId: row.id } } },
    });
    const [runRowReader] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, reader.runId));
    if (!runRowReader) throw new Error("no run");
    await readAsRun(f.db, f.org.id, reader.runId, [notice], {
      unseen: (m) => Boolean(m.meta?.notice) && m.authorAgentId !== w.dot.id,
    });
    expect(await reachedOf(reader.runId)).toBe(false);
    // Read as its own (no `unseen`), the same notice reaches it: asked from #finance.
    await readAsRun(f.db, f.org.id, reader.runId, [notice]);
    expect(await reachedOf(reader.runId)).toBe(true);
  });

  test("M2: a routine run reading where its report goes stays unreached", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRun(w, w.withDot.id);
    const said = await say(w.bruno.id, w.withDot.id, "o plano é segredo-210");
    await readAsRun(f.db, f.org.id, routine.runId, [said]);
    expect(await reachedOf(routine.runId)).toBe(false);
  });

  test("M2: a routine's open hand-off, shown in its owner's DM where it reports, marks nothing", async () => {
    f = await setup();
    const w = await world();
    const routine = await routineRun(w, w.withDot.id);
    const asked = await use([createAskAgentToolSource()], routine, "ask_agent", {
      agent: "dev",
      question: "e o plano?",
    });
    expect(asked.isError).toBeFalsy();
    const reader = await dmRun(w, "@dot e a rotina?");
    const { handOffsFrom } = await import("../src/consultations");
    expect(await handOffsFrom(f.db, await runRow(reader.runId))).toHaveLength(1);
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("a quote whose source the run may not read, its excerpt stripped, marks nothing in its history", async () => {
    f = await setup();
    const w = await world();
    // Held to the owner alone, in #board (only they read it).
    const source = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.board.id,
      author: { type: "person", userId: f.owner.id },
      body: "a diretoria decide segredo-211",
      audience: [f.owner.id],
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "person", userId: w.bruno.id },
      body: "e isto?",
      meta: { replyTo: { messageId: source.id, excerpt: "a diretoria decide segredo-211" } },
    });
    const reader = await dmRun(w, "@dot o que acha?");
    const dot = (await f.db.select().from(schema.agents).where(eq(schema.agents.id, w.dot.id)))[0];
    if (!dot) throw new Error("no agent");
    const built = JSON.stringify(await buildRunContext(f.db, await runRow(reader.runId), dot, { maxMessages: 30 }));
    expect(built).not.toContain("segredo-211");
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("H1 (nineteenth round): a reached asker's question, its consultation expired with no answering run, reaches a later reader", async () => {
    f = await setup();
    const w = await world();
    const a = await dmRun(w, "@dot pergunte à eve");
    await markReached(f.db, f.org.id, a.runId, { unknown: true });
    const { row } = await askEve(w, a);
    expect(
      (await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.id, row.id)))[0]
        ?.askerReached,
    ).toBe(true);
    // Its wake never started: no answering run; it expired, and the notice quoting the question came back here.
    await f.db
      .update(schema.agentConsultations)
      .set({ targetRunId: null, status: "expired" })
      .where(eq(schema.agentConsultations.id, row.id));
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.withDot.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null },
      body: "A Eve não respondeu.",
      meta: {
        notice: {
          kind: "consult_reply",
          text: "x",
          from: "@eve",
          refs: { consultationId: row.id, question: "e o plano?" },
        },
      },
    });
    const b = await dmRun(w, "@dot e a eve?");
    await readAsRun(f.db, f.org.id, b.runId, [notice]);
    expect(await reachedOf(b.runId)).toBe(true);
    // handOffsFrom shows the open question by the same snapshot (reopened to be shown).
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "open" })
      .where(eq(schema.agentConsultations.id, row.id));
    const c = await dmRun(w, "@dot o que está aberto?");
    const { handOffsFrom } = await import("../src/consultations");
    expect(await handOffsFrom(f.db, await runRow(c.runId))).toHaveLength(1);
    expect(await reachedOf(c.runId)).toBe(true);
  });

  test("L2 (nineteenth round): a routine works where it reports only as notices go there: a whole brief, no confidential thread", async () => {
    f = await setup();
    const w = await world();
    // A brief that names no routine: its notices stay in its room, and so does its conversation.
    const partial = await routineRun(w, w.withDot.id);
    await f.db.execute(sql`update messages set meta = jsonb_set(meta, '{routineBrief}', (meta->'routineBrief') - 'routineId')
      where id = ${partial.triggerMessageId}::uuid`);
    await readAsRun(f.db, f.org.id, partial.runId, [await say(w.bruno.id, w.withDot.id, "segredo-212")]);
    expect(await reachedOf(partial.runId)).toBe(true);
    // A confidential thread: the same.
    const sealed = await routineRun(w, w.withDot.id);
    await f.db.insert(schema.confidentialThreads).values({
      orgId: f.org.id,
      rootMessageId: sealed.threadRootId,
      channelId: sealed.channelId,
    });
    await readAsRun(f.db, f.org.id, sealed.runId, [await say(w.bruno.id, w.withDot.id, "segredo-213")]);
    expect(await reachedOf(sealed.runId)).toBe(true);
  });

  test("L1 (twentieth round): an open question whose asker reached something after asking reaches no later reader", async () => {
    f = await setup();
    const w = await world();
    const a = await dmRun(w, "@dot pergunte à eve");
    await askEve(w, a);
    await markReached(f.db, f.org.id, a.runId, { unknown: true });
    const reader = await dmRun(w, "@dot o que está aberto?");
    const { handOffsFrom } = await import("../src/consultations");
    expect(await handOffsFrom(f.db, await runRow(reader.runId))).toHaveLength(1);
    expect(await reachedOf(reader.runId)).toBe(false);
  });

  test("L2 (twentieth round): what handedFor decides is taken in only when the caller shows it", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento?" });
    const reader = await dmRun(w, "@dot o que te pediram?");
    const { handedForRead } = await import("../src/consultations");
    const read = await handedForRead(f.db, f.org.id, w.dot.id, w.bruno.id, reader.runId);
    expect(read.items[0]?.question).toBe("o orçamento?");
    expect(await reachedOf(reader.runId)).toBe(false);
    await read.takeIn();
    expect(await reachedOf(reader.runId)).toBe(true);
  });

  test("H2 (twentieth round): words held to fewer people than the run keeps are withheld, someone who left since included", async () => {
    f = await setup();
    const w = await world();
    const reader = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot o que chegou?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    // Carla leaves #finance after the run took its audience: who reads it now is Bruno alone.
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, w.finance.id), eq(schema.channelMembers.userId, w.carla.id)));
    // A connector's call, a mail or a task held to who reads #finance now: Carla is no longer among them.
    const now = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    expect(now).not.toContain(w.carla.id);
    const got = await admitAndMark(f.db, f.org.id, reader.runId, [{ id: "mail", audience: now }], (r) => r);
    expect(got).toEqual([]);
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, reader.runId));
    expect(row?.personalAudience).toContain(w.carla.id);
    expect(row?.personalReached).toBe(false);
  });

  test("sealing a thread takes the audience lock, as every write that changes what a held run may publish (twentieth round)", async () => {
    f = await setup();
    const rows = rowsOf<{ name: string }>(
      await f.db.execute(
        sql`select tgname as name from pg_trigger where tgname = 'confidential_threads_audience_lock'`,
      ),
    );
    expect(rows.map((r) => r.name)).toEqual(["confidential_threads_audience_lock"]);
  });

  test("a reached run's reaction keeps the readers it was checked for: they see it, though the run narrowed since", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const said = await say(w.carla.id, w.finance.id, "fechou o orçamento");
    const { addAgentReaction } = await import("../src/context/feedback");
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "👍" }, f.pubsub, {
      runId: run.runId,
    });
    const readers = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    const [row] = await f.db
      .select()
      .from(schema.messageReactions)
      .where(eq(schema.messageReactions.messageId, said.id));
    expect(sorted(row?.audience ?? [])).toEqual(sorted(readers));
    // The run is held to Bruno alone afterwards: Carla, checked when it reacted, still sees it.
    await absorb(f.db, f.org.id, run.runId, { audience: [w.bruno.id] });
    const { reactionRowsOf, reactionsSeenBy } = await import("../src/messages");
    const rows = await reactionRowsOf(f.db, f.org.id, [said.id]);
    expect(reactionsSeenBy(rows, w.carla.id)).toHaveLength(1);
  });
});

describe("round 21: the core (ADR 0283 §13)", () => {
  const reachedOf = async (runId: string) =>
    (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)))[0]?.personalReached;
  async function runRow(id: string) {
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!row) throw new Error("no run");
    return row;
  }
  /** Dot's run in #finance, its audience taken while Carla still read it; then Carla leaves #finance. */
  async function financeRunCarlaLeft(w: Awaited<ReturnType<typeof world>>) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot o que chegou?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    expect((await runRow(run.runId)).personalAudience).toContain(w.carla.id);
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, w.finance.id), eq(schema.channelMembers.userId, w.carla.id)));
    return run;
  }
  const dotAgent = async (id: string) => {
    const [dot] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, id));
    if (!dot) throw new Error("no agent");
    return dot;
  };

  test("M1: a task event is withheld from a run that keeps a reader who left the place since", async () => {
    f = await setup();
    const w = await world();
    const task = await createIssue({ db: f.db }, { type: "person", userId: w.bruno.id }, f.org.id, {
      title: "Orçamento segredo-260",
      channelId: w.finance.id,
    });
    const event = { type: "issue.created", summary: `New issue #${task.number} (id ${task.id})`, issueId: task.id };
    const { routineEventAsRun } = await import("../src/personal-agents/routine-events");
    const routine = { id: null, agentId: w.dot.id, creatorUserId: w.bruno.id };
    const run = await financeRunCarlaLeft(w);
    const got = await routineEventAsRun(f.db, await runRow(run.runId), await dotAgent(w.dot.id), routine, event);
    expect(got).toMatchObject({ withheld: true });
    expect(JSON.stringify(got)).not.toContain(task.id);
  });

  test("M1: a chat event is withheld from a run that keeps a reader who left the place since", async () => {
    f = await setup();
    const w = await world();
    const run = await financeRunCarlaLeft(w);
    // Held to no audience of its own: only where it was said decides, and Carla no longer reads it.
    const said = await say(w.bruno.id, w.finance.id, "o segredo-261");
    const events = [{ messageId: said.id, channel: { id: w.finance.id }, text: "o segredo-261" }];
    const { chatEventsAsRun } = await import("../src/personal-agents/routine-events");
    expect((await chatEventsAsRun(f.db, { orgId: f.org.id, id: run.runId }, true, events)).events).toEqual([]);
  });

  test("M1: a rule given where a reader left since is withheld from a run that keeps them", async () => {
    f = await setup();
    const w = await world();
    const saving = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "sempre me chame de chefe-262");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: saving.runId, agentId: w.dot.id });
    const saved = await use([createContextToolSource(f.context)], saving, "remember", {
      kind: "rule",
      content: "Chamar o Bruno de chefe-262.",
    });
    expect(saved.isError).toBeFalsy();
    const [rule] = (await f.db.select().from(schema.contextItems)).filter((i) => i.kind === "rule");
    if (!rule) throw new Error("no rule");
    // Made of a run in #finance (admitted by the audience it kept) and placed there.
    const source = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot anote");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: source.runId, agentId: w.dot.id });
    // Placed in #finance by the run that saved it (admitted by its audience), and by where it was given.
    await f.db
      .update(schema.contextItems)
      .set({ sourceIds: [source.runId], channelIds: [w.finance.id] })
      .where(eq(schema.contextItems.id, rule.id));
    const { rulesForRun } = await import("../src/context/rules");
    const agent = { id: w.dot.id, ownerUserId: w.bruno.id, scope: "personal" };
    const before = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot oi");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: before.runId, agentId: w.dot.id });
    expect((await rulesForRun(f.db, await runRow(before.runId), agent)).text).toContain("chefe-262");
    const run = await financeRunCarlaLeft(w);
    expect((await rulesForRun(f.db, await runRow(run.runId), agent)).text).not.toContain("chefe-262");
  });

  test("M2: what was handed for the person is not shown when taking it in fails", async () => {
    f = await setup();
    const w = await world();
    const scout = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Scout", handle: "scout", credentialId: f.credential.id },
      MODEL,
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, w.finance.id, { agentId: scout.id });
    const asking = await runOf(scout.id, w.bruno.id, w.finance.id, "pergunte ao dot");
    await use([createAskAgentToolSource()], asking, "ask_agent", { agent: "dot", question: "o orçamento-263?" });
    const dot = await dotAgent(w.dot.id);
    const failing = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot e agora?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: failing.runId, agentId: w.dot.id });
    // The hand-off's notice in the DM is past its history: what was handed is shown only in its own section.
    await f.db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(schema.messages.channelId, w.withDot.id), sql`${schema.messages.meta} ? 'notice'`));
    // Taking in the question (marking the run reached by #finance) fails.
    await f.db.execute(
      sql.raw(`create function r21_fail() returns trigger language plpgsql as $$ begin
        if new.id = '${failing.runId}'::uuid and new.personal_reached and not old.personal_reached then
          raise exception 'take-in failed'; end if; return new; end $$`),
    );
    await f.db.execute(
      sql`create trigger r21_fail before update on agent_runs for each row execute function r21_fail()`,
    );
    const built = JSON.stringify(await buildRunContext(f.db, await runRow(failing.runId), dot, { maxMessages: 30 }));
    expect(built).not.toContain("orçamento-263");
    expect(await reachedOf(failing.runId)).toBe(false);
    // Taken in, the same question is shown.
    await f.db.execute(sql`drop trigger r21_fail on agent_runs`);
    const shown = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o que te pediram?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: shown.runId, agentId: w.dot.id });
    expect(JSON.stringify(await buildRunContext(f.db, await runRow(shown.runId), dot, { maxMessages: 30 }))).toContain(
      "orçamento-263",
    );
  });

  test("L1: an agent's restricted reaction from another run is not in a wider run's answer", async () => {
    f = await setup();
    const w = await world();
    const said = await say(w.bruno.id, w.finance.id, "fechou o orçamento-264");
    const { addAgentReaction } = await import("../src/context/feedback");
    const narrow = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: narrow.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, narrow.runId, { unknown: true });
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "👍" }, f.pubsub, {
      runId: narrow.runId,
      notify: false,
    });
    // A run whose answer reaches #general (Dora, the owner): Bruno and Carla's 👍 is not theirs to see.
    const wide = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: wide.runId, agentId: w.dot.id });
    const answered = await addAgentReaction(
      f.db,
      { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "🎉" },
      f.pubsub,
      { runId: wide.runId, notify: false },
    );
    const shown = JSON.stringify(answered.reactions);
    expect(shown).toContain("🎉");
    expect(shown).not.toContain("👍");
  });

  test("L2: an agent's reaction its message's author may not see notifies nobody, nor reaches the outside chat", async () => {
    f = await setup();
    const w = await world();
    const said = await say(w.carla.id, w.finance.id, "fechou o orçamento-265");
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, w.finance.id), eq(schema.channelMembers.userId, w.carla.id)));
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const { addAgentReaction } = await import("../src/context/feedback");
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "👍" }, f.pubsub, {
      runId: run.runId,
    });
    const [row] = await f.db
      .select()
      .from(schema.messageReactions)
      .where(eq(schema.messageReactions.messageId, said.id));
    expect(row?.audience).not.toContain(w.carla.id);
    const told = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, w.carla.id), eq(schema.notifications.kind, "reaction")));
    expect(told).toEqual([]);
    const { surfaceReactionOn } = await import("../src/surfaces/reactions");
    expect(await surfaceReactionOn(f.db, f.org.id, said.id)).toBeNull();
  });

  test("L3: a shared write is refused for a run it can't find in the item's workspace", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot lembre");
    const { HeldOnTheWay, sharedWriteGuard } = await import("../src/context/items");
    const item = {
      orgId: f.org.id,
      kind: "fact" as const,
      scopeType: "channel" as const,
      scopeId: w.withDot.id,
      agentId: w.dot.id,
      content: "x",
    };
    // Its own run, unreached, in its workspace: written.
    await f.db.transaction((tx) => sharedWriteGuard(run.runId, w.dot.id)(tx as never, item as never));
    // A run that isn't there, or one read under another workspace: refused.
    await expect(
      f.db.transaction((tx) => sharedWriteGuard(crypto.randomUUID(), w.dot.id)(tx as never, item as never)),
    ).rejects.toBeInstanceOf(HeldOnTheWay);
    await expect(
      f.db.transaction((tx) =>
        sharedWriteGuard(run.runId, w.dot.id)(tx as never, { ...item, orgId: crypto.randomUUID() } as never),
      ),
    ).rejects.toBeInstanceOf(HeldOnTheWay);
  });
});

describe("round 22: the core (ADR 0283 §13)", () => {
  async function runRow(id: string) {
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!row) throw new Error("no run");
    return row;
  }

  test("L1: another agent's restricted reaction is not in this agent's answer, whatever the run keeps", async () => {
    f = await setup();
    const w = await world();
    const said = await say(w.bruno.id, w.finance.id, "fechou o orçamento-270");
    const { addAgentReaction } = await import("../src/context/feedback");
    const eve = await personal(w.bruno.id, "Eve", "eve");
    const other = await runOf(eve.id, w.bruno.id, w.finance.id, "@eve reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: other.runId, agentId: eve.id });
    await markReached(f.db, f.org.id, other.runId, { unknown: true });
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: eve.id, reaction: "👍" }, f.pubsub, {
      runId: other.runId,
      notify: false,
    });
    // Dot's run keeps the same readers: Eve's 👍 is still not Dot's to answer with.
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    const answered = await addAgentReaction(
      f.db,
      { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "🎉" },
      f.pubsub,
      { runId: run.runId, notify: false },
    );
    expect(JSON.stringify(answered.reactions)).toContain("🎉");
    expect(JSON.stringify(answered.reactions)).not.toContain("👍");
  });

  test("L1: a run that keeps nobody is answered with no restricted reaction", async () => {
    f = await setup();
    const w = await world();
    const said = await say(w.bruno.id, w.finance.id, "fechou o orçamento-271");
    const { addAgentReaction } = await import("../src/context/feedback");
    const reached = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reached.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, reached.runId, { unknown: true });
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "👍" }, f.pubsub, {
      runId: reached.runId,
      notify: false,
    });
    const empty = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
    await f.db.update(schema.agentRuns).set({ personalAudience: [] }).where(eq(schema.agentRuns.id, empty.runId));
    const answered = await addAgentReaction(
      f.db,
      { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "🎉" },
      f.pubsub,
      { runId: empty.runId, notify: false },
    );
    expect(JSON.stringify(answered.reactions)).not.toContain("👍");
  });

  test("L2: a held file is read against the audience the run keeps, someone who left the place since included", async () => {
    f = await setup();
    const w = await world();
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: writer.runId,
    });
    // Held to who reads #finance once Carla left it.
    const reader = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot o plano?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: reader.runId, agentId: w.dot.id });
    expect((await runRow(reader.runId)).personalAudience).toContain(w.carla.id);
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, w.finance.id), eq(schema.channelMembers.userId, w.carla.id)));
    await absorb(f.db, f.org.id, writer.runId, {
      audience: await audienceOfAnchors(f.db, f.org.id, [w.finance.id]),
      reached: true,
    });
    const { filesAdmissible } = await import("../src/personal-agents/admit");
    expect([...(await filesAdmissible(f.db, f.org.id, reader.runId, [file.id]))]).toEqual([]);
    // A run that took its audience after Carla left reads it.
    const later = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot o plano?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: later.runId, agentId: w.dot.id });
    expect([...(await filesAdmissible(f.db, f.org.id, later.runId, [file.id]))]).toEqual([file.id]);
  });
});

describe("round 23: the core (ADR 0283 §13)", () => {
  async function runRow(id: string) {
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!row) throw new Error("no run");
    return row;
  }
  /** Dot's run in its owner's DM, held to Bruno, then to what it read for the owner alone: it keeps nobody. */
  async function keepsNobody(w: Awaited<ReturnType<typeof world>>) {
    const run = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot o que chegou?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await absorb(f.db, f.org.id, run.runId, { audience: [f.owner.id], reached: true });
    expect((await runRow(run.runId)).personalAudience).toEqual([]);
    return run;
  }

  test("a run that keeps nobody reads no held word", async () => {
    f = await setup();
    const w = await world();
    const run = await keepsNobody(w);
    expect(await admitAndMark(f.db, f.org.id, run.runId, [{ id: "mail", audience: [w.carla.id] }], (r) => r)).toEqual(
      [],
    );
  });

  test("a run that keeps nobody reads no held file", async () => {
    f = await setup();
    const w = await world();
    const brunoP = { type: "person" as const, userId: w.bruno.id };
    const file = await createArtifact(f.artifactDeps, brunoP, f.org.id, {
      title: "Plano",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plano" },
    });
    const writer = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot edite");
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: w.dot.id,
      runId: writer.runId,
    });
    await absorb(f.db, f.org.id, writer.runId, { audience: [w.carla.id], reached: true });
    const run = await keepsNobody(w);
    const { filesAdmissible } = await import("../src/personal-agents/admit");
    expect([...(await filesAdmissible(f.db, f.org.id, run.runId, [file.id]))]).toEqual([]);
  });

  test("the same agent's restricted reaction from another run is not in this run's answer", async () => {
    f = await setup();
    const w = await world();
    const said = await say(w.bruno.id, w.finance.id, "fechou o orçamento-280");
    const { addAgentReaction } = await import("../src/context/feedback");
    const reachedRun = async () => {
      const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot reaja");
      await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
      await markReached(f.db, f.org.id, run.runId, { unknown: true });
      return run;
    };
    const first = await reachedRun();
    await addAgentReaction(f.db, { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "👍" }, f.pubsub, {
      runId: first.runId,
      notify: false,
    });
    // The same readers, the same agent: still another run's.
    const second = await reachedRun();
    const answered = await addAgentReaction(
      f.db,
      { orgId: f.org.id, messageId: said.id, agentId: w.dot.id, reaction: "🎉" },
      f.pubsub,
      { runId: second.runId, notify: false },
    );
    expect(JSON.stringify(answered.reactions)).toContain("🎉");
    expect(JSON.stringify(answered.reactions)).not.toContain("👍");
  });
});

describe("round 24: the core (ADR 0283 §13)", () => {
  test("M1: everyone who reads a personal agent's reply gets its reactions and pins live", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, f.general.id, "@dot oi");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "olá a todos",
    });
    expect(reply.audience).toContain(w.carla.id);
    const reactions = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.reactions",
      channelId: f.general.id,
      messageId: reply.id,
      reactions: [],
    });
    expect(reactions(w.carla.id)).not.toBeNull();
    const pinned = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.pinned",
      channelId: f.general.id,
      messageId: reply.id,
      threadId: null,
      pinnedByUserId: w.bruno.id,
      pinnedAt: new Date().toISOString(),
    });
    expect(pinned(w.carla.id)).not.toBeNull();
    // Who else gets them is who reads #general (the channel's own subscription): an unreached run's reply is a
    // workspace agent's there (twenty-fifth round); a reached run's keeps its stored readers (round 25's tests).
  });

  test("M1: a reached run's own card, held for #finance, sends its updates to its agent's owner alone", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot prepare");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "Enviar o orçamento?",
      // No key the row keeps (the allowlist keeps a card's kind and state, thirty-third round): only its words.
      meta: { actionCard: { id: "c1", title: "Enviar o orçamento" } },
    });
    // Held: its audience has Carla in it, and its stored meta says nothing of the card.
    expect(card.audience).toContain(w.carla.id);
    const [stored] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, card.id));
    expect(stored?.meta).toEqual({});
    const view = await channelActivityForViewers(f.db, f.org.id, {
      type: "action_card.updated",
      channelId: w.finance.id,
      threadId: null,
      messageId: card.id,
      card: { id: "c1", state: "done" },
    });
    expect(view(w.bruno.id)).not.toBeNull();
    expect(view(w.carla.id)).toBeNull();
  });
});

describe("round 25: the core (ADR 0283 §13)", () => {
  async function replyIn(w: Awaited<ReturnType<typeof world>>, reached: boolean) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot oi");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    if (reached) await markReached(f.db, f.org.id, run.runId, { unknown: true });
    return insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "o orçamento fecha amanhã",
    });
  }
  const framesFor = async (channelId: string, messageId: string) => ({
    reactions: await channelActivityForViewers(f.db, f.org.id, {
      type: "message.reactions",
      channelId,
      messageId,
      reactions: [],
    }),
    pinned: await channelActivityForViewers(f.db, f.org.id, {
      type: "message.pinned",
      channelId,
      messageId,
      threadId: null,
      pinnedByUserId: f.owner.id,
      pinnedAt: new Date().toISOString(),
    }),
  });

  test("L2: someone who joins after an unreached run's reply gets its reactions and pins live", async () => {
    f = await setup();
    const w = await world();
    const reply = await replyIn(w, false);
    expect(reply.audience).not.toContain(w.dora.id);
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const { reactions, pinned } = await framesFor(w.finance.id, reply.id);
    expect(reactions(w.dora.id)).not.toBeNull();
    expect(pinned(w.dora.id)).not.toBeNull();
  });

  test("L2: someone who joins after a reached run's reply gets neither", async () => {
    f = await setup();
    const w = await world();
    const reply = await replyIn(w, true);
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const { reactions, pinned } = await framesFor(w.finance.id, reply.id);
    expect(reactions(w.dora.id)).toBeNull();
    expect(pinned(w.dora.id)).toBeNull();
    expect(reactions(w.carla.id)).not.toBeNull();
  });
});

describe("round 27: the core (ADR 0283 §13)", () => {
  /** A routine run of Dot's, its report to Bruno's DM with Dot, in the room of routine `routineId`. */
  async function routineRun(w: Awaited<ReturnType<typeof world>>, routineId: string) {
    const { openRoutineRoom } = await import("../src/routine-room");
    const room = await openRoutineRoom(f.db, f.org.id, w.dot.id, routineId);
    const brief = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: room.id,
      author: { type: "person", userId: w.bruno.id },
      body: "Vigie o plano.",
      meta: {
        routineBrief: { routineId, routineRunId: crypto.randomUUID(), deliverTo: { channelId: w.withDot.id } },
      },
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: w.dot.id,
        channelId: room.id,
        threadRootId: brief.id,
        triggerMessageId: brief.id,
        trigger: "mention",
        hop: 1,
        background: true,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.id, agentId: w.dot.id });
    return { runId: run.id, roomId: room.id };
  }
  async function item(agentId: string, channelId: string, sourceIds: string[], content: string) {
    const [row] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: agentId,
        agentId,
        subjectKey: "prazo",
        content,
        channelIds: [channelId],
        sourceIds,
        createdByKind: "agent",
        createdById: agentId,
      })
      .returning();
    if (!row) throw new Error("no item");
    return row;
  }

  test("a: a personal routine re-reads what it learned in its room", async () => {
    f = await setup();
    const w = await world();
    const routineId = crypto.randomUUID();
    const first = await routineRun(w, routineId);
    const learned = await item(w.dot.id, first.roomId, [first.runId], "O prazo é sexta-290.");
    const later = await routineRun(w, routineId);
    const { decideRunItems } = await import("../src/context/run-items");
    const decided = await decideRunItems(f.db, f.org.id, later.runId, [learned]);
    expect([...decided.admitted]).toEqual([learned.id]);
  });

  test("a: a personal agent re-reads what it learned in an agents' DM; with no run behind it, nothing", async () => {
    f = await setup();
    const w = await world();
    const eve = await personal(w.bruno.id, "Eve", "eve");
    const asker = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot pergunte à eve");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: asker.runId, agentId: w.dot.id });
    const asked = await use([createAskAgentToolSource()], asker, "ask_agent", { agent: "eve", question: "o prazo?" });
    expect(asked.isError).toBeFalsy();
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.askerRunId, asker.runId));
    if (!row?.targetRunId) throw new Error("no consulted run");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: row.targetRunId, agentId: eve.id });
    const learned = await item(eve.id, row.channelId, [row.targetRunId], "O prazo é sexta-291.");
    const unplaced = await item(eve.id, row.channelId, [], "O prazo é sexta-292.");
    const withEve = await openPersonAgentDm(f.db, f.org.id, w.bruno.id, eve.id);
    const later = await runOf(eve.id, w.bruno.id, withEve.id, "@eve o prazo?");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: later.runId, agentId: eve.id });
    const { decideRunItems } = await import("../src/context/run-items");
    const decided = await decideRunItems(f.db, f.org.id, later.runId, [learned, unplaced]);
    expect([...decided.admitted]).toEqual([learned.id]);
  });

  test("a: what a routine learned in its room is the one it consolidates into, not a copy", async () => {
    f = await setup();
    const w = await world();
    const routineId = crypto.randomUUID();
    const first = await routineRun(w, routineId);
    const learned = await item(w.dot.id, first.roomId, [first.runId], "O prazo é sexta-293.");
    const later = await routineRun(w, routineId);
    const { consolidateItem } = await import("../src/context/items");
    const { memoryJudging } = await import("../src/context/summaries");
    const res = await consolidateItem(
      f.db,
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: w.dot.id,
        agentId: w.dot.id,
        subject: "prazo",
        content: "O prazo é sexta-293.",
        channelIds: [later.roomId],
        sourceIds: [later.runId],
        trust: "high",
      },
      { ...memoryJudging(f.context, { db: f.db, agentId: w.dot.id, runId: later.runId }), semantic: false },
    );
    expect(res.action).not.toBe("created");
    expect(res.item.id).toBe(learned.id);
  });

  /** Dot's run in #finance (reached or not) and its reply; then Dora joins #finance. */
  async function financeReply(w: Awaited<ReturnType<typeof world>>, reached: boolean) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot oi");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    if (reached) await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "o orçamento fecha amanhã-294",
    });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    return { run, reply };
  }
  const created = (w: Awaited<ReturnType<typeof world>>, reply: { id: string; agentRunId: string | null }) =>
    channelActivityForViewers(f.db, f.org.id, {
      type: "message.created",
      channelId: w.finance.id,
      messageId: reply.id,
      agentRunId: reply.agentRunId,
    });
  /** Dot's run answering in #board, which only the owner reads (not Bruno, Dot's owner): reached or not. */
  async function boardRun(w: Awaited<ReturnType<typeof world>>, reached: boolean) {
    const run = await runOf(w.dot.id, f.owner.id, w.board.id, "@dot some");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    expect((await runRow(run.runId)).personalAudience).not.toContain(w.bruno.id);
    if (reached) await markReached(f.db, f.org.id, run.runId, { unknown: true });
    return channelActivityForViewers(f.db, f.org.id, {
      type: "agent.intent",
      channelId: w.board.id,
      threadId: null,
      runId: run.runId,
      agentId: w.dot.id,
      text: "vou somar o orçamento-295",
    });
  }
  async function runRow(id: string) {
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!row) throw new Error("no run");
    return row;
  }

  test("d: someone who joined after an unreached run's reply gets it and its progress live", async () => {
    f = await setup();
    const w = await world();
    const { reply } = await financeReply(w, false);
    // This filter lets the frame through to her; delivery itself still goes only to who subscribes to #finance.
    expect((await created(w, reply))(w.dora.id)).not.toBeNull();
    // Its progress words are no longer cut for its owner outside its audience (the frame is the owner's alone anyway).
    expect(JSON.stringify((await boardRun(w, false))(w.bruno.id))).toContain("orçamento-295");
  });

  test("d: someone who joined after a reached run's reply gets neither its reply nor its progress words", async () => {
    f = await setup();
    const w = await world();
    const { reply } = await financeReply(w, true);
    expect((await created(w, reply))(w.dora.id)).toBeNull();
    expect((await created(w, reply))(w.carla.id)).not.toBeNull();
    const progress = (await boardRun(w, true))(w.bruno.id);
    expect(progress).not.toBeNull();
    expect(JSON.stringify(progress)).not.toContain("orçamento-295");
  });

  test("c: filtering the audit by someone else's personal agent finds none of the rows that name it as via", async () => {
    f = await setup();
    const w = await world();
    await f.db.insert(schema.auditLog).values({
      orgId: f.org.id,
      actorType: "person",
      actorId: w.bruno.id,
      action: "proposal.accepted",
      targetType: "proposal",
      targetId: crypto.randomUUID(),
      details: { via: w.dot.id },
    });
    const { listAudit } = await import("../src/agent-audit");
    const { rows } = await listAudit(f.db, f.owner.id, f.org.id, { via: w.dot.id });
    expect(rows).toEqual([]);
  });
});

describe("round 29: the core (ADR 0283 §13)", () => {
  async function teamProposal(w: Awaited<ReturnType<typeof world>>, sourceRunId: string | null) {
    const [p] = await f.db
      .insert(schema.contextProposals)
      .values({
        orgId: f.org.id,
        target: "org_context",
        proposedByAgentId: w.dot.id,
        sourceRunId,
        baseHash: "x",
        proposedText: "O deploy é às sextas-300.",
        diff: "+O deploy é às sextas-300.",
        rationale: "visto em conversa",
      })
      .returning();
    if (!p) throw new Error("no proposal");
    return p;
  }

  test("M3: a personal agent's team proposal with no run behind it is withheld from the list and from a decision", async () => {
    f = await setup();
    const w = await world();
    const p = await teamProposal(w, null);
    const { decideProposal, listProposals } = await import("../src/context/proposals");
    const listed = await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" });
    expect(listed.map((r) => r.id)).not.toContain(p.id);
    await expect(decideProposal(f.db, f.owner.id, f.org.id, p.id, "accept")).rejects.toThrow();
  });

  test("M3: a personal agent's team proposal is listed while its run passes the gate, withheld once it reached", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem isso para o time");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    const p = await teamProposal(w, run.runId);
    const { listProposals } = await import("../src/context/proposals");
    const ids = async () => (await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" })).map((r) => r.id);
    expect(await ids()).toContain(p.id);
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    expect(await ids()).not.toContain(p.id);
  });

  test("M3: a team proposal a personal run makes keeps the run it came from, and is listed", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, f.general.id, "guardem isso para o time");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    const saved = await use([createContextToolSource(f.context)], run, "remember", {
      content: "O deploy é às sextas-301.",
      for: "team",
    });
    expect(saved.isError).toBeFalsy();
    const [p] = await f.db.select().from(schema.contextProposals);
    expect(p?.sourceRunId).toBe(run.runId);
    const { listProposals } = await import("../src/context/proposals");
    expect((await listProposals(f.db, f.owner.id, f.org.id, { status: "pending" })).map((r) => r.id)).toContain(
      p?.id ?? "",
    );
  });
});

describe("round 31: the core (ADR 0283 §13)", () => {
  test("a: a reached run's say_now line is held to its audience: its words out of band, no live frame to who joins later", async () => {
    f = await setup();
    const w = await world();
    const ctx = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: ctx.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, ctx.runId, { unknown: true });
    const said = await use([createSayNowToolSource({})], ctx, "say_now", { text: "Vou somar o segredo-310 do email." });
    expect(said.isError).toBeFalsy();
    const [line] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, w.finance.id), eq(schema.messages.authorAgentId, w.dot.id)));
    expect(line?.audience).not.toBeNull();
    expect(line?.audience).not.toContain(w.dora.id);
    expect(line?.body).not.toContain("segredo-310");
    // Who joins later gets no live frame of it: it goes to who it was checked for.
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const live = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.created",
      channelId: w.finance.id,
      messageId: line?.id ?? "",
      agentRunId: null,
    });
    expect(live(w.dora.id)).toBeNull();
    // Nor does her history hold it; Bruno, who it was checked for, reads it.
    expect(JSON.stringify(await listMessages(f.db, w.dora.id, f.org.id, w.finance.id))).not.toContain("segredo-310");
    expect(JSON.stringify(await listMessages(f.db, w.bruno.id, f.org.id, w.finance.id))).toContain("segredo-310");
  });

  test("a: a reached run's reply is left out of a later joiner's history; an unreached run's is theirs too (R4)", async () => {
    f = await setup();
    const w = await world();
    const reply = async (reached: boolean, body: string) => {
      const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot resuma");
      await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
      if (reached) await markReached(f.db, f.org.id, run.runId, { unknown: true });
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: w.finance.id,
        author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
        body,
      });
    };
    await reply(true, "o segredo-311 do email");
    await reply(false, "o resumo-312 do canal");
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const dora = JSON.stringify(await listMessages(f.db, w.dora.id, f.org.id, w.finance.id));
    expect(dora).not.toContain("segredo-311");
    expect(dora).toContain("resumo-312");
    expect(JSON.stringify(await listMessages(f.db, w.carla.id, f.org.id, w.finance.id))).toContain("segredo-311");
  });
});

describe("round 33: the core (ADR 0283 §13)", () => {
  async function dmRun(w: Awaited<ReturnType<typeof world>>) {
    const run = await runOf(w.dot.id, w.bruno.id, w.withDot.id, "@dot me lembra");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    return run;
  }
  const lines = async () =>
    (await f.db.select().from(schema.messages)).filter(
      (m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "follow_up",
    );

  test("a: a personal run's follow-up, held, keeps its state and fires at its time with its note", async () => {
    f = await setup();
    const w = await world();
    const run = await dmRun(w);
    const { createFollowUpToolSource, wakeFollowUp } = await import("../src/follow-through");
    const set = await use([createFollowUpToolSource({})], run, "follow_up", {
      minutes: 30,
      note: "Ver o deploy-330 e contar.",
      about: "ver o deploy-330",
    });
    expect(set.isError).toBeFalsy();
    const [line] = await lines();
    expect(line?.audience).not.toBeNull();
    expect(line?.meta.notice).toMatchObject({ kind: "follow_up", refs: { state: "pending", runId: run.runId } });
    expect(JSON.stringify(line?.meta)).not.toContain("deploy-330");
    const woke = await wakeFollowUp({ db: f.db, pubsub: f.pubsub }, f.org.id, line?.id ?? "");
    expect(woke).not.toBeNull();
    const [after] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, line?.id ?? ""));
    expect(after?.meta.notice).toMatchObject({ refs: { state: "done" } });
    // What it is about stays out of band, whole.
    const { heldWordsForRun } = await import("../src/personal-agents/held-text");
    const [full] = await heldWordsForRun(f.db, f.org.id, [after as never], [line?.id ?? ""]);
    expect(JSON.stringify((full as unknown as { meta: unknown }).meta)).toContain("ver o deploy-330");
  });

  test("a: a personal run's follow-up can be canceled, and its owner's lists show what it was about", async () => {
    f = await setup();
    const w = await world();
    const run = await dmRun(w);
    const { canceledReturns, cancelFollowUp, createFollowUpToolSource } = await import("../src/follow-through");
    const set = await use([createFollowUpToolSource({})], run, "follow_up", {
      minutes: 30,
      note: "Ver o deploy-331.",
      about: "ver o deploy-331",
    });
    expect(set.isError).toBeFalsy();
    const [line] = await lines();
    await cancelFollowUp({ db: f.db, pubsub: f.pubsub }, w.bruno.id, f.org.id, line?.id ?? "");
    const [after] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, line?.id ?? ""));
    expect(after?.meta.notice).toMatchObject({ refs: { state: "canceled", canceledBy: w.bruno.id } });
    const canceled = await canceledReturns(f.db, w.bruno.id, f.org.id, new Date(Date.now() - 60_000));
    expect(canceled.map((c) => c.about)).toEqual(["ver o deploy-331"]);
  });

  test("b: a personal run's say_now line, held, is still its own: its text and its run read back for pacing", async () => {
    f = await setup();
    const w = await world();
    const run = await dmRun(w);
    const said = await use([createSayNowToolSource({})], run, "say_now", { text: "Vou olhar a linha-332 agora." });
    expect(said.isError).toBeFalsy();
    const { linesSaid } = await import("../src/say-now");
    const row = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId)))[0];
    if (!row) throw new Error("no run");
    const lines = await linesSaid(f.db, row);
    expect(lines.map((l) => l.text)).toEqual(["Vou olhar a linha-332 agora."]);
    // Said once: a second line is the first one again (its pacing reads the line back).
    const again = await use([createSayNowToolSource({})], run, "say_now", { text: "Outra coisa." });
    expect(again.content).toContain("linha-332");
  });

  test("g: a person's decision stands when the run its notice is for widened since: the notice is skipped", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot proponha");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const row = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId)))[0];
    if (!row) throw new Error("no run");
    const { deliverNoticeIfHeard, deliverNoticeToRun } = await import("../src/run-resume");
    const notice = { kind: "proposal_result" as const, text: "Aceito.", refs: { runId: run.runId } };
    await expect(f.db.transaction((tx) => deliverNoticeToRun(tx, row, notice))).rejects.toThrow();
    expect(await f.db.transaction((tx) => deliverNoticeIfHeard(tx, row, notice))).toBeNull();
  });
});

describe("round 35: the core (ADR 0283 §13)", () => {
  async function financeFollowUps(w: Awaited<ReturnType<typeof world>>) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot me lembra");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    const { createFollowUpToolSource } = await import("../src/follow-through");
    for (const n of [1, 2]) {
      const set = await use([createFollowUpToolSource({})], run, "follow_up", {
        minutes: 30,
        note: `Ver o deploy-35${n}.`,
        about: `ver o deploy-35${n}`,
      });
      expect(set.isError).toBeFalsy();
    }
    return (await f.db.select().from(schema.messages)).filter(
      (m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "follow_up",
    );
  }

  test("b: a held follow-up still settles after someone joins its conversation: canceled, or fired", async () => {
    f = await setup();
    const w = await world();
    const [one, two] = await financeFollowUps(w);
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    const { cancelFollowUp, wakeFollowUp } = await import("../src/follow-through");
    await cancelFollowUp({ db: f.db, pubsub: f.pubsub }, w.bruno.id, f.org.id, one?.id ?? "");
    await wakeFollowUp({ db: f.db, pubsub: f.pubsub }, f.org.id, two?.id ?? "").catch(() => null);
    const states = await f.db
      .select()
      .from(schema.messages)
      .where(sql`${schema.messages.id} in (${one?.id}::uuid, ${two?.id}::uuid)`);
    const of = (id?: string) =>
      (states.find((m) => m.id === id)?.meta.notice as { refs?: { state?: string } } | undefined)?.refs?.state;
    expect(of(one?.id)).toBe("canceled");
    expect(of(two?.id)).not.toBe("pending");
  });

  test("a: an answer relayed for a workspace agent's run, held, is not a later joiner's in history nor live", async () => {
    f = await setup();
    const w = await world();
    const asking = await runOf(f.agent.id, w.bruno.id, w.finance.id, "@dev pergunte ao dot");
    const readers = await audienceOfAnchors(f.db, f.org.id, [w.finance.id]);
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null, forRunId: asking.runId },
      body: "O Dot respondeu: o segredo-350.",
      audience: readers,
      meta: { notice: { kind: "consult_reply", text: "o segredo-350", from: "@dot", refs: { runId: asking.runId } } },
    });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    expect(JSON.stringify(await listMessages(f.db, w.dora.id, f.org.id, w.finance.id))).not.toContain("segredo-350");
    expect(JSON.stringify(await listMessages(f.db, w.carla.id, f.org.id, w.finance.id))).toContain("segredo-350");
    const live = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.created",
      channelId: w.finance.id,
      messageId: reply.id,
      agentRunId: null,
    });
    expect(live(w.dora.id)).toBeNull();
  });

  /** A reached run's card in #finance (held to Bruno and Carla), then Dora joins #finance. */
  async function heldCardAfterJoin(w: Awaited<ReturnType<typeof world>>, meta: Record<string, unknown>) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot prepare");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "Um card",
      meta,
    });
    await addChannelMember(f.db, w.bruno.id, f.org.id, w.finance.id, { userId: w.dora.id });
    return card;
  }

  const KINDS: [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "actionCard",
      { kind: "workspace_action", state: "pending", title: "segredo-a" },
      { state: "done", title: "segredo-a2" },
    ],
    ["question", { state: "open", text: "segredo-q" }, { state: "answered", answer: "segredo-q2" }],
    ["secretRequest", { status: "pending", label: "segredo-s" }, { status: "done" }],
    ["feedbackOffer", { state: "open", text: "segredo-f" }, { state: "sent" }],
    ["codeSuggestion", { status: "open", summary: "segredo-c" }, { status: "opened" }],
    ["calendarProposal", { status: "pending", title: "segredo-p" }, { status: "accepted" }],
    ["missionSuggestion", { status: "open", text: "segredo-m" }, { status: "accepted" }],
    ["usageWait", { resetsAt: "2026-12-11T00:00:00.000Z", why: "segredo-u" }, { ended: true }],
    ["threadStart", { replies: 1 }, { replies: 2 }],
  ];

  for (const [key, before, patch] of KINDS)
    test(`R16: a held ${key} changes after someone joins; its words stay with who it was checked for`, async () => {
      f = await setup();
      const w = await world();
      const card = await heldCardAfterJoin(w, { [key]: before });
      await f.db.execute(sql`update messages set meta = jsonb_set(meta, ${`{${key}}`}::text[],
        coalesce(meta->${key}::text, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb) where id = ${card.id}::uuid`);
      const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, card.id));
      expect(row?.audience).not.toContain(w.dora.id);
      const { heldWordsForRun } = await import("../src/personal-agents/held-text");
      const [full] = await heldWordsForRun(f.db, f.org.id, [row as NonNullable<typeof row>], [card.id]);
      expect(((full?.meta ?? {}) as Record<string, Record<string, unknown>>)[key]).toMatchObject({
        ...before,
        ...patch,
      });
      expect(JSON.stringify(await listMessages(f.db, w.dora.id, f.org.id, w.finance.id))).not.toContain("segredo");
    });

  test("R16: every card event on a held message reaches who it was checked for, never who joined since", async () => {
    f = await setup();
    const w = await world();
    const card = await heldCardAfterJoin(w, { actionCard: { kind: "workspace_action", state: "pending" } });
    const at = { channelId: w.finance.id, threadId: null, messageId: card.id };
    const frames = [
      { type: "action_card.updated", ...at, card: {} },
      { type: "agent.proposal.updated", ...at, state: "superseded" },
      { type: "calendar.proposal.updated", ...at, proposal: {} },
      { type: "code.suggestion", ...at, suggestion: {} },
      { type: "feedback_offer.updated", ...at, offer: {} },
      { type: "device_wait.updated", ...at, card: {} },
      { type: "question.answered", channelId: w.finance.id, threadId: null, question: { messageId: card.id } },
      { type: "secret.updated", channelId: w.finance.id, threadId: null, secretRequest: { messageId: card.id } },
    ];
    for (const frame of frames) {
      const view = await channelActivityForViewers(f.db, f.org.id, frame as never);
      expect([frame.type, view(w.dora.id)]).toEqual([frame.type, null]);
      // Its agent's own card: its owner, who it was checked for, gets it.
      expect([frame.type, view(w.bruno.id) === null]).toEqual([frame.type, false]);
    }
  });
});

describe("round 37: the core (ADR 0283 §13)", () => {
  test("a: a reached run's held usage note is found by its run: resumed, then canceled", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot analise");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const note = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "Respondo quando o plano voltar.",
      meta: { usageWait: { code: "plan_limit", runId: run.runId, resetsAt: new Date().toISOString() } },
    });
    const row = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId)))[0];
    if (!row) throw new Error("no run");
    const { usageWaitCanceled, usageWaitNoteEnded } = await import("../src/usage-pause");
    await usageWaitNoteEnded({ db: f.db }, row, true);
    const wait = async () =>
      ((await f.db.select().from(schema.messages).where(eq(schema.messages.id, note.id)))[0]?.meta.usageWait ??
        {}) as Record<string, unknown>;
    expect(await wait()).toMatchObject({ runId: run.runId, ended: true });
    await usageWaitNoteEnded({ db: f.db }, row, false);
    await usageWaitCanceled({ db: f.db }, row);
    expect(await wait()).toMatchObject({ canceled: true });
  });

  test("c: whose words a message is can't be changed after it is written", async () => {
    f = await setup();
    const w = await world();
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot oi");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: null, hop: 1, stretchId: null, forRunId: run.runId },
      body: "Vou olhar.",
      meta: { sayNow: { runId: run.runId }, notice: { kind: "follow_up", text: "x", refs: { runId: run.runId } } },
    });
    const other = crypto.randomUUID();
    for (const path of ["{sayNow,runId}", "{notice,kind}", "{notice,refs,runId}", "{notice,refs,wake}"]) {
      const out = await f.db
        .execute(sql`update messages set meta = jsonb_set(meta, ${path}::text[], ${JSON.stringify(path.includes("kind") ? "consult_reply" : other)}::jsonb)
          where id = ${said.id}::uuid`)
        .then(() => "written")
        .catch((e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);
      expect([path, out.includes("message.meta_immutable")]).toEqual([path, true]);
    }
  });
});

describe("round 39: the core (ADR 0283 §13)", () => {
  /** A reached run of Dot's in #finance and its held usage note. */
  async function heldNote(w: Awaited<ReturnType<typeof world>>, usageWait: Record<string, unknown> = {}) {
    const run = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot analise");
    await ensurePersonalAudience(f.db, { orgId: f.org.id, id: run.runId, agentId: w.dot.id });
    await markReached(f.db, f.org.id, run.runId, { unknown: true });
    const note = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: w.finance.id,
      author: { type: "agent", agentId: w.dot.id, runId: run.runId, hop: 1 },
      body: "Respondo quando o plano voltar.",
      meta: { usageWait: { code: "plan_limit", runId: run.runId, why: "segredo-390", ...usageWait } },
    });
    const row = (await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId)))[0];
    if (!row) throw new Error("no run");
    return { run: row, note };
  }
  async function heldWait(id: string) {
    const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, id));
    const { heldWordsForRun } = await import("../src/personal-agents/held-text");
    const [full] = await heldWordsForRun(f.db, f.org.id, [row as NonNullable<typeof row>], [id]);
    return ((full?.meta ?? {}) as Record<string, Record<string, unknown>>).usageWait ?? {};
  }

  test("B: a key the writer removes from a held note goes from what is held too; its words stay", async () => {
    f = await setup();
    const w = await world();
    const { run, note } = await heldNote(w);
    const { usageWaitNoteEnded } = await import("../src/usage-pause");
    await usageWaitNoteEnded({ db: f.db }, run, true);
    expect(await heldWait(note.id)).toMatchObject({ ended: true });
    await usageWaitNoteEnded({ db: f.db }, run, false);
    const after = await heldWait(note.id);
    expect(after).not.toHaveProperty("ended");
    expect(after).toMatchObject({ why: "segredo-390", runId: run.id });
  });

  test("B: a held note handed on to the run waiting next is no longer ended", async () => {
    f = await setup();
    const w = await world();
    const next = await runOf(w.dot.id, w.bruno.id, w.finance.id, "@dot e agora?");
    await f.db.update(schema.agentRuns).set({ status: "waiting_input" }).where(eq(schema.agentRuns.id, next.runId));
    const { run, note } = await heldNote(w, { ended: true, runIds: [next.runId] });
    const { usageNoteHandOn } = await import("../src/usage-pause");
    await usageNoteHandOn({ db: f.db }, run);
    const after = await heldWait(note.id);
    expect(after).not.toHaveProperty("ended");
    expect(after).toMatchObject({ runId: next.runId, why: "segredo-390" });
  });

  test("C1: a held work end keeps its dotted error code", async () => {
    f = await setup();
    const [row] = rowsOf<{ kept: unknown }>(
      await f.db.execute(
        sql`select held_meta_redacted('{"workEnd":{"status":"failed","errorCode":"run.too_many_tool_calls"}}'::jsonb) as kept`,
      ),
    );
    expect(row?.kept).toEqual({ workEnd: { status: "failed", errorCode: "run.too_many_tool_calls" } });
  });
});
