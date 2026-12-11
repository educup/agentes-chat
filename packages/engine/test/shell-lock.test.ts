import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { insertMessage, locksTurn, RIGHT_HAND, turnLock } from "../src";
import { SANDBOX_FILES_SCOPE, SANDBOX_SCOPE } from "../src/sandbox-scope";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const runId = "run-without-a-row";

const computer = async (commands: boolean) => {
  const [machine] = await f.db
    .insert(schema.machines)
    .values({
      orgId: f.org.id,
      name: "Workstation",
      access: { folders: [], tools: { claude: true, codex: true, commands } },
    })
    .returning();
  if (!machine) throw new Error("no machine");
  return machine;
};

const thinksOn = async (machineId: string | null, brain = "claude_code") => {
  await f.db.update(schema.agents).set({ brain, machineId }).where(eq(schema.agents.id, f.agent.id));
  const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  if (!agent) throw new Error("no agent");
  return agent;
};

const grantRunCode = () =>
  f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId: f.agent.id, scope: SANDBOX_SCOPE });

describe("a computer turn's shell lock (ADR 0252 addendum)", () => {
  test("Run code off locks a computer-brain agent's turn; on, it keeps its shell", async () => {
    f = await setup();
    const machine = await computer(true);
    const agent = await thinksOn(machine.id);
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(true);
    await grantRunCode();
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(false);
    // Read fresh each turn: taking the grant away locks the very next turn.
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(true);
  });

  test("the computer's Commands switch off locks it even with Run code on", async () => {
    f = await setup();
    await grantRunCode();
    const on = await computer(true);
    const off = await computer(false);
    const agent = await thinksOn(on.id);
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(false);
    // The turn's own computer decides, not only the agent's.
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId, machineId: off.id })).toBe(true);
    expect(await locksTurn(f.db, await thinksOn(off.id, "codex"), { orgId: f.org.id, runId })).toBe(true);
  });

  test("a connection's grant of the same name never unlocks", async () => {
    f = await setup();
    const machine = await computer(true);
    const agent = await thinksOn(machine.id);
    const [connection] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "github",
        label: "GitHub",
        toolPrefix: "github",
        serverUrl: "https://mcp.example.com",
        authType: "none",
      })
      .returning();
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: connection?.id, scope: SANDBOX_SCOPE });
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(true);
  });

  test("a model agent is never locked by it, and the right hand always is", async () => {
    f = await setup();
    expect(await locksTurn(f.db, f.agent, { orgId: f.org.id, runId })).toBe(false);
    await grantRunCode();
    expect(await locksTurn(f.db, { ...f.agent, builtin: RIGHT_HAND }, { orgId: f.org.id, runId })).toBe(true);
  });

  test("a model agent's computer turn (a mission's Claude Code) locks when that computer's Commands switch is off", async () => {
    f = await setup();
    const on = await computer(true);
    const off = await computer(false);
    const turn = { orgId: f.org.id, runId, computer: true };
    // No Run code grant: that half stays a computer-brain agent's, so nothing it had before is taken away.
    expect(await locksTurn(f.db, f.agent, { ...turn, machineId: on.id })).toBe(false);
    expect(await locksTurn(f.db, f.agent, { ...turn, machineId: off.id })).toBe(true);
  });
});

describe("Files only (ADR 0252 addendum 2026-12-03)", () => {
  const grantFiles = () =>
    f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId: f.agent.id, scope: SANDBOX_FILES_SCOPE });

  test("files without Run code locks to its files; Run code over it keeps the shell; neither locks to our tools", async () => {
    f = await setup();
    const machine = await computer(true);
    const agent = await thinksOn(machine.id);
    expect(await turnLock(f.db, agent, { orgId: f.org.id, runId })).toBe("chat");
    await grantFiles();
    expect(await turnLock(f.db, agent, { orgId: f.org.id, runId })).toBe("files");
    // No shell either way: the turn-end judge never nudges it toward one.
    expect(await locksTurn(f.db, agent, { orgId: f.org.id, runId })).toBe(true);
    await grantRunCode();
    expect(await turnLock(f.db, agent, { orgId: f.org.id, runId })).toBeNull();
  });

  test("the computer's Commands switch, the right hand and an app's run stay locked to our tools", async () => {
    f = await setup();
    await grantFiles();
    const off = await computer(false);
    const agent = await thinksOn(off.id);
    expect(await turnLock(f.db, agent, { orgId: f.org.id, runId })).toBe("chat");
    expect(await turnLock(f.db, { ...agent, builtin: RIGHT_HAND }, { orgId: f.org.id, runId })).toBe("chat");
    // A model agent's grants decide nothing about a CLI.
    expect(await turnLock(f.db, f.agent, { orgId: f.org.id, runId })).toBeNull();
  });
});

describe("an outside-fed run is locked to our tools (ADR 0252 addendum 2026-12-09)", () => {
  const runOn = async (triggerMessageId: string, background = false) => {
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: triggerMessageId,
        triggerMessageId,
        trigger: "mention",
        hop: 1,
        status: "running",
        background,
      })
      .returning();
    if (!run) throw new Error("no run");
    return run.id;
  };

  const routineRun = async (webhook: boolean) => {
    const brief = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Inbound",
      meta: {
        background: true,
        routineBrief: {
          routineId: crypto.randomUUID(),
          routineRunId: crypto.randomUUID(),
          name: "Inbound",
          creatorUserId: f.owner.id,
          deliverTo: { channelId: f.general.id, threadId: null },
          access: "act",
          report: "when_new",
          trigger: webhook ? "webhook" : "schedule",
          dueAt: new Date().toISOString(),
          ...(webhook ? { webhook: true } : {}),
        },
      },
    });
    return runOn(brief.id, true);
  };

  test("a webhook's routine run and the teammate run it asks get no shell; a person's and a schedule's keep theirs", async () => {
    f = await setup();
    await grantRunCode();
    const agent = await thinksOn((await computer(true)).id);
    const lock = (id: string) => turnLock(f.db, agent, { orgId: f.org.id, runId: id });

    const hooked = await routineRun(true);
    expect(await lock(hooked)).toBe("chat");
    // The teammate it asks inherits the webhook's text through the chain (`walkRoot`).
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: hooked, hop: 1 },
      body: "@dev run this for the customer",
    });
    expect(await lock(await runOn(ask.id))).toBe("chat");

    expect(await lock(await routineRun(false))).toBeNull();
    const mine = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "run the tests",
    });
    expect(await lock(await runOn(mine.id))).toBeNull();
  });
});
