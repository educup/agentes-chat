import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, rowsOf, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  type BrainTurn,
  createChannel,
  createToolGateway,
  guardPersonalHost,
  insertMessage,
  openPersonAgentDm,
  type ToolContext,
  type ToolSource,
} from "../src";
import { handoffInfo } from "../src/browser/handoff";
import { clearCaches } from "../src/cache";
import { nativeFailure, nativeFiles } from "../src/connectors/native";
import { LOCAL_NATIVE, NativeError } from "../src/connectors/native/types";
import {
  PERSONAL_ARGS_REFUSAL,
  PERSONAL_WORKSPACE_REFUSAL,
  personalArgsRefusal,
  recordPersonalWorkspace,
  workspaceRefusal,
} from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

/*
 * ADR 0283 §13, seventeenth round, computers and tools: every personal turn records the workspace it leaves on its
 * computer; what a hand-over tells a computer, and the words a browser command carries there, go only where its readers
 * are proven; whose workspace first; local refusals mark nothing.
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

async function runIn(channelId: string) {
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
      agentId: fx().agent.id,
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
    agentId: fx().agent.id,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  return { run, ctx };
}

async function computer(pairedBy: string) {
  const [m] = await fx()
    .db.insert(schema.machines)
    .values({
      orgId: fx().org.id,
      name: `Box ${crypto.randomUUID().slice(0, 6)}`,
      pairedByUserId: pairedBy,
      protocol: MACHINE_PROTOCOL_VERSION,
      access: { folders: [], tools: { claude: true, codex: true, commands: true } },
    })
    .returning();
  if (!m) throw new Error("no machine");
  return m;
}

const recorded = async (machineId: string) =>
  rowsOf<{ owner_user_id: string }>(
    await fx().db.execute(
      sql`select owner_user_id from machine_personal_workspaces where machine_id = ${machineId}::uuid`,
    ),
  );

describe("seventeenth round: every personal turn records its workspace (H1)", () => {
  test("a chat-profile turn in a conversation others read records the owner's workspace before it is sent", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const mine = await computer(fx().owner.id);
    await fx()
      .db.update(schema.agents)
      .set({ brain: "claude_code", machineId: mine.id })
      .where(eq(schema.agents.id, fx().agent.id));
    clearCaches();
    const { ctx } = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
    const sent: BrainTurn[] = [];
    const brain = guardPersonalHost(fx().db, {
      kind: "claude_code",
      async *run(turn: BrainTurn) {
        sent.push(turn);
        yield { type: "done" as const, text: "ok" };
      },
    });
    const turn: BrainTurn = {
      runId: ctx.runId,
      orgId: ctx.orgId,
      agentId: ctx.agentId,
      channelId: ctx.channelId,
      threadRootId: null,
      system: "s",
      messages: [{ role: "user", content: "oi" }],
      tools: [],
      trigger: "oi",
      session: { id: crypto.randomUUID(), resume: false, machineId: mine.id, cwd: "" },
    };
    for await (const _ of brain.run(turn, {} as never));
    expect(sent).toHaveLength(1);
    expect((await recorded(mine.id)).length).toBe(1);
  });
});

describe("seventeenth round: what goes to a computer is checked on it (H2, H3, M7)", () => {
  test("a hand-over's instructions reach a computer's app only where the owner alone reads it", async () => {
    f = await setup();
    const dm = await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const hers = await computer(carla.id);
    const mine = await computer(fx().owner.id);
    const { ctx } = await runIn(dm.id);
    const row = async (machineId: string) => {
      const [r] = await fx()
        .db.insert(schema.browserHandoffs)
        .values({
          orgId: fx().org.id,
          agentId: fx().agent.id,
          runId: ctx.runId,
          machineId,
          kind: "ask",
          instructions: "Entre no banco com o código 4210",
          status: "pending",
          expiresAt: new Date(Date.now() + 600_000),
        })
        .returning();
      if (!r) throw new Error("no handoff");
      return r;
    };
    const first = await row(hers.id);
    expect((await handoffInfo(fx().db, first))?.request).toBeUndefined();
    await fx()
      .db.update(schema.browserHandoffs)
      .set({ status: "cancelled" })
      .where(eq(schema.browserHandoffs.id, first.id));
    expect((await handoffInfo(fx().db, await row(mine.id)))?.request).toContain("4210");
  });

  test("a browser command's own words go only to the owner's private computer; whose workspace first, marking nothing", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const hers = await computer(carla.id);
    const mine = await computer(fx().owner.id);
    const at = { orgId: fx().org.id, agentId: fx().agent.id };
    expect(await personalArgsRefusal(fx().db, at, hers.id)).toBe(PERSONAL_ARGS_REFUSAL);
    expect(await personalArgsRefusal(fx().db, at, mine.id)).toBeNull();
    await recordPersonalWorkspace(fx().db, { orgId: fx().org.id, machineId: hers.id, owner: carla.id, agentId: "" });
    const { ctx } = await runIn(fx().general.id);
    expect(await workspaceRefusal(fx().db, ctx, hers.id)).toBe(PERSONAL_WORKSPACE_REFUSAL);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("seventeenth round: refusals of ours mark nothing (M10)", () => {
  test("a connected app's call refused here leaves the run unreached; the app's own answer reaches it", async () => {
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
    let local = true;
    const crm: ToolSource = {
      name: "crm",
      tools: async () => [
        {
          name: "crm_note",
          description: "Adds a note.",
          scope: "crm:write",
          connectionId: connection.id,
          inputSchema: { type: "object", properties: {} },
          execute: async () =>
            local ? { content: "Refused here: nothing was sent.", isError: true, local: true } : { content: "noted" },
        },
      ],
    };
    const call = () =>
      createToolGateway({ sources: [crm] }).invoke(ctx, {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name: "crm_note",
        input: {},
      });
    await call();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    local = false;
    await call();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).not.toBeNull();
  });

  test("a native connector's own refusal says it is local", async () => {
    f = await setup();
    const error = Object.assign(new NativeError("connector.refused", "no"), { [LOCAL_NATIVE]: true });
    expect(await nativeFailure({ db: fx().db }, {} as never, error)).toMatchObject({ local: true });
    expect(
      await nativeFailure({ db: fx().db }, {} as never, new NativeError("connector.failed", "vendor")),
    ).not.toHaveProperty("local");
  });
});

describe("seventeenth round: a vendor's media link (M9)", () => {
  test("names the version its read read, never one written meanwhile", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const { createFileArtifact } = await import("../src");
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Foto",
      name: "foto.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    const base = f.artifactDeps;
    // A new version lands while the file is read.
    const blobs = {
      ...base.blobs,
      forConfig: async (...args: Parameters<typeof base.blobs.forConfig>) => {
        await fx().db.update(schema.artifacts).set({ currentVersion: 2 }).where(eq(schema.artifacts.id, file.id));
        return base.blobs.forConfig(...args);
      },
    };
    const signed: number[] = [];
    const files = nativeFiles(
      {
        artifacts: { ...base, blobs } as never,
        media: async (_orgId, _id, version) => {
          signed.push(version);
          return "https://agentes.test/api/connector-media/x";
        },
      },
      { ...ctx, runId: "" },
    );
    await files.mediaLink?.(file.id);
    expect(signed).toEqual([1]);
  });
});
