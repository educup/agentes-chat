import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  caches,
  createMissionRunToolSource,
  decideApproval,
  insertMessage,
  LOCAL_TOOL_CARDS,
  localMcpTool,
  localToolPrompt,
  ownMcpFields,
  SANDBOX_FILES_SCOPE,
  SANDBOX_SCOPE,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

async function running(fx: Fixture) {
  const trigger = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId: fx.owner.id },
    body: "add the meeting notes",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return { orgId: fx.org.id, agentId: fx.agent.id, runId: run.id };
}

const level = async (fx: Fixture, approvalsLevel: "always" | "risky" | "never") => {
  await fx.db.update(schema.agents).set({ approvalsLevel }).where(eq(schema.agents.id, fx.agent.id));
  caches.agents.delete(`${fx.org.id}:${fx.agent.id}`);
};

const call = (tool: string, input: Record<string, unknown> = { title: "Standup" }, id = "toolu_1") => ({
  tool_name: tool,
  input,
  tool_use_id: id,
});
const parse = (s: string | null) => (s === null ? null : (JSON.parse(s) as Record<string, unknown>));

test("only another server's tools are local: never our bridge's, never Claude Code's own", () => {
  expect(localMcpTool("mcp__notes__add_note")).toEqual({ server: "notes", tool: "add_note" });
  expect(localMcpTool("mcp__agentes__post_message")).toBeNull();
  expect(localMcpTool("Bash")).toBeNull();
});

test("a local MCP tool asks a person by the agent's level, waits on its card, and Aprovar sempre keeps the tool", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub };
  const ctx = await running(f);
  const ask = async (args: Record<string, unknown>) => parse(await localToolPrompt(deps, ctx, args));

  // Not one of these tools: the usual prompt decides.
  expect(await localToolPrompt(deps, ctx, call("Bash", { command: "ls" }))).toBeNull();

  // "Só o que é arriscado": the first call opens a card and waits; asked again, the same card.
  const first = await ask(call("mcp__notes__add_note"));
  expect(first).toMatchObject({ status: "pending" });
  const id = String(first?.request_id);
  expect(await ask(call("mcp__notes__add_note"))).toEqual(first);
  expect(await ask({ request_id: id })).toEqual(first);
  const [row] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
  expect(row).toMatchObject({ tool: "mcp__notes__add_note", runId: ctx.runId, status: "pending" });
  expect(row?.messageId).toBeString();
  expect(row?.approveAlways).toEqual({ tool: "mcp__notes__add_note", actions: [] });

  // Approved for good: this call runs now, and the next ones of the tool run without asking.
  await decideApproval(deps, f.owner.id, f.org.id, id, { decision: "approve", always: true });
  expect(await ask({ request_id: id })).toEqual({ behavior: "allow" });
  const [done] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
  expect(done?.executedAt).toBeInstanceOf(Date);
  expect(await ask(call("mcp__notes__add_note", { title: "Retro" }, "toolu_2"))).toEqual({ behavior: "allow" });
  // Another tool of the same server still asks.
  expect(await ask(call("mcp__notes__delete_note", { id: 1 }, "toolu_3"))).toMatchObject({ status: "pending" });

  // "Sempre perguntar": every call asks, the tool's rule left aside, and no card offers to keep it.
  await level(f, "always");
  const always = await ask(call("mcp__notes__add_note", { title: "Plan" }, "toolu_4"));
  expect(always).toMatchObject({ status: "pending" });
  const [strict] = await f.db
    .select()
    .from(schema.approvals)
    .where(eq(schema.approvals.id, String(always?.request_id)));
  expect(strict?.approveAlways).toBeNull();
  await decideApproval(deps, f.owner.id, f.org.id, String(always?.request_id), {
    decision: "refuse",
    reason: "not now",
  });
  expect(await ask({ request_id: String(always?.request_id) })).toMatchObject({ behavior: "deny", code: "person" });

  // "Nunca perguntar": it runs.
  await level(f, "never");
  expect(await ask(call("mcp__notes__delete_note", { id: 2 }, "toolu_5"))).toEqual({ behavior: "allow" });
});

test("a run opens at most so many cards for these tools in a row", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub };
  const ctx = await running(f);
  for (let i = 0; i < LOCAL_TOOL_CARDS; i++) {
    expect(parse(await localToolPrompt(deps, ctx, call("mcp__notes__add_note", { n: i }, `t${i}`)))).toMatchObject({
      status: "pending",
    });
  }
  expect(parse(await localToolPrompt(deps, ctx, call("mcp__notes__add_note", { n: 99 }, "t99")))).toMatchObject({
    behavior: "deny",
    code: "tooMany",
  });
  // Another run's card ids are unknown here.
  const other = await running(f);
  const [mine] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.runId, ctx.runId));
  expect(await localToolPrompt(deps, other, { request_id: mine?.id })).toBeNull();
});

test("the run's prompt asks for these tools with Run code off; at Files only, edits outside its folders are refused", async () => {
  f = await setup();
  const ctx = await running(f);
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
  await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
  const tctx = {
    db: f.db,
    ...ctx,
    channelId: f.general.id,
    threadRootId: run?.threadRootId ?? "",
    triggerMessageId: run?.triggerMessageId ?? null,
    bridge: { machineId: "machine-of-the-agent" },
  } as never;
  const prompt = (await createMissionRunToolSource({ pubsub: f.pubsub } as never).tools(tctx)).find(
    (t) => t.name === "permission_prompt",
  );
  if (!prompt) throw new Error("no prompt");
  const ask = async (args: Record<string, unknown>) => String((await prompt.execute(args, tctx)).content);
  // The owner's servers follow their own setting: a card, by the approvals level, with Run code off.
  expect(parse(await ask(call("mcp__notes__add_note")))).toMatchObject({ status: "pending" });
  // The shell stays off.
  expect(await ask(call("Bash", { command: "npm install" }))).toContain(
    "Running commands on this computer is turned off",
  );
  await f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId: f.agent.id, scope: SANDBOX_FILES_SCOPE });
  expect(await ask(call("Edit", { file_path: "/etc/hosts" }))).toContain("edit files only in your own folders");
  expect(await ask(call("Bash", { command: "npm install" }))).toContain("running commands is turned off");
  await f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId: f.agent.id, scope: SANDBOX_SCOPE });
  expect(await ask(call("Edit", { file_path: "/etc/hosts" }))).not.toContain("edit files only");
});

test("a run an app's message started loads none of the owner's servers, at every approvals level (ADR 0252)", async () => {
  f = await setup();
  const mac = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Mac", ...RUNNER });
  await f.db
    .update(schema.agents)
    .set({ brain: "claude_code", ownMcpMachineId: mac.machineId, ownMcpServers: [{ name: "notes" }] })
    .where(eq(schema.agents.id, f.agent.id));
  const mine = await running(f);
  const appId = Bun.randomUUIDv7();
  const posted = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "app", appId },
    body: "add a note for me",
    meta: { app: { id: appId, name: "Support bot", color: "graphite" }, readOutside: true },
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: posted.id,
      triggerMessageId: posted.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  const outside = { orgId: f.org.id, agentId: f.agent.id, runId: run?.id ?? "" };
  const fields = (ctx: typeof mine) =>
    ownMcpFields(
      { db: f.db },
      { ...ctx, session: { machineId: mac.machineId } },
      { id: f.agent.id, handle: "dev" },
      false,
    );
  for (const approvals of ["always", "risky", "never"] as const) {
    await level(f, approvals);
    expect(await fields(mine)).toEqual({ localMcp: { servers: [{ name: "notes" }] } });
    expect(await fields(outside)).toEqual({
      withheld: [{ name: "notes", why: expect.stringContaining("integration app"), reason: "app" }],
    });
  }
});

test("a run a webhook's calls feed loads none of the owner's servers either, at every approvals level", async () => {
  f = await setup();
  const mac = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Mac", ...RUNNER });
  await f.db
    .update(schema.agents)
    .set({ brain: "claude_code", ownMcpMachineId: mac.machineId, ownMcpServers: [{ name: "notes" }] })
    .where(eq(schema.agents.id, f.agent.id));
  const outside = await webhookRun(f);
  for (const approvals of ["always", "risky", "never"] as const) {
    await level(f, approvals);
    expect(
      await ownMcpFields(
        { db: f.db },
        { ...outside, session: { machineId: mac.machineId } },
        { id: f.agent.id, handle: "dev" },
        false,
      ),
    ).toEqual({ withheld: [{ name: "notes", why: expect.stringContaining("webhook"), reason: "webhook" }] });
  }
});

test("a tool hidden from the agent is refused with the reason, at every approvals level, and opens no card", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub };
  const ctx = await running(f);
  await f.db
    .update(schema.agents)
    .set({ ownMcpServers: [{ name: "team.notes", hidden: ["delete_all"] }] })
    .where(eq(schema.agents.id, f.agent.id));
  for (const l of ["never", "risky", "always"] as const) {
    await level(f, l);
    // Claude Code names the server's tools with each character outside [A-Za-z0-9_-] as `_`.
    const out = parse(await localToolPrompt(deps, ctx, call("mcp__team_notes__delete_all")));
    expect(out).toMatchObject({ behavior: "deny", code: "hidden" });
    expect(String(out?.message)).toContain("delete_all of team_notes is hidden from you");
  }
  expect(await f.db.select().from(schema.approvals).where(eq(schema.approvals.runId, ctx.runId))).toEqual([]);
  // Its other tools follow the approvals level as before.
  await level(f, "never");
  expect(parse(await localToolPrompt(deps, ctx, call("mcp__team_notes__search")))).toEqual({ behavior: "allow" });
});

/** A routine's run that a plain webhook's calls feed (`fedByWebhook`). */
async function webhookRun(fx: Fixture) {
  const brief = {
    routineId: crypto.randomUUID(),
    routineRunId: crypto.randomUUID(),
    name: "Desk",
    creatorUserId: fx.owner.id,
    deliverTo: { channelId: fx.general.id, threadId: null },
    access: "act",
    report: "when_new",
    trigger: "event",
    webhook: true,
    dueAt: new Date().toISOString(),
  };
  const fired = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId: fx.owner.id },
    body: "Desk",
    meta: { routineBrief: brief, background: true },
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: fired.id,
      triggerMessageId: fired.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      background: true,
    })
    .returning();
  if (!run) throw new Error("no run");
  return { orgId: fx.org.id, agentId: fx.agent.id, runId: run.id };
}

test("on a run a webhook's calls feed, a local MCP tool never runs unasked nor by a rule kept for good", async () => {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub };
  const ctx = await webhookRun(f);
  const ask = async (args: Record<string, unknown>) => parse(await localToolPrompt(deps, ctx, args));
  await f.db.insert(schema.approvalRules).values({
    orgId: f.org.id,
    agentId: f.agent.id,
    connectionId: null,
    tool: "mcp__billing__refund",
    action: "",
    createdByUserId: f.owner.id,
  });

  // "Só o que é arriscado": the rule doesn't cover it, and the card offers no "Aprovar sempre".
  const asked = await ask(call("mcp__billing__refund", { id: "ch_1" }));
  expect(asked).toMatchObject({ status: "pending" });
  const [card] = await f.db
    .select()
    .from(schema.approvals)
    .where(eq(schema.approvals.id, String(asked?.request_id)));
  expect(card?.approveAlways).toBeNull();

  // "Nunca perguntar": refused, with words to pass on.
  await level(f, "never");
  expect(await ask(call("mcp__billing__refund", { id: "ch_2" }, "toolu_2"))).toMatchObject({
    behavior: "deny",
    code: "outside",
  });
  // A person's own run is untouched.
  expect(parse(await localToolPrompt(deps, await running(f), call("mcp__billing__refund", { id: "ch_4" })))).toEqual({
    behavior: "allow",
  });
});
