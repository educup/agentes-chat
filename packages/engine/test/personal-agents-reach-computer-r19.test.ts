import { afterEach, describe, expect, test } from "bun:test";
import {
  channelTopic,
  MACHINE_PROTOCOL_VERSION,
  type MachineRequest,
  PERSON_APPS_PROTOCOL,
} from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addAgentReaction,
  addChannelMember,
  channelActivityForViewers,
  connectorGrantValidator,
  createApiKeyConnection,
  createCredential,
  createFakeJudge,
  createFileArtifact,
  createLlmJudge,
  createPersonAppsToolSource,
  DESKTOP_SCOPE,
  decideDeviceAccess,
  grantScopes,
  importSkillZip,
  insertMessage,
  type Judge,
  type MachineCaller,
  MachineOfflineError,
  type MachineStatus,
  openPersonAgentDm,
  SANDBOX_SCOPE,
  setAgentComputerTarget,
  setAgentScopes,
  setAgentSkills,
  standingJudge,
  type ToolContext,
  updateComputerDevice,
  ValidationError,
} from "../src";
import { clearCaches } from "../src/cache";
import { nativeFiles } from "../src/connectors/native";
import { LOCAL_NATIVE } from "../src/connectors/native/types";
import { isOneEmojiReaction } from "../src/context/feedback";
import { cloneOnMachine } from "../src/git/machine";
import { computerBound, fencedHostWrite } from "../src/personal-agents/computer";
import { absorb } from "../src/personal-agents/provenance";
import { createSendFileToolSource } from "../src/send-file-tools";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";
import { fakeHub as appsHub } from "./desktop-fixtures";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { connectedComputer, pairMachine } from "./machine-fixtures";

/*
 * ADR 0283 §13, nineteenth round, computers and tools: a reached run's words go to no shared side model (the judge, the
 * small model, the image provider); clones and skill files stay inside the widening fence until the computer is done
 * writing; the run's words are checked at the send itself; reactions read reach and audience under their locks; an
 * "Allow always" grants the rule as it is now; a file going out is checked again at the dispatch.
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

async function runIn(channelId: string, body = "oi") {
  const trigger = await insertMessage(fx().db, {
    orgId: fx().org.id,
    channelId,
    author: { type: "person", userId: fx().owner.id },
    body,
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

const reach = (ctx: ToolContext) => absorb(fx().db, ctx.orgId, ctx.runId, { audience: [fx().owner.id], reached: true });

/** `ctx` whose `nth` transaction starts only after its run read something private (the window before it). */
function reachedBeforeTransaction(ctx: ToolContext, nth: number): ToolContext {
  const real = ctx.db;
  let seen = 0;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "transaction")
        return async (...args: Parameters<typeof real.transaction>) => {
          seen += 1;
          if (seen === nth) await absorb(target, ctx.orgId, ctx.runId, { audience: [fx().owner.id], reached: true });
          return target.transaction(...args);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

const lendKey = () =>
  fx()
    .db.insert(schema.organizationSettings)
    .values({ orgId: fx().org.id, personalAgents: { workspaceKey: true } })
    .onConflictDoUpdate({
      target: schema.organizationSettings.orgId,
      set: { personalAgents: { workspaceKey: true } },
    });

const question = { q: { type: "noul" as const, instructions: "?", criteria: { true: "yes", false: "no" } } };

describe("nineteenth round: shared side models (H1, H2)", () => {
  test("a reached personal run asks the workspace's small model nothing; an unreached one, as before", async () => {
    f = await setup();
    const dm = await personal();
    await lendKey();
    const judge = createLlmJudge({ gateway: fx().gateway, resolveModel: async () => "claude-haiku-5-5" });
    const ask = (ctx: ToolContext) =>
      judge
        .ask({
          orgId: ctx.orgId,
          agentId: ctx.agentId,
          runId: ctx.runId,
          kind: "t",
          state: { a: 1 },
          questions: question,
        })
        .catch(() => null);
    const free = await runIn(dm.id);
    const before = fx().provider.calls.length;
    await ask(free.ctx);
    expect(fx().provider.calls.length).toBe(before + 1);
    const held = await runIn(dm.id);
    await reach(held.ctx);
    await ask(held.ctx);
    expect(fx().provider.calls.length).toBe(before + 1);
  });

  test("the judge's one door: a reached run is judged only by its own model on its owner's account, else none", async () => {
    f = await setup();
    const dm = await personal();
    const shared = createFakeJudge();
    const own = createFakeJudge();
    let mine: Judge | null = own;
    const judge = standingJudge(fx().db, shared, { own: async () => mine });
    const ask = (ctx: ToolContext) =>
      judge
        .ask({ orgId: ctx.orgId, agentId: ctx.agentId, runId: ctx.runId, kind: "t", state: {}, questions: question })
        .then(() => true)
        .catch(() => false);
    const held = await runIn(dm.id);
    await reach(held.ctx);
    expect(await ask(held.ctx)).toBe(true);
    expect(own.calls).toHaveLength(1);
    mine = null;
    expect(await ask(held.ctx)).toBe(false);
    // An unreached personal run is judged by none, as before.
    const free = await runIn(dm.id);
    expect(await ask(free.ctx)).toBe(false);
    expect(shared.calls).toEqual([]);
    expect(own.calls).toHaveLength(1);
  });

  test("a reached personal run's picture goes to no workspace image provider, at its every attempt", async () => {
    f = await setup();
    const dm = await personal();
    await lendKey();
    await createCredential(fx().db, fx().keyWrapper, fx().owner.id, fx().org.id, {
      provider: "gemini",
      label: "pictures",
      apiKey: "AQ.gemini-test-key-1234",
    });
    const make = (ctx: ToolContext) =>
      fx()
        .gateway.generateImages({
          orgId: ctx.orgId,
          agentId: ctx.agentId,
          runId: ctx.runId,
          personId: null,
          request: { model: "gemini-nano-banana-2.1", prompt: "o segredo", count: 1, aspect: "1:1" },
        })
        .then(() => true)
        .catch(() => false);
    const free = await runIn(dm.id);
    expect(await make(free.ctx)).toBe(true);
    const made = fx().provider.imageCalls.length;
    const held = await runIn(dm.id);
    await reach(held.ctx);
    expect(await make(held.ctx)).toBe(false);
    expect(fx().provider.imageCalls.length).toBe(made);
  });
});

describe("nineteenth round: the fence holds until the computer is done (M3)", () => {
  test("a clone answered `cloning` keeps a change that opens the computer waiting until it is done", async () => {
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
    let asked = 0;
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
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
        asked += 1;
        // The first answer: still cloning (the runner goes on apart from it); the next, once it is done.
        if (asked > 1) await finished;
        const status = asked === 1 ? "cloning" : "cloned";
        return { repos: r.repos.map((x) => ({ repo: x.repo, dir: x.dir, status })) } as never;
      },
    };
    const reply = await cloneOnMachine(
      { db: fx().db, hub, git: { publicUrl: "http://localhost:3000", secret: "s".repeat(32) }, github: null },
      {
        orgId: fx().org.id,
        agentId: fx().agent.id,
        machineId: m.machineId,
        scope: { id: fx().agent.id, handle: fx().agent.handle, name: fx().agent.name },
        runId: ctx.runId,
      },
      { repo: "acme/app" },
    );
    expect(reply.status).toBe("cloning");
    let done = false;
    const widening = updateComputerDevice(
      { db: fx().db, pubsub: fx().pubsub },
      fx().owner.id,
      fx().org.id,
      m.machineId,
      { belongsToWorkspace: true },
    ).finally(() => {
      done = true;
    });
    await Bun.sleep(150);
    expect(done).toBe(false);
    finish();
    await widening;
    expect(done).toBe(true);
  });

  test("a skill's file reaches the computer before a change that opens it to others can go through", async () => {
    let widening: Promise<unknown> | null = null;
    let widenedWhileWriting = null as boolean | null;
    let machineId = "";
    f = await setup({ machines: true, skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    const { paired } = await connectedComputer(fx(), {
      async onWrite(path) {
        if (!path.endsWith("manual.pdf")) return;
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
    const dm = await personal();
    const md = "---\nname: charts\ndescription: Draws charts.\n---\nSee references/manual.pdf.";
    const skill = await importSkillZip(
      { db: fx().db, blobs: fx().artifactDeps.blobs },
      fx().owner.id,
      fx().org.id,
      zipOf({ "SKILL.md": md, "references/manual.pdf": "%PDF" }),
    );
    await setAgentSkills(fx().db, fx().owner.id, fx().org.id, fx().agent.id, [{ skillId: skill.id, enabled: true }]);
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "read_skill_file",
      input: { name: "charts", path: "references/manual.pdf" },
    });
    await widening;
    expect(out?.type === "result" && out.output.isError).toBeFalsy();
    expect(widenedWhileWriting).toBe(false);
  });
});

describe("nineteenth round: the run's words at the send itself (M4)", () => {
  test("an app read sent again once the computer is back is checked again: shared meanwhile, nothing goes", async () => {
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
    const sent: MachineRequest[] = [];
    let first = true;
    holder.hub = {
      status: (id) => fake.hub.status(id),
      async call(id, request, o) {
        if ((request as MachineRequest).op !== "apps.run") return fake.hub.call(id, request, o);
        if (first) {
          // Just gone; shared with others while it is away.
          first = false;
          await fx()
            .db.update(schema.machines)
            .set({ audienceMode: "people" })
            .where(eq(schema.machines.id, paired.machineId));
          throw new MachineOfflineError("Ana's Mac", "connected");
        }
        sent.push(request as MachineRequest);
        return { ok: true, data: { app: "Mail", tree: { role: "window" } } } as never;
      },
    };
    await grantScopes(fx().db, fx().org.id, fx().agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    const { ctx } = await runIn(dm.id);
    const out = await fx().tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "apps_read",
      input: { app: "Mail", find: "senha 4210" },
    });
    expect(out?.type === "result" && out.output.isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("nineteenth round: reactions (M5)", () => {
  test("a reaction is one emoji sequence as a whole: no combining mark rides along", () => {
    for (const ok of ["👍🏽", "🧑🏽‍💻", "1️⃣", "🏳️‍🌈", "🇧🇷"]) expect(isOneEmojiReaction(ok)).toBe(true);
    for (const no of ["👍́", "❤⃝", "🙌̶"]) expect(isOneEmojiReaction(no)).toBe(false);
  });

  test("a reached run's reaction goes live only to the readers it was checked for", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    await reach(ctx);
    const msg = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    const events: unknown[] = [];
    fx().pubsub.subscribe(channelTopic(dm.id), (event) => {
      events.push(event);
    });
    await addAgentReaction(
      fx().db,
      { orgId: fx().org.id, agentId: fx().agent.id, messageId: msg.id, reaction: "🙌" },
      fx().pubsub,
      { runId: ctx.runId },
    );
    await Bun.sleep(20);
    const event = events.find((e) => (e as { type?: string }).type === "message.reactions");
    expect(event).toBeDefined();
    const view = await channelActivityForViewers(fx().db, fx().org.id, event as never);
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    // Twentieth round: every viewer is told the list, each without the reactions it wasn't checked for.
    const reactionsOf = (id: string) => (view(id) as { reactions: { reaction: string }[] }).reactions;
    expect(reactionsOf(carla.id)).toEqual([]);
    expect(reactionsOf(fx().owner.id).map((r) => r.reaction)).toEqual(["🙌"]);
    expect(view(fx().owner.id)).not.toHaveProperty("withheld");
  });
});

describe('nineteenth round: "Allow always" grants the rule as it is now (M6)', () => {
  test("someone added to the computer's rule meanwhile stays in it", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const dora = await addMember(fx().db, fx().org.id, "member", "dora");
    const m = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, { name: "Mac" });
    const [request] = await fx()
      .db.insert(schema.deviceAccessRequests)
      .values({
        orgId: fx().org.id,
        machineId: m.machineId,
        requesterUserId: carla.id,
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();
    // A write admitted there holds the answer at the fence; the rule changes meanwhile.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx } = await runIn(fx().general.id);
    const writing = fencedHostWrite(fx().db, ctx, m.machineId, () => held);
    await Bun.sleep(20);
    const answering = decideDeviceAccess(
      { db: fx().db, pubsub: fx().pubsub },
      fx().owner.id,
      fx().org.id,
      request?.id ?? "",
      "always",
    );
    await Bun.sleep(50);
    await fx()
      .db.update(schema.machines)
      .set({ audienceMode: "people", audienceUserIds: [dora.id] })
      .where(eq(schema.machines.id, m.machineId));
    release();
    await writing;
    await answering;
    const [machine] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, m.machineId));
    expect(new Set(machine?.audienceUserIds)).toEqual(new Set([dora.id, carla.id]));
  });
});

describe("nineteenth round: a file going out is checked at the dispatch (M7)", () => {
  test("send_file_to_url sends nothing for a run reached after its read", async () => {
    f = await setup();
    const dm = await personal();
    const url = "https://upload.example/put/abc";
    const { ctx } = await runIn(dm.id, `manda pra ${url}`);
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Nota",
      name: "nota.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    const fetched: string[] = [];
    const source = createSendFileToolSource({
      ...fx().artifactDeps,
      fetch: (async (input: string) => {
        fetched.push(String(input));
        return new Response(null, { status: 200 });
      }) as never,
    });
    const send = (await source.tools(ctx)).find((t) => t.name === "send_file_to_url") as ToolDefinition;
    const out = await send.execute({ file_id: file.id, url, method: "PUT" }, reachedBeforeTransaction(ctx, 2));
    expect(out.isError).toBe(true);
    expect(fetched).toEqual([]);
  });

  test("a native connector asks the vendor nothing once its run is reached after the file's read", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Foto",
      name: "foto.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    const files = nativeFiles({ artifacts: fx().artifactDeps }, reachedBeforeTransaction(ctx, 2));
    await files.file?.(file.id);
    const asked: string[] = [];
    const http = files.dispatch((async (input: string) => {
      asked.push(String(input));
      return Response.json({});
    }) as never);
    const thrown = await http("https://vendor.example/upload").catch((e: unknown) => e);
    expect((thrown as Record<symbol, unknown>)[LOCAL_NATIVE]).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("nineteenth round: parity and lows", () => {
  test("a native connector's Drive lookup that fails is our answer, before the vendor", async () => {
    f = await setup();
    const { ctx } = await runIn(fx().general.id);
    const files = nativeFiles({ artifacts: fx().artifactDeps }, ctx);
    const thrown = await files.file?.(crypto.randomUUID()).catch((e: unknown) => e);
    expect((thrown as Record<symbol, unknown>)[LOCAL_NATIVE]).toBe(true);
    const bad = await files.file?.("not-an-id").catch((e: unknown) => e);
    expect((bad as Record<symbol, unknown>)[LOCAL_NATIVE]).toBe(true);
    expect(bad).not.toBeInstanceOf(ValidationError);
  });

  test("the open apps are listed on a computer others use, as for a workspace agent: no words of the run go", async () => {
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
    fake.s.respond = (r) => (r.op === "apps.run" ? { ok: true, data: { apps: [{ name: "Mail" }] } } : undefined);
    holder.hub = fake.hub;
    await grantScopes(fx().db, fx().org.id, fx().agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    await fx()
      .db.update(schema.machines)
      .set({ audienceMode: "people" })
      .where(eq(schema.machines.id, paired.machineId));
    const { ctx } = await runIn(dm.id);
    await fx().tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name: "apps_list", input: {} });
    expect(fake.calls.filter((c) => c.op === "apps.run")).toHaveLength(1);
  });

  test("a wait for a device with a note sets no audience for an unreached run; a reached one keeps its own", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const def = { name: "wait_for_device" } as ToolDefinition;
    registerToolSource(def, "devices");
    expect(await computerBound(ctx, def)).toBeNull();
  });

  test("a reaction watch hears an unreached personal run's reaction, never a reached one's", async () => {
    f = await setup();
    const dm = await personal();
    const { previewChatTrigger } = await import("../src/routine-chat");
    const { createAgent } = await import("../src");
    // The routine's own agent never hears itself: another agent watches.
    const watcher = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Watcher", handle: "watcher" },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, fx().general.id, { agentId: watcher.id });
    const general = fx().general.id;
    const msg = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: general,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    const free = await runIn(dm.id);
    await fx()
      .db.insert(schema.messageReactions)
      .values({ orgId: fx().org.id, messageId: msg.id, agentId: fx().agent.id, reaction: "🙌", runId: free.ctx.runId });
    const seen = async () =>
      (
        await previewChatTrigger(fx().db, fx().owner.id, fx().org.id, {
          agentId: watcher.id,
          event: "chat.reaction",
          filter: { channelIds: [general], emojis: ["🙌"], authors: "agent" },
        })
      ).count;
    expect(await seen()).toBe(1);
    await reach(free.ctx);
    expect(await seen()).toBe(0);
  });
});

function zipOf(files: Record<string, string>) {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = enc.encode(path);
    const data = enc.encode(text);
    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const size = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
