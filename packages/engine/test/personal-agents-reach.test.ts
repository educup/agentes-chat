import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  agentSearchChannels,
  assignHandle,
  confidentialMessageIds,
  createAgent,
  createAskAgentToolSource,
  createChannel,
  createChatToolSource,
  createContextToolSource,
  createToolGateway,
  deleteAccount,
  indexSource,
  insertMessage,
  markThreadConfidential,
  openDm,
  openPersonAgentDm,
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
import { personalPostRefusal } from "../src/personal-agents/posting";
import { addMember, type Fixture, setup } from "./fixtures";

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

  test("an account deleted: archived first, so its row outlives the owner", async () => {
    f = await setup();
    const w = await world();
    expect(await deleteAccount(f.db, w.bruno.id)).toBe(true);
    const dot = await agentRow(w.dot.id);
    expect(dot?.archivedAt).not.toBeNull();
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
    const { ownersAgentsPrompt } = await import("../src/personal-agents/consult");
    const prompt = await ownersAgentsPrompt(f.db, f.org.id, w.bruno.id, w.dot.id);
    expect(prompt).toContain("@echo");
    expect(prompt).not.toContain("@pip");
    expect(prompt).not.toContain("@dot");
  });
});
