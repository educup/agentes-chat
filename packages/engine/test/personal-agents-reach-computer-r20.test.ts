import { afterEach, describe, expect, test } from "bun:test";
import {
  channelTopic,
  createSpeechEngine,
  MACHINE_PROTOCOL_VERSION,
  type MachineRequest,
  type SpeechEngine,
} from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addAgentReaction,
  addChannelMember,
  addReaction,
  channelActivityForViewers,
  connectorGrantValidator,
  createApiKeyConnection,
  createChannel,
  createFileArtifact,
  decideDeviceAccess,
  fileForModel,
  insertMessage,
  listMessageReactions,
  listMessages,
  type MachineCaller,
  type MachineStatus,
  openPersonAgentDm,
  setAgentComputerTarget,
  setAgentScopes,
  type ToolContext,
  updateComputerDevice,
} from "../src";
import { clearCaches } from "../src/cache";
import { uploadComposioFiles } from "../src/connectors/mcp";
import { isOneEmojiReaction } from "../src/context/feedback";
import { checkDeviceUse, deviceComputerColumns } from "../src/device-resolve";
import { cloneOnMachine } from "../src/git/machine";
import { computerToolRefusal, fencedHostWrite } from "../src/personal-agents/computer";
import { FILE_CHANGED_REFUSAL } from "../src/personal-agents/files";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { PRIVATE_AUDIO_NOTE } from "../src/personal-agents/speech";
import { createSendFileToolSource } from "../src/send-file-tools";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { connectedComputer, pairMachine } from "./machine-fixtures";

/*
 * ADR 0283 §13, twentieth round, computers and tools: a reached run's audio goes only to a speech engine on this server;
 * the paths a personal run chooses go only to its owner's private computer, at the send; each reaction is shown only to
 * the readers it was checked for; the fence spans a clone's whole write; a file going out is guarded through its send;
 * every "Allow always" is decided under the lock; a wait for a device reads nothing.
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

const reach = (ctx: ToolContext, audience = [fx().owner.id]) =>
  absorb(fx().db, ctx.orgId, ctx.runId, { audience, reached: true });

/** `ctx` whose `nth` transaction first runs `before` (what happens in the window ahead of it). */
function beforeTransaction(ctx: ToolContext, nth: number, before: () => Promise<unknown>): ToolContext {
  const real = ctx.db;
  let seen = 0;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "transaction")
        return async (...args: Parameters<typeof real.transaction>) => {
          seen += 1;
          if (seen === nth) await before();
          return target.transaction(...args);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

const actorOf = (ctx: ToolContext) => ({
  type: "agent" as const,
  agentId: ctx.agentId,
  channelId: ctx.channelId,
  runId: ctx.runId,
});

function fakeEngine(heard: string[], onThisServer = false): SpeechEngine {
  return {
    id: onThisServer ? "local" : "groq",
    model: "whisper",
    nanoUsdPerHour: 0,
    minBilledSeconds: 0,
    ...(onThisServer ? { onThisServer: true } : {}),
    async file() {
      heard.push(onThisServer ? "local" : "cloud");
      return { text: "o que foi dito" };
    },
  };
}

describe("twentieth round: speech (H1)", () => {
  test("a reached personal run's audio goes only to a speech engine on this server; an unreached one's as before", async () => {
    f = await setup();
    const dm = await personal();
    const audio = async () =>
      createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
        title: "Recado",
        name: `recado-${crypto.randomUUID().slice(0, 6)}.mp3`,
        contentType: "audio/mpeg",
        bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]),
      });
    const heard: string[] = [];
    const cloud = { ...fx().artifactDeps, speech: () => [fakeEngine(heard)] };
    const free = await runIn(dm.id);
    const one = await audio();
    expect((await fileForModel(cloud, actorOf(free.ctx), fx().org.id, one.id)).text).toBe("o que foi dito");
    expect(heard).toEqual(["cloud"]);
    const held = await runIn(dm.id);
    await reach(held.ctx);
    const two = await audio();
    expect((await fileForModel(cloud, actorOf(held.ctx), fx().org.id, two.id)).note).toBe(PRIVATE_AUDIO_NOTE);
    expect(heard).toEqual(["cloud"]);
    const both = { ...fx().artifactDeps, speech: () => [fakeEngine(heard), fakeEngine(heard, true)] };
    expect((await fileForModel(both, actorOf(held.ctx), fx().org.id, two.id)).text).toBe("o que foi dito");
    expect(heard).toEqual(["cloud", "local"]);
  });

  test("only a speech server on this very computer is one of its own", () => {
    expect(createSpeechEngine("local", { baseUrl: "http://127.0.0.1:8178/v1" })?.onThisServer).toBe(true);
    expect(createSpeechEngine("local", { baseUrl: "http://[::1]:8178/v1" })?.onThisServer).toBe(true);
    expect(createSpeechEngine("local", { baseUrl: "https://speech.example/v1" })?.onThisServer).toBeUndefined();
    expect(createSpeechEngine("groq", { apiKey: "k" })?.onThisServer).toBeUndefined();
  });
});

describe("twentieth round: the paths a personal run chooses (H2)", () => {
  test("a file read, a listing and an upload go only to the owner's private computer, checked at the send", async () => {
    f = await setup({ machines: true, reply: () => ({ chunks: ["ok"] }) });
    const asked: string[] = [];
    const { paired } = await connectedComputer(fx(), {
      async onRead(path) {
        asked.push(`read ${path}`);
      },
      async push(req) {
        asked.push(`push ${req.path}`);
      },
    });
    const dm = await personal();
    await fx()
      .db.update(schema.machines)
      .set({ audienceMode: "people" })
      .where(eq(schema.machines.id, paired.machineId));
    const { ctx } = await runIn(dm.id);
    for (const [name, input] of [
      ["read_file", { path: "notas/segredo-4210.txt" }],
      ["upload_file", { path: "notas/segredo-4210.txt" }],
    ] as const) {
      const out = await fx().tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
      expect(out?.type === "result" && out.output.isError).toBe(true);
    }
    expect(asked).toEqual([]);
  });
});

describe("twentieth round: reactions per viewer (M)", () => {
  async function reacted() {
    const dm = await personal();
    void dm;
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const dora = await addMember(fx().db, fx().org.id, "member", "dora");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const { ctx } = await runIn(notes.id);
    await reach(ctx, [fx().owner.id, carla.id]);
    const msg = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "person", userId: fx().owner.id },
      body: "oi",
    });
    await addAgentReaction(
      fx().db,
      { orgId: fx().org.id, agentId: fx().agent.id, messageId: msg.id, reaction: "🙌" },
      undefined,
      { runId: ctx.runId },
    );
    // Dora joins after the reaction was checked: she reads the message, not the reaction.
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: dora.id });
    return { carla, dora, notes, msg };
  }

  test("history and a message's reactions leave out the ones a viewer wasn't checked for", async () => {
    f = await setup();
    const { carla, dora, notes, msg } = await reacted();
    const shown = async (userId: string) => JSON.stringify(await listMessages(fx().db, userId, fx().org.id, notes.id));
    expect(await shown(carla.id)).toContain("🙌");
    expect(await shown(dora.id)).not.toContain("🙌");
    expect(await listMessageReactions(fx().db, dora.id, fx().org.id, msg.id)).toEqual([]);
    expect((await listMessageReactions(fx().db, carla.id, fx().org.id, msg.id)).map((r) => r.reaction)).toEqual(["🙌"]);
  });

  test("a later reaction's live frame leaves it out for a viewer it wasn't checked for", async () => {
    f = await setup();
    const { carla, dora, notes, msg } = await reacted();
    const events: unknown[] = [];
    fx().pubsub.subscribe(channelTopic(notes.id), (event) => {
      events.push(event);
    });
    await addReaction(fx().db, dora.id, fx().org.id, msg.id, "👍", fx().pubsub);
    await Bun.sleep(20);
    const event = events.find((e) => (e as { type?: string }).type === "message.reactions");
    const view = await channelActivityForViewers(fx().db, fx().org.id, event as never);
    const of = (id: string) => (view(id) as { reactions: { reaction: string }[] }).reactions.map((r) => r.reaction);
    expect(of(dora.id)).toEqual(["👍"]);
    expect(of(carla.id)).toEqual(["🙌", "👍"]);
    expect(view(carla.id)).not.toHaveProperty("withheld");
  });

  test("a tag sequence is taken only as a recommended subdivision flag", () => {
    expect(isOneEmojiReaction("🏴󠁧󠁢󠁳󠁣󠁴󠁿")).toBe(true);
    expect(isOneEmojiReaction("👍\u{E0034}\u{E0032}\u{E0031}\u{E0030}\u{E007F}")).toBe(false);
    expect(isOneEmojiReaction("🏴\u{E0078}\u{E0078}\u{E007F}")).toBe(false);
  });
});

describe("twentieth round: one fence for a clone's whole write (M)", () => {
  test("a change started before the computer first answers waits for the clone it goes on with", async () => {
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
    const gates: Array<() => void> = [];
    const opened = [new Promise<void>((r) => gates.push(r)), new Promise<void>((r) => gates.push(r))];
    let firstSent: () => void = () => undefined;
    const sent = new Promise<void>((r) => {
      firstSent = r;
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
        const n = asked++;
        if (n === 0) firstSent();
        await opened[Math.min(n, 1)];
        const status = n === 0 ? "cloning" : "cloned";
        return { repos: r.repos.map((x) => ({ repo: x.repo, dir: x.dir, status })) } as never;
      },
    };
    const clone = cloneOnMachine(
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
    await sent;
    // The change starts while the first request is out.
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
    // It waits on the write admitted so far, before the computer first answers.
    await Bun.sleep(150);
    expect(done).toBe(false);
    gates[0]?.();
    expect((await clone).status).toBe("cloning");
    await Bun.sleep(150);
    expect(done).toBe(false);
    gates[1]?.();
    await widening;
    expect(done).toBe(true);
  });
});

describe("twentieth round: a file going out, guarded through its send (M, files L2)", () => {
  async function file() {
    return createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Nota",
      name: "nota.txt",
      bytes: new TextEncoder().encode("v1"),
    });
  }

  test("nothing marks the run reached while its file's request is out", async () => {
    f = await setup();
    const dm = await personal();
    const url = "https://upload.example/put/abc";
    const { ctx } = await runIn(dm.id, `manda pra ${url}`);
    const doc = await file();
    let reachedWhileSending = null as boolean | null;
    const source = createSendFileToolSource({
      ...fx().artifactDeps,
      fetch: (async () => {
        let marked = false;
        void reach(ctx).then(() => {
          marked = true;
        });
        await Bun.sleep(150);
        reachedWhileSending = marked;
        return new Response(null, { status: 200 });
      }) as never,
    });
    const send = (await source.tools(ctx)).find((t) => t.name === "send_file_to_url") as ToolDefinition;
    const out = await send.execute({ file_id: doc.id, url, method: "PUT" }, ctx);
    expect(out.isError).toBeFalsy();
    expect(reachedWhileSending).toBe(false);
    await Bun.sleep(50);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).not.toBeNull();
  });

  test("a file changed between its read and its send says so: nothing sent", async () => {
    f = await setup();
    const dm = await personal();
    const url = "https://upload.example/put/abc";
    const { ctx } = await runIn(dm.id, `manda pra ${url}`);
    const doc = await file();
    const fetched: string[] = [];
    const source = createSendFileToolSource({
      ...fx().artifactDeps,
      fetch: (async (input: string) => {
        fetched.push(String(input));
        return new Response(null, { status: 200 });
      }) as never,
    });
    const send = (await source.tools(ctx)).find((t) => t.name === "send_file_to_url") as ToolDefinition;
    // A new version lands between the read and the send.
    const changed = beforeTransaction(ctx, 2, () =>
      fx().db.update(schema.artifacts).set({ currentVersion: 2 }).where(eq(schema.artifacts.id, doc.id)),
    );
    const out = await send.execute({ file_id: doc.id, url, method: "PUT" }, changed);
    expect(out.content).toBe(FILE_CHANGED_REFUSAL);
    expect(fetched).toEqual([]);
  });

  test("a connected app's upload is checked at the upload itself", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const doc = await file();
    const uploads: unknown[] = [];
    const out = await uploadComposioFiles(
      {
        client: {
          uploadFile: async (x: unknown) => {
            uploads.push(x);
            return "key";
          },
        } as never,
        artifacts: fx().artifactDeps,
      },
      beforeTransaction(ctx, 2, () => reach(ctx)),
      { toolkit: "drive", version: "1", actions: ["DRIVE_UPLOAD"] } as never,
      { name: "upload", inputSchema: { properties: { file: { type: "string", file_uploadable: true } } } },
      { file: doc.id },
    );
    expect(uploads).toEqual([]);
    expect(String(out)).toContain("Nothing was uploaded");
  });
});

describe('twentieth round: "Allow always" from a snapshot (M)', () => {
  test("a rule narrowed after it was read still gets the requester", async () => {
    f = await setup();
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const m = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, { name: "Mac" });
    await fx().db.update(schema.machines).set({ audienceMode: "everyone" }).where(eq(schema.machines.id, m.machineId));
    const [request] = await fx()
      .db.insert(schema.deviceAccessRequests)
      .values({
        orgId: fx().org.id,
        machineId: m.machineId,
        requesterUserId: carla.id,
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A workspace agent's write admitted there holds the answer at the fence; the rule narrows meanwhile.
    const { createAgent } = await import("../src");
    const ops = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Ops", handle: "ops" },
      { model: "claude-sonnet-5-5" },
    );
    const writing = fencedHostWrite(fx().db, { orgId: fx().org.id, agentId: ops.id }, m.machineId, () => held);
    await Bun.sleep(20);
    const answering = decideDeviceAccess(
      { db: fx().db, pubsub: fx().pubsub },
      fx().owner.id,
      fx().org.id,
      request?.id ?? "",
      "always",
    ).catch((e: unknown) => e);
    await Bun.sleep(50);
    await fx().db.update(schema.machines).set({ audienceMode: "owner" }).where(eq(schema.machines.id, m.machineId));
    release();
    await writing;
    expect(await answering).not.toBeInstanceOf(Error);
    const [machine] = await fx().db.select().from(schema.machines).where(eq(schema.machines.id, m.machineId));
    expect(machine?.audienceMode).toBe("people");
    expect(machine?.audienceUserIds).toEqual([carla.id]);
  });
});

describe("twentieth round: a wait for a device reads nothing (parity)", () => {
  test("its execution holds an unreached run to no one", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const def = { name: "wait_for_device" } as ToolDefinition;
    registerToolSource(def, "devices");
    expect(await computerToolRefusal(ctx, def, { device: "pixel", note: "o saldo" })).toBeNull();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });

  test("its note reaches the device's owner only if the run, read live, may tell them", async () => {
    f = await setup();
    const dm = await personal();
    const sam = await addMember(fx().db, fx().org.id, "member", "sam");
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, sam.id, fx().org.id, { name: "Sam's Mac" });
    const [host] = await fx()
      .db.select(deviceComputerColumns)
      .from(schema.machines)
      .where(eq(schema.machines.id, mac.machineId));
    if (!host) throw new Error("no host");
    const { ctx } = await runIn(dm.id);
    const live = beforeTransaction(ctx, 1, () => reach(ctx));
    await checkDeviceUse({ db: live.db }, live, { kind: "computer", computer: host }, "o saldo-4210");
    const [request] = await fx().db.select().from(schema.deviceAccessRequests);
    expect(request?.reason).toBe("");
  });
});
