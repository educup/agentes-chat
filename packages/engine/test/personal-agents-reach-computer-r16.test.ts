import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  agentScopeFromDb,
  type BrainTurn,
  callTurnThroughDrops,
  createChannel,
  createToolGateway,
  guardPersonalHost,
  insertMessage,
  openPersonAgentDm,
  type ToolContext,
  type ToolSource,
  updateComputerDevice,
} from "../src";
import { clearCaches } from "../src/cache";
import { workspaceDevices } from "../src/device-resolve";
import { startDeviceWait } from "../src/device-waits";
import { MachineDroppedError } from "../src/machines";
import {
  carryPersonalWorkspace,
  computerUseRefusal,
  computerWriteRefusal,
  PERSONAL_HOST_REFUSAL,
  PERSONAL_WORKSPACE_REFUSAL,
  personalWorkspaceOwner,
  recordPersonalWorkspace,
  turnStillAllowed,
} from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { bindSession, sessionAdmitted } from "../src/personal-agents/session-admit";
import { boundedPolicyOf, readUnlessReached } from "../src/personal-agents/tool-policy";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

/*
 * ADR 0283 §13, sixteenth round, computers and tools: a personal agent's turn goes only to its owner's private computer
 * and is taken over only as it would be sent now; a computer about to be shared is fenced first; whose workspace a
 * computer holds is checked for every caller; sessions are admitted by every run that ever thought in them; reads that
 * feed refused side effects mark nothing; approved connector answers are marked as direct ones.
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

async function personal() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

async function runIn(channelId: string, agentId = fx().agent.id) {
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
  clearCaches();
}

const turnOf = (ctx: ToolContext, machineId: string): BrainTurn => ({
  runId: ctx.runId,
  orgId: ctx.orgId,
  agentId: ctx.agentId,
  channelId: ctx.channelId,
  threadRootId: null,
  system: "You are Dev. The owner's private words.",
  messages: [{ role: "user", content: "oi" }],
  tools: [],
  trigger: "oi",
  session: { id: crypto.randomUUID(), resume: false, machineId, cwd: "" },
});

describe("sixteenth round: a personal agent's turn and its host (H1, M6)", () => {
  test("goes only to its owner's private computer, whatever its profile: elsewhere it ends before anything is sent", async () => {
    f = await setup();
    const dm = await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const shared = await computer(carla.id);
    const mine = await computer(fx().owner.id);
    const sent: BrainTurn[] = [];
    const inner = {
      kind: "claude_code" as const,
      async *run(turn: BrainTurn) {
        sent.push(turn);
        yield { type: "done" as const, text: "ok" };
      },
    };
    const brain = guardPersonalHost(fx().db, inner);
    const { ctx } = await runIn(dm.id);
    const events = [];
    for await (const e of brain.run(turnOf(ctx, shared.id), {} as never)) events.push(e);
    expect(events).toEqual([
      { type: "error", code: "personal_host", message: PERSONAL_HOST_REFUSAL, retryable: false },
    ]);
    expect(sent).toEqual([]);
    await homeOn(fx().agent.id, mine.id);
    for await (const _ of brain.run(turnOf(ctx, mine.id), {} as never));
    expect(sent).toHaveLength(1);
  });

  test("a dropped turn is taken over only as it would be sent now: a computer shared meanwhile stops it there", async () => {
    f = await setup();
    const dm = await personal();
    const mine = await computer(fx().owner.id);
    await homeOn(fx().agent.id, mine.id);
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id] });
    const request = { runId: ctx.runId, permissions: { mode: "work" as const } };
    expect(await turnStillAllowed(fx().db, mine.id, request)).toBe(true);
    await fx().db.update(schema.machines).set({ belongsToWorkspace: true }).where(eq(schema.machines.id, mine.id));
    expect(await turnStillAllowed(fx().db, mine.id, request)).toBe(false);
    // The drop loop asks before it takes the turn over again.
    const calls: Record<string, unknown>[] = [];
    const hub = {
      call: async (_m: string, req: Record<string, unknown>) => {
        calls.push(req);
        if (calls.length === 1) throw new MachineDroppedError("Box");
        return { runId: ctx.runId, final: { type: "done", text: "ok" } };
      },
      status: async () => ({ online: true, protocol: MACHINE_PROTOCOL_VERSION }),
      wake: async () => {},
    };
    await expect(
      callTurnThroughDrops(hub as never, mine.id, { ...request, kind: "claude_code" } as never, {
        waitMs: 50,
        recheck: () => turnStillAllowed(fx().db, mine.id, request),
      }),
    ).rejects.toBeInstanceOf(MachineDroppedError);
    expect(calls.filter((c) => c.reattach === true)).toEqual([]);
  });

  test("a change that opens the computer to others stops a personal run working there before it is written", async () => {
    f = await setup();
    const dm = await personal();
    const mine = await computer(fx().owner.id);
    await homeOn(fx().agent.id, mine.id);
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: mine.id,
      owner: fx().owner.id,
      agentId: fx().agent.id,
    });
    const { ctx } = await runIn(dm.id);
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
    // Seventeenth round (R6): stopping its runs and writing the change are one transaction. A run that can't be stopped
    // fails the change, which isn't written.
    const failing = {
      ...fx().pubsub,
      publish: () => {
        throw new Error("the stop can't be told");
      },
    };
    await expect(
      updateComputerDevice({ db: fx().db, pubsub: failing as never }, fx().owner.id, fx().org.id, mine.id, {
        belongsToWorkspace: true,
      }),
    ).rejects.toThrow();
    const [still] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, mine.id));
    expect(still?.belongsToWorkspace).toBe(false);
    // Told, it stops the run and writes the change.
    await updateComputerDevice({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, mine.id, {
      belongsToWorkspace: true,
    });
    const [run] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    expect(run?.status).not.toBe("running");
    const [shared] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, mine.id));
    expect(shared?.belongsToWorkspace).toBe(true);
  });

  test("a computer that moves to another workspace takes its personal-workspace record with it", async () => {
    f = await setup();
    await personal();
    const mine = await computer(fx().owner.id);
    const moved = await computer(fx().owner.id, { belongsToWorkspace: true });
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: mine.id,
      owner: fx().owner.id,
      agentId: fx().agent.id,
    });
    expect(await personalWorkspaceOwner(fx().db, fx().org.id, moved.id)).toBeNull();
    await carryPersonalWorkspace(fx().db, { machineId: mine.id }, { orgId: fx().org.id, machineId: moved.id });
    expect(await personalWorkspaceOwner(fx().db, fx().org.id, moved.id)).toBe(fx().owner.id);
  });
});

describe("sixteenth round: whose workspace a computer holds, for every caller (H4) and every write (M8)", () => {
  test("another owner's personal agent is kept out of a personal workspace; writes go only to the owner's private computer", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const mine = await computer(fx().owner.id);
    const hers = await computer(carla.id);
    await homeOn(fx().agent.id, mine.id);
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: mine.id,
      owner: fx().owner.id,
      agentId: fx().agent.id,
    });
    const { createAgent } = await import("../src");
    const cara = await createAgent(
      fx().db,
      carla.id,
      fx().org.id,
      { name: "Cara", handle: "cara", scope: "personal" },
      { model: "claude-sonnet-5-5" },
    );
    const theirs = await runIn((await openPersonAgentDm(fx().db, fx().org.id, carla.id, cara.id)).id, cara.id);
    expect(await computerUseRefusal(fx().db, theirs.ctx, mine.id)).toBe(PERSONAL_WORKSPACE_REFUSAL);
    expect(await heldReached(fx().db, fx().org.id, theirs.ctx.runId)).toBeNull();
    const { ctx } = await runIn(fx().general.id);
    expect(await computerWriteRefusal(fx().db, ctx, hers.id)).toBe(PERSONAL_HOST_REFUSAL);
    expect(await computerWriteRefusal(fx().db, ctx, mine.id)).toBeNull();
  });
});

describe("sixteenth round: a saved session's every run (M5)", () => {
  test("a run whose pointer moved to another session still counts in the one it thought in", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    const session = crypto.randomUUID();
    const before = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, before.ctx.runId, { audience: [fx().owner.id], reached: true });
    await bindSession(fx().db, before.run, session);
    // An account switch moves its pointer.
    await bindSession(fx().db, before.run, crypto.randomUUID());
    await fx().db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, before.ctx.runId));
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const wider = await runIn(notes.id);
    expect(await sessionAdmitted(fx().db, fx().org.id, wider.ctx.runId, session)).toBe(false);
  });
});

describe("sixteenth round: reads that feed a refused side effect, approved connector answers (files-H1, H2)", () => {
  test("a read that would hold the run is undone with its refusal: nothing marked", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const out = await readUnlessReached(ctx, async (db) => {
      await absorb(db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
      return "bytes";
    });
    expect(out).toEqual({ ok: false });
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });

  test("an approved call of a connected app marks the run as a direct one does", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const [connection] = await fx()
      .db.insert(schema.connectorConnections)
      .values({
        orgId: fx().org.id,
        connector: "crm",
        label: "CRM",
        toolPrefix: "crm",
        serverUrl: "https://crm.example",
        authType: "none",
      })
      .returning();
    if (!connection) throw new Error("no connection");
    await fx()
      .db.insert(schema.agentScopes)
      .values({ orgId: fx().org.id, agentId: fx().agent.id, connectionId: connection.id, scope: "crm:write" });
    const crm: ToolSource = {
      name: "crm",
      tools: async () => [
        {
          name: "crm_note",
          description: "Adds a note.",
          scope: "crm:write",
          connectionId: connection.id,
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          execute: async () => ({ content: "the CRM's answer" }),
        },
      ],
    };
    const { actionHash } = await import("../src/tools/gateway");
    const params = { text: "x" };
    const [approval] = await fx()
      .db.insert(schema.approvals)
      .values({
        orgId: fx().org.id,
        agentId: fx().agent.id,
        channelId: dm.id,
        threadRootId: ctx.threadRootId,
        runId: ctx.runId,
        toolUseId: "tu_a",
        tool: "crm_note",
        scope: "crm:write",
        connectionId: connection.id,
        params,
        actionHash: actionHash({ tool: "crm_note", scope: "crm:write", connectionId: connection.id, params }),
        title: "Nota",
        status: "approved",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (!approval) throw new Error("no approval");
    const out = await createToolGateway({ sources: [crm] }).executeApproved(ctx, approval as never);
    expect(out.content).toContain("the CRM's answer");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).not.toBeNull();
  });
});

describe("sixteenth round: cards, hand-overs and logs (M9, sweep, M10)", () => {
  test("a device wait's card carries the run's audience; a held run tells the device's owner nothing", async () => {
    f = await setup();
    const dm = await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const hers = await computer(carla.id);
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const host = (await workspaceDevices(fx().db, fx().org.id)).computers.find((c) => c.id === hers.id);
    if (!host) throw new Error("no host");
    await startDeviceWait({ db: fx().db }, ctx, {
      target: { kind: "computer", computer: host },
      reason: "offline",
      requester: fx().owner.id,
      content: "waiting",
      body: "Esperando o Box",
    });
    // Held: its words and its card's fields kept out of the row, its audience stored with it.
    const cards = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id))).filter(
      (m) => m.authorType === "agent",
    );
    expect(cards.map((m) => m.audience)).toEqual([[fx().owner.id]]);
    const told = await fx().db.select().from(schema.notifications).where(eq(schema.notifications.userId, carla.id));
    expect(told).toEqual([]);
  });

  test("a screen handed to a person is audience-aware: a personal agent's reaches its owner alone", async () => {
    for (const name of ["browser_ask_person", "desktop_ask_person"]) {
      const def = { name } as ToolDefinition;
      registerToolSource(def, "browser-handoff");
      expect(boundedPolicyOf(def, {})).toBe("audience-aware");
    }
  });

  test("a personal agent's turn asks the computer for a quiet log", async () => {
    f = await setup();
    await personal();
    const scope = await agentScopeFromDb(fx().db)({ orgId: fx().org.id, agentId: fx().agent.id } as BrainTurn);
    expect(scope.quiet).toBe(true);
  });
});

describe("sixteenth round: a media link a vendor fetches (files-H1)", () => {
  test("serves the version it was made for, never an older link's file nor one a held run wrote", async () => {
    f = await setup();
    const { createFileArtifact } = await import("../src");
    const { openConnectorMedia } = await import("../src/connectors/native/media");
    const { connectorMediaSignature } = await import("../src/crypto");
    const secret = "s".repeat(32);
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Foto",
      name: "foto.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    const link = (claims: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return `${payload}.${connectorMediaSignature(secret, payload)}`;
    };
    const e = Math.floor(Date.now() / 1000) + 60;
    const deps = { ...f.artifactDeps, secret };
    expect(await openConnectorMedia(deps, link({ o: fx().org.id, a: file.id, v: 1, e }))).not.toBeNull();
    // A link with no version (made before this round) serves nothing.
    expect(await openConnectorMedia(deps, link({ o: fx().org.id, a: file.id, e }))).toBeNull();
    // A version a held run wrote: nothing, whatever the link.
    await personal();
    const { ctx } = await runIn(fx().general.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    await fx()
      .db.update(schema.artifactVersions)
      .set({ runId: ctx.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    expect(await openConnectorMedia(deps, link({ o: fx().org.id, a: file.id, v: 1, e }))).toBeNull();
  });
});
