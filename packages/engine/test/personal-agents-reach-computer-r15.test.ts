import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION, QUIET_LOG_PROTOCOL } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  createAgent,
  createChannel,
  createFileArtifact,
  createToolGateway,
  insertMessage,
  openPersonAgentDm,
  setPersonalAgentReach,
  type ToolContext,
  type ToolSource,
  updateComputerDevice,
} from "../src";
import { sessionFor } from "../src/brains/select";
import { clearCaches } from "../src/cache";
import { uploadComposioFiles } from "../src/connectors/mcp";
import { localToolPrompt, ownMcpFields } from "../src/local-mcp";
import {
  computerWriteReaders,
  hostLog,
  ownerPrivateComputer,
  PERSONAL_WORKSPACE_REFUSAL,
  personalWorkspaceOwner,
  QUIET_LOG_REFUSAL,
  recordPersonalWorkspace,
} from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached, storedAudience } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL, boundedPolicyOf } from "../src/personal-agents/tool-policy";
import { machineScope } from "../src/right-hand-seats";
import { SANDBOX_SCOPE } from "../src/sandbox-scope";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

/*
 * ADR 0283 §13, fifteenth round, computers and tools: every request to a computer is judged on the machine it goes to
 * and for the audience it establishes; a saved CLI session is admitted as its runs ended; side effects recheck after
 * admission; a computer that held a personal workspace stays kept from others; host logs, local servers and the git
 * proxy carry none of a personal run's words.
 */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});
const fx = () => {
  if (!f) throw new Error("no fixture");
  return f;
};

/** The fixture's agent as its owner's personal agent, and their DM. */
async function personal() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

async function runIn(
  channelId: string,
  agentId = fx().agent.id,
  extra: Partial<typeof schema.agentRuns.$inferInsert> = {},
) {
  const trigger = await insertMessage(fx().db, {
    orgId: fx().org.id,
    channelId,
    author: { type: "person", userId: fx().owner.id },
    body: "oi",
  });
  const [run] = await fx()
    .db.insert(schema.agentRuns)
    .values({
      orgId: fx().org.id,
      agentId,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      ...extra,
    })
    .returning();
  if (!run) throw new Error("no run");
  const ctx: ToolContext = {
    db: fx().db,
    orgId: fx().org.id,
    agentId,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  return { run, ctx };
}

/** Carla and #finance, which the owner and Carla read. */
async function finance() {
  const carla = await addMember(fx().db, fx().org.id, "member", "carla");
  const channel = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "finance", visibility: "private" });
  await addChannelMember(fx().db, fx().owner.id, fx().org.id, channel.id, { userId: carla.id });
  return { carla, channel };
}

async function computer(pairedBy: string, over: Partial<typeof schema.machines.$inferInsert> = {}) {
  const [m] = await fx()
    .db.insert(schema.machines)
    .values({
      orgId: fx().org.id,
      name: `Box ${crypto.randomUUID().slice(0, 6)}`,
      pairedByUserId: pairedBy,
      protocol: MACHINE_PROTOCOL_VERSION,
      access: { folders: [], tools: { claude: true, codex: true, commands: true } },
      ...over,
    })
    .returning();
  if (!m) throw new Error("no machine");
  return m;
}

async function homeOn(agentId: string, machineId: string) {
  await fx().db.update(schema.agents).set({ brain: "claude_code", machineId }).where(eq(schema.agents.id, agentId));
  await fx()
    .db.insert(schema.agentScopes)
    .values({ orgId: fx().org.id, agentId, scope: SANDBOX_SCOPE })
    .onConflictDoNothing();
  clearCaches();
}

const hub = (protocol = MACHINE_PROTOCOL_VERSION) =>
  ({
    status: async (id: string) => ({ id, orgId: fx().org.id, name: "Box", online: true, protocol }),
    agentsChanged: async () => {},
  }) as never;

/** A trusted computer source with `tools`, each answering `answer`. */
const computerSource = (name: string, tools: string[], answer = "done"): ToolSource => ({
  name,
  tools: async () =>
    tools.map((tool) => ({
      name: tool,
      description: tool,
      scope: "",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: answer }),
    })),
});
async function call(source: ToolSource, ctx: ToolContext, name: string, input: Record<string, unknown> = {}) {
  const r = await createToolGateway({ sources: [source] }).invoke(ctx, {
    toolUseId: `tu_${crypto.randomUUID()}`,
    name,
    input,
  });
  if (r.type !== "result") throw new Error(`expected a result, got ${r.type}`);
  return r.output as { content: string; isError?: boolean; data?: { code?: string } };
}

describe("fifteenth round: the audience a computer's call establishes (C2, R3)", () => {
  test("a call refused once it read a computer is refused before it reads: the run stays as it was", async () => {
    f = await setup();
    await personal();
    const { carla, channel } = await finance();
    const { ctx } = await runIn(channel.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
    const refused = await call(computerSource("sandbox", ["run_code"]), ctx, "run_code", { command: "cat notes.md" });
    expect(refused).toMatchObject({ isError: true, data: { code: "personal_agent.tool_refused" } });
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    expect((await storedAudience(fx().db, fx().org.id, ctx.runId))?.sort()).toEqual([fx().owner.id, carla.id].sort());
    // Waiting for a device with a note (a card others read): its note goes out before anything is read there, so an
    // unreached run waits as a workspace agent would (nineteenth round); a reached one is refused before it waits.
    const devices = computerSource("devices", ["wait_for_device"]);
    expect((await call(devices, ctx, "wait_for_device", { device: "pixel", note: "o saldo" })).isError).toBeFalsy();
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    expect(await call(devices, ctx, "wait_for_device", { device: "pixel", note: "o saldo" })).toMatchObject({
      data: { code: "personal_agent.tool_refused" },
    });
    expect((await call(devices, ctx, "wait_for_device", { device: "pixel" })).isError).toBeFalsy();
  });
});

describe("fifteenth round: the machine a request actually goes to (C3, C10)", () => {
  test("every source's request is judged on its machine: a workspace agent is kept out of a personal workspace, a personal run is held to its owner", async () => {
    f = await setup();
    const dm = await personal();
    const mine = await computer(fx().owner.id);
    await homeOn(fx().agent.id, mine.id);
    const ops = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Ops", handle: "ops" },
      { model: "claude-sonnet-5-5" },
    );
    const theirs = await runIn(fx().general.id, ops.id);
    // Named by id, prefix or as a seat, a profile or a person's apps: whatever chose it, the machine decides.
    await expect(machineScope(hub(), { ...theirs.ctx, db: fx().db }, mine.id)).rejects.toThrow(
      PERSONAL_WORKSPACE_REFUSAL,
    );
    const own = await runIn(dm.id);
    const scope = await machineScope(hub(), { ...own.ctx, db: fx().db }, mine.id);
    expect(scope).toMatchObject({ id: fx().agent.id, quiet: true });
    expect(await heldReached(fx().db, fx().org.id, own.ctx.runId)).toEqual([fx().owner.id]);
    // A request that reads nothing there (a screen's layout) holds no run.
    const layout = await runIn(dm.id);
    await machineScope(hub(), { ...layout.ctx, db: fx().db }, mine.id, false);
    expect(await heldReached(fx().db, fx().org.id, layout.ctx.runId)).toBeNull();
  });

  test("a write is checked on the machine it is dispatched to, not the turn's: home elsewhere, or a device named by id", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const mine = await computer(fx().owner.id);
    const hers = await computer(carla.id);
    await homeOn(fx().agent.id, hers.id);
    const { ctx } = await runIn(fx().general.id);
    // Its turn on the owner's computer, its writes to Carla's (its home): refused.
    expect(await computerWriteReaders({ path: "a.md" }, { ...ctx, bridge: { machineId: mine.id } })).toBeNull();
    // Named by id, the owner's own private computer: its owner reads it.
    expect(await computerWriteReaders({ path: "a.md", computer: mine.id }, ctx)).toEqual([fx().owner.id]);
  });
});

describe("fifteenth round: computer_status marks only what it read (C8)", () => {
  test("a self-marking tool's call holds nothing by itself", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const out = await call(
      computerSource("sandbox", ["computer_status"], "You have no computer."),
      ctx,
      "computer_status",
    );
    expect(out.isError).toBeFalsy();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("fifteenth round: a computer's own servers (C5)", () => {
  test("a personal agent's turn loads none, and a call or a card's answer for one runs nothing", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const fields = await ownMcpFields({ db: fx().db }, ctx, { id: fx().agent.id, handle: "dev" }, false);
    expect(fields).toEqual({});
    const denied = JSON.parse(
      (await localToolPrompt({ db: fx().db }, ctx, { tool_name: "mcp__notes__read", input: {} })) ?? "{}",
    );
    expect(denied).toMatchObject({ behavior: "deny", code: "personal" });
    const answer = JSON.parse(
      (await localToolPrompt({ db: fx().db }, ctx, {
        tool_name: "mcp__notes__read",
        request_id: crypto.randomUUID(),
      })) ?? "{}",
    );
    expect(answer).toMatchObject({ behavior: "deny", code: "personal" });
  });
});

describe("fifteenth round: host logs (C6)", () => {
  test("a personal agent's requests ask for a quiet log; an older runner only on its owner's private computer", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const mine = await computer(fx().owner.id);
    const hers = await computer(carla.id);
    const at = { orgId: fx().org.id, agentId: fx().agent.id };
    expect(await hostLog(fx().db, at, hers.id, QUIET_LOG_PROTOCOL)).toEqual({ quiet: true });
    expect(await hostLog(fx().db, at, hers.id, QUIET_LOG_PROTOCOL - 1)).toEqual({
      quiet: true,
      refusal: QUIET_LOG_REFUSAL,
    });
    expect(await hostLog(fx().db, at, mine.id, QUIET_LOG_PROTOCOL - 1)).toEqual({ quiet: true });
    const ops = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Ops", handle: "ops" },
      { model: "claude-sonnet-5-5" },
    );
    expect(await hostLog(fx().db, { ...at, agentId: ops.id }, hers.id, 1)).toEqual({ quiet: false });
  });
});

describe("fifteenth round: uploads recheck after admission (C11, R3)", () => {
  test("a file that held the run as it was read goes to no app: nothing uploaded", async () => {
    f = await setup();
    const dm = await personal();
    const { channel } = await finance();
    await setPersonalAgentReach({ db: fx().db }, fx().owner.id, fx().org.id, fx().agent.id, {
      channels: { mode: "some", ids: [channel.id] },
      dms: { mode: "mentioned" },
    });
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Orçamento",
      name: "saldo.csv",
      bytes: new TextEncoder().encode("saldo,4210\n"),
      channelId: channel.id,
    });
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id] });
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    const uploads: unknown[] = [];
    const out = await uploadComposioFiles(
      {
        client: {
          uploadFile: async (x: unknown) => {
            uploads.push(x);
            return "key";
          },
        } as never,
        artifacts: f.artifactDeps,
      },
      ctx,
      { toolkit: "drive", version: "1", actions: ["DRIVE_UPLOAD"] } as never,
      { name: "upload", inputSchema: { properties: { file: { type: "string", file_uploadable: true } } } },
      { file: file.id },
    );
    expect(uploads).toEqual([]);
    expect(out).toBe(`${BOUNDED_TOOL_REFUSAL} Nothing was uploaded.`);
  });
});

describe("fifteenth round: a saved CLI session (C1)", () => {
  test("is resumed only when every run that thought in it is admitted as it ended; resuming carries what they reached", async () => {
    f = await setup();
    await personal();
    // #notes, which only the owner reads, until Carla joins.
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    const session = crypto.randomUUID();
    const done = { status: "done" as const, brainSessionId: session, finishedAt: new Date() };
    // An earlier run there read its owner's private words from elsewhere: held to them alone, reached.
    const before = await runIn(notes.id, fx().agent.id, done);
    await absorb(fx().db, fx().org.id, before.ctx.runId, { audience: [fx().owner.id], reached: true });
    const [agent] = await fx().db.select().from(schema.agents).where(eq(schema.agents.id, fx().agent.id));
    if (!agent) throw new Error("no agent");
    const pick = async (runId: string) => {
      const [run] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
      if (!run) throw new Error("no run");
      return sessionFor(fx().db, agent, run, "claude_code", notes.id, crypto.randomUUID(), null, {}, new Date());
    };
    // A run answering its owner alone resumes it, and is reached as that run was.
    const mine = await runIn(notes.id);
    const resumed = await pick(mine.ctx.runId);
    expect(resumed.id).toBe(session);
    expect(await heldReached(fx().db, fx().org.id, mine.ctx.runId)).toEqual([fx().owner.id]);
    await fx()
      .db.update(schema.agentRuns)
      .set({ status: "done", finishedAt: new Date() })
      .where(eq(schema.agentRuns.id, mine.ctx.runId));
    // Carla joins: a run answering her too may not read that transcript, so a fresh session, and nothing taken in.
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const wider = await runIn(notes.id);
    const fresh = await pick(wider.ctx.runId);
    expect(fresh.id).not.toBe(session);
    expect(await heldReached(fx().db, fx().org.id, wider.ctx.runId)).toBeNull();
  });
});

describe("fifteenth round: what the sweep missed (C9)", () => {
  test("a skill's file, a Drive file taken apart and a checkout update write to the computer: checked on its readers", async () => {
    for (const name of ["read_skill_file", "review_media", "wait_for_code"]) {
      const def = { name } as ToolDefinition;
      registerToolSource(def, "a-built-in-source");
      expect(boundedPolicyOf(def, {})).toBe("audience-aware");
    }
  });
});

describe("fifteenth round: a computer that becomes shared (C4)", () => {
  test("stays kept from others once it held a personal workspace, and a personal run working there stops", async () => {
    f = await setup();
    await personal();
    const mine = await computer(fx().owner.id);
    await homeOn(fx().agent.id, mine.id);
    const { ctx } = await runIn(fx().general.id);
    // It writes there: the computer is recorded as its owner's workspace.
    expect(await computerWriteReaders({ path: "a.md" }, ctx)).toEqual([fx().owner.id]);
    // Recorded in a table of its own, not in the audit log.
    expect(
      (await fx().db.select().from(schema.machinePersonalWorkspaces)).map((w) => [w.machineId, w.ownerUserId]),
    ).toEqual([[mine.id, fx().owner.id]]);
    await fx()
      .db.insert(schema.runToolTokens)
      .values({
        orgId: fx().org.id,
        agentId: fx().agent.id,
        machineId: mine.id,
        runId: ctx.runId,
        tokenHash: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    await updateComputerDevice({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, mine.id, {
      belongsToWorkspace: true,
    });
    const [run] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    expect(run?.status).not.toBe("running");
    // The workspace's now, it still holds the owner's workspace: other agents are kept out until it is cleaned.
    expect(await personalWorkspaceOwner(fx().db, fx().org.id, mine.id)).toBe(fx().owner.id);
  });
});

describe("fifteenth round: a computer's personal workspace, recorded in its own table (C4)", () => {
  test("a computer another owner's agent wrote on is no one else's private computer, re-paired or not", async () => {
    f = await setup();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const box = await computer(fx().owner.id, { audienceMode: "owner", spillOwn: false, spillFirst: false });
    expect(await ownerPrivateComputer(fx().db, fx().org.id, fx().owner.id, box.id)).toBe(true);
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: box.id,
      owner: carla.id,
      agentId: fx().agent.id,
    });
    expect(await ownerPrivateComputer(fx().db, fx().org.id, fx().owner.id, box.id)).toBe(false);
    expect(await personalWorkspaceOwner(fx().db, fx().org.id, box.id)).toBe(carla.id);
    expect(await fx().db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, box.id))).toEqual([]);
  });
});
