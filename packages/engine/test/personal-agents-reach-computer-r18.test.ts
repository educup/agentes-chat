import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeGifs,
  MACHINE_PROTOCOL_VERSION,
  type MachineRequest,
  PERSON_APPS_PROTOCOL,
} from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addAgentReaction,
  addChannelMember,
  BROWSER_SCOPE,
  connectorGrantValidator,
  createAgentGifPoster,
  createApiKeyConnection,
  createBrowserToolSource,
  createChannel,
  createFollowUpToolSource,
  createPersonAppsToolSource,
  DESKTOP_SCOPE,
  decideDeviceAccess,
  ForbiddenError,
  grantScopes,
  insertMessage,
  type MachineCaller,
  type MachineStatus,
  openPersonAgentDm,
  SANDBOX_SCOPE,
  setAgentComputerTarget,
  setAgentScopes,
  type ToolContext,
  updateComputerDevice,
  ValidationError,
} from "../src";
import { clearCaches } from "../src/cache";
import { NATIVE_SERVICES } from "../src/connectors/native/services";
import { LOCAL_NATIVE, type NativeCall } from "../src/connectors/native/types";
import { cloneOnMachine } from "../src/git/machine";
import { checkoutsShown } from "../src/git/tools";
import { computerBound, PERSONAL_ARGS_REFUSAL, recordPersonalWorkspace } from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";
import { fakeHub as appsHub } from "./desktop-fixtures";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { connectedComputer, pairMachine } from "./machine-fixtures";

/*
 * ADR 0283 §13, eighteenth round, computers and tools: an agent's reaction is one emoji and a reached run reacts only
 * where its audience reads; the words a run chooses reach a computer's programs only on its owner's private computer;
 * every write there passes the widening fence; follow-ups and GIF searches decide in the transaction that acts.
 */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
  f = undefined;
});
const fx = () => {
  if (!f) throw new Error("no fixture");
  return f;
};

async function personal() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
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
  return { run, ctx, trigger };
}

/** `ctx` whose next transaction starts only after its run read something private: the window a check before it leaves. */
function reachedBeforeItsTransaction(ctx: ToolContext): ToolContext {
  const real = ctx.db;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "transaction")
        return async (...args: Parameters<typeof real.transaction>) => {
          await absorb(target, ctx.orgId, ctx.runId, { audience: [fx().owner.id], reached: true });
          return target.transaction(...args);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

const shareWithPeople = (machineId: string) =>
  fx().db.update(schema.machines).set({ audienceMode: "people" }).where(eq(schema.machines.id, machineId));

describe("eighteenth round: an agent's reaction (H2)", () => {
  test("is exactly one emoji: nothing the agent writes rides along", async () => {
    f = await setup();
    const msg = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: fx().general.id,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    const react = (reaction: string) =>
      addAgentReaction(fx().db, { orgId: fx().org.id, agentId: fx().agent.id, messageId: msg.id, reaction });
    for (const smuggled of ["🔑4210", "👍👍", "🇧🇷🇧🇷", "a"])
      await expect(react(smuggled)).rejects.toBeInstanceOf(ValidationError);
    for (const one of ["👨‍👩‍👧", "🇧🇷", "+1"]) await react(one);
  });

  test("a reached run reacts only where everyone who reads the message is in its audience", async () => {
    f = await setup();
    const dm = await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const inNotes = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    const react = (messageId: string) =>
      addAgentReaction(fx().db, { orgId: fx().org.id, agentId: fx().agent.id, messageId, reaction: "🙌" }, undefined, {
        runId: ctx.runId,
      });
    await expect(react(inNotes.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await fx().db.select().from(schema.messageReactions)).toEqual([]);
    const inDm = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    await react(inDm.id);
    expect(await fx().db.select().from(schema.messageReactions)).toHaveLength(1);
  });
});

describe("eighteenth round: the words a run chooses, at dispatch (H3)", () => {
  test("a person's apps read with the run's words only on the owner's private computer", async () => {
    const holder: { hub?: MachineCaller } = {};
    const source = createPersonAppsToolSource({
      machines: {
        hub: {
          status: (id) => (holder.hub as MachineCaller).status(id),
          call: (id, request, o) => (holder.hub as MachineCaller).call(id, request, o),
        },
      },
    });
    f = await setup({ toolSources: [source] });
    const dm = await personal();
    const paired = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, {
      name: "Ana's Mac",
    });
    await fx().db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, fx().agent.id));
    clearCaches();
    const fake = appsHub({ machineId: paired.machineId, orgId: fx().org.id });
    fake.s.status = {
      name: "Ana's Mac",
      os: "darwin",
      protocol: Math.max(PERSON_APPS_PROTOCOL, MACHINE_PROTOCOL_VERSION),
      access: { folders: [], tools: { claude: false, codex: false, commands: false } },
      executors: { apps: { available: true } },
    };
    fake.s.respond = (r) =>
      r.op === "apps.run" ? { ok: true, data: { app: "Mail", tree: { role: "window" } } } : undefined;
    holder.hub = fake.hub;
    await grantScopes(fx().db, fx().org.id, fx().agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    await shareWithPeople(paired.machineId);
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "apps_read",
      input: { app: "Mail", find: "senha 4210" },
    });
    expect(out?.type === "result" && out.output.isError).toBe(true);
    expect(fake.calls.filter((c) => c.op === "apps.run")).toEqual([]);
  });

  test("a browser wait sends none of the run's words to a computer others use, however they are spelled", async () => {
    const holder: { hub?: MachineCaller } = {};
    const source = createBrowserToolSource({
      machines: {
        hub: {
          status: (id) => (holder.hub as MachineCaller).status(id),
          call: (id, request, o) => (holder.hub as MachineCaller).call(id, request, o),
        },
      },
      publicUrl: "http://localhost:3000",
    });
    f = await setup({ toolSources: [source] });
    const dm = await personal();
    const paired = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, {
      name: "MacBook",
    });
    await fx().db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, fx().agent.id));
    clearCaches();
    const calls: MachineRequest[] = [];
    holder.hub = {
      async status(id) {
        if (id !== paired.machineId) return null;
        return {
          id,
          orgId: fx().org.id,
          name: "MacBook",
          online: true,
          execAllowed: true,
          os: "darwin",
          protocol: MACHINE_PROTOCOL_VERSION,
          executors: { browser: { available: true, version: "0.39.1" } },
          paused: null,
          access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
        } as MachineStatus;
      },
      async call(_id, request) {
        calls.push(request as MachineRequest);
        return { success: true, data: { snapshot: "", url: "https://shop.example/" } } as never;
      },
    };
    await grantScopes(fx().db, fx().org.id, fx().agent.id, [{ connectionId: null, scope: BROWSER_SCOPE }]);
    await shareWithPeople(paired.machineId);
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "browser_wait",
      input: { selector: "4210", timeout_seconds: 5 },
    });
    expect(out?.type === "result" && out.output.content).toBe(PERSONAL_ARGS_REFUSAL);
    expect(calls.filter((c) => c.op === "browser.act" && c.command === "wait")).toEqual([]);
  });
});

describe("eighteenth round: the widening fence (M1)", () => {
  test("an append reads and writes on the computer before a change that opens it to others can go through", async () => {
    let widening: Promise<unknown> | null = null;
    let widenedWhileReading = null as boolean | null;
    f = await setup({ machines: true, reply: () => ({ chunks: ["ok"] }) });
    const { paired } = await connectedComputer(fx(), {
      async onRead() {
        let done = false;
        widening = updateComputerDevice(
          { db: fx().db, pubsub: fx().pubsub },
          fx().owner.id,
          fx().org.id,
          paired.machineId,
          {
            belongsToWorkspace: true,
          },
        ).finally(() => {
          done = true;
        });
        await Bun.sleep(150);
        widenedWhileReading = done;
      },
    });
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "write_file",
      input: { path: "notes.txt", content: "the owner's note\n", append: true },
    });
    await widening;
    expect(out?.type).toBe("result");
    // The change waited for the write the computer was checked for; then it stopped the run there.
    expect(widenedWhileReading).toBe(false);
    const [machine] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, paired.machineId));
    expect(machine?.belongsToWorkspace).toBe(true);
  });

  test("a Drive file reaches the computer before a change that opens it to others can go through (import_file)", async () => {
    let widening: Promise<unknown> | null = null;
    let widenedWhileWriting = null as boolean | null;
    let machineId = "";
    f = await setup({ machines: true, reply: () => ({ chunks: ["ok"] }) });
    const { createFileArtifact } = await import("../src");
    const { paired } = await connectedComputer(fx(), {
      async onWrite() {
        let done = false;
        widening = updateComputerDevice({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, machineId, {
          belongsToWorkspace: true,
        }).finally(() => {
          done = true;
        });
        await Bun.sleep(150);
        widenedWhileWriting = done;
      },
    });
    machineId = paired.machineId;
    await grantScopes(fx().db, fx().org.id, fx().agent.id, [{ connectionId: null, scope: "drive:read" }]);
    const dm = await personal();
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Nota",
      name: "nota.txt",
      bytes: new TextEncoder().encode("the owner's note"),
    });
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "import_file",
      input: { artifact_id: file.id },
    });
    await widening;
    expect(out?.type).toBe("result");
    expect(widenedWhileWriting).toBe(false);
  });

  test("a checkout's sync is answered before a change that opens the computer to others can go through", async () => {
    f = await setup();
    const connectors = { db: fx().db, keyWrappers: [fx().keyWrapper], publicUrl: "http://localhost:3000" };
    const connection = await createApiKeyConnection(connectors, fx().owner.id, fx().org.id, {
      connector: "github",
      apiKey: "ghp_test",
    });
    await setAgentScopes(
      fx().db,
      fx().owner.id,
      fx().org.id,
      fx().agent.id,
      [{ connectionId: connection.id, scope: "github:git.read" }],
      connectorGrantValidator,
    );
    const m = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, { name: "Mac" });
    await setAgentComputerTarget(
      { db: fx().db, pubsub: fx().pubsub },
      fx().owner.id,
      fx().org.id,
      fx().agent.id,
      m.machineId,
    );
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    let widening: Promise<unknown> | null = null;
    let widenedWhileSyncing = null as boolean | null;
    const hub: MachineCaller = {
      async status(id) {
        return {
          id,
          orgId: fx().org.id,
          name: "Mac",
          online: true,
          execAllowed: true,
          os: "darwin",
          protocol: MACHINE_PROTOCOL_VERSION,
          executors: {},
          paused: null,
          access: { folders: [], tools: { claude: true, codex: true, commands: true } },
        } as MachineStatus;
      },
      async call(_id, request) {
        const r = request as Extract<MachineRequest, { op: "git.sync" }>;
        let done = false;
        widening = updateComputerDevice({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, m.machineId, {
          belongsToWorkspace: true,
        }).finally(() => {
          done = true;
        });
        await Bun.sleep(150);
        widenedWhileSyncing = done;
        return { repos: r.repos.map((x) => ({ repo: x.repo, dir: x.dir, status: "cloned" })) } as never;
      },
    };
    await cloneOnMachine(
      { db: fx().db, hub, git: { publicUrl: "http://localhost:3000", secret: "s".repeat(32) }, github: null },
      {
        orgId: fx().org.id,
        agentId: fx().agent.id,
        machineId: m.machineId,
        scope: { id: fx().agent.id, handle: fx().agent.handle, name: fx().agent.name },
        runId: ctx.runId,
      },
      { repo: "acme/app" },
    ).catch(() => null);
    await widening;
    expect(widenedWhileSyncing).toBe(false);
  });

  test('the owner\'s "Allow always" on their computer stops a personal run there first, its tool token with it', async () => {
    f = await setup();
    const dm = await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const m = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, { name: "Mac" });
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: m.machineId,
      owner: fx().owner.id,
      agentId: fx().agent.id,
    });
    const { ctx } = await runIn(dm.id);
    await fx()
      .db.insert(schema.runToolTokens)
      .values({
        orgId: fx().org.id,
        agentId: fx().agent.id,
        machineId: m.machineId,
        runId: ctx.runId,
        tokenHash: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    const [request] = await fx()
      .db.insert(schema.deviceAccessRequests)
      .values({
        orgId: fx().org.id,
        machineId: m.machineId,
        requesterUserId: carla.id,
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();
    await decideDeviceAccess(
      { db: fx().db, pubsub: fx().pubsub },
      fx().owner.id,
      fx().org.id,
      request?.id ?? "",
      "always",
    );
    const [run] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    expect(run?.status).not.toBe("running");
    const tokens = await fx().db.select().from(schema.runToolTokens).where(eq(schema.runToolTokens.runId, ctx.runId));
    expect(tokens.every((t) => t.revokedAt !== null)).toBe(true);
    const [machine] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, m.machineId));
    expect(machine?.audienceUserIds).toContain(carla.id);
  });
});

describe("eighteenth round: decided in the transaction that acts (M4)", () => {
  test("a follow-up's line isn't written for a run reached after its first check", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const source = createFollowUpToolSource({});
    const followUp = (await source.tools(ctx)).find((t) => t.name === "follow_up") as ToolDefinition;
    const out = await followUp.execute(
      { minutes: 30, note: "ver o CI", about: "ver o CI" },
      reachedBeforeItsTransaction(ctx),
    );
    expect(out.isError).toBe(true);
    expect(await fx().db.select().from(schema.outbox).where(eq(schema.outbox.kind, "agent.follow_up"))).toEqual([]);
  });

  test("a GIF search sends no words of a run reached after its first check", async () => {
    const gifs = createFakeGifs();
    f = await setup({ gifs });
    const dm = await personal();
    await fx().db.update(schema.agents).set({ mediaReplies: true }).where(eq(schema.agents.id, fx().agent.id));
    clearCaches();
    const { ctx } = await runIn(dm.id);
    const where = { channelId: dm.id, threadId: null };
    const found = await createAgentGifPoster(gifs).find(
      reachedBeforeItsTransaction(ctx),
      "salary raise",
      ctx.runId,
      where,
    );
    expect(found).toEqual({ none: "held", query: "salary raise" });
    expect(gifs.calls.search).toEqual([]);
  });
});

describe("eighteenth round: what reads a computer, and what doesn't (Low)", () => {
  test("a phone's repair or a simulator started or stopped reads nothing: no audience is set for it", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    for (const name of ["phone_repair", "simulator_start", "simulator_stop", "phone_logs"]) {
      const def = { name } as ToolDefinition;
      registerToolSource(def, "devices");
      expect(await computerBound(ctx, def)).toEqual(name === "phone_logs" ? [fx().owner.id] : null);
    }
  });

  test("a native connector's own checks, before the vendor is asked, answer as ours", async () => {
    const ads = NATIVE_SERVICES["meta-ads"]?.tools;
    const asked: string[] = [];
    const call = {
      http: (async (url: string) => {
        asked.push(url);
        return Response.json({});
      }) as never,
      secret: { token: { accessToken: "t" } },
    } as unknown as NativeCall;
    expect(await ads?.set_budget?.run({ id: "123" }, call)).toMatchObject({ isError: true, local: true });
    const thrown = await ads?.pause?.run({ id: "not-an-id" }, call).catch((e: unknown) => e);
    expect((thrown as Record<symbol, unknown>)[LOCAL_NATIVE]).toBe(true);
    expect(asked).toEqual([]);
  });

  test("checkouts all missing show nothing of the computer: wait_for_code marks only rows it shows", () => {
    const row = (status: "missing" | "updated") => ({ repo: "acme/app", dir: "repos/acme/app", status }) as never;
    expect(checkoutsShown({ checkouts: [row("missing"), row("missing")] })).toBe(false);
    expect(checkoutsShown({ checkouts: [row("missing"), row("updated")] })).toBe(true);
  });
});
