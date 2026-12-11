import { afterEach, describe, expect, test } from "bun:test";
import { createFakeGifs, MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import type { PageLayoutRequest } from "@agenteschat/adapters/page-layout";
import { eq, schema } from "@agenteschat/db";
import { readCanvasGroups } from "@agenteschat/live/canvas";
import {
  addChannelMember,
  type BrainTurn,
  computerTurnPermissions,
  createAgent,
  createAgentGifPoster,
  createChannel,
  createClaudeCodeBrain,
  createLiveFileToolSource,
  createToolGateway,
  insertMessage,
  type LiveDocs,
  type MachineStatus,
  openPersonAgentDm,
  type ToolContext,
  type ToolSource,
} from "../src";
import { type BrainTurnRequest, CodexBrain } from "../src/brains/codex";
import { clearCaches } from "../src/cache";
import type { ScreenRenderer } from "../src/live/screen-renderer";
import { HELD_GIF_SEARCH } from "../src/media";
import { computerWriteReaders } from "../src/personal-agents/computer";
import { PersonalAudienceChangedError, personalPostRefusal } from "../src/personal-agents/posting";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached, storedAudience } from "../src/personal-agents/reach";
import { SANDBOX_SCOPE } from "../src/sandbox-scope";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { liveDocsFor } from "./live-fixtures";

/*
 * ADR 0283 §13, fourteenth round: what a held run (`agent_runs.personal_audience`) sends to a computer or to a
 * third-party provider. A personal agent's computer is its owner's private source: its shell and files only there, in
 * a run held to its owner alone; what a run reads from a computer holds it to its owner; other agents are kept out. Its
 * canvas markup is laid out on the server, never by the computer's browser; and a GIF search sends the provider only
 * one of the picker's fixed queries, never the model's words.
 */

let f: Fixture | undefined;
let docs: LiveDocs | undefined;
afterEach(async () => {
  await docs?.stop();
  docs = undefined;
  await f?.close();
  f = undefined;
});

const fx = () => {
  if (!f) throw new Error("no fixture");
  return f;
};

/** Makes the fixture's agent its owner's personal agent, before it has run (its scope is fixed once it has). */
async function personalAgent() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

/** A run of the agent on its owner's message in `channelId`, and the tool context its calls get. */
async function runIn(channelId: string, body = "oi", agentId = fx().agent.id) {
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
  return ctx;
}

/** The run read its owner's private words: held to them alone. */
const holdFor = (ctx: ToolContext) => absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id] });
/** The run reached its owner's private words from elsewhere: held for the refusals (`heldReached`). */
const reachFor = (ctx: ToolContext) =>
  absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });

const invoke = async (ctx: ToolContext, name: string, input: Record<string, unknown>) => {
  const r = await fx().tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (r?.type !== "result") throw new Error(`expected a result, got ${r?.type}`);
  return r.output as { content: string; isError?: boolean };
};

describe("a personal agent's computer, its owner's private source (finding: native files under the work profile)", () => {
  const statusOf = (id: string): MachineStatus => ({
    id,
    orgId: "org",
    name: "Mac",
    online: true,
    execAllowed: true,
    os: "darwin",
    protocol: MACHINE_PROTOCOL_VERSION,
    executors: {
      claude: { version: "2.1.318", loggedIn: true },
      codex: { version: "codex-cli 0.170.0" },
      detectedAt: new Date().toISOString(),
    },
  });

  /** A computer `pairedBy` connected, Commands on. */
  async function computer(pairedBy: string, over: Partial<typeof schema.machines.$inferInsert> = {}) {
    const [machine] = await fx()
      .db.insert(schema.machines)
      .values({
        orgId: fx().org.id,
        name: `Workstation ${crypto.randomUUID().slice(0, 6)}`,
        pairedByUserId: pairedBy,
        access: { folders: [], tools: { claude: true, codex: true, commands: true } },
        ...over,
      })
      .returning();
    if (!machine) throw new Error("no machine");
    return machine.id;
  }

  /** `agentId` thinks on `machineId` with `brain`, Run code granted. */
  async function thinksOn(agentId: string, machineId: string, brain: "claude_code" | "codex" = "claude_code") {
    await fx().db.update(schema.agents).set({ brain, machineId }).where(eq(schema.agents.id, agentId));
    await fx()
      .db.insert(schema.agentScopes)
      .values({ orgId: fx().org.id, agentId, scope: SANDBOX_SCOPE })
      .onConflictDoNothing();
    clearCaches();
  }

  const turnOf = (ctx: ToolContext, machineId: string): BrainTurn => ({
    runId: ctx.runId,
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    channelId: ctx.channelId,
    threadRootId: null,
    system: "You are Dev.",
    messages: [{ role: "user", content: "oi" }],
    tools: [],
    trigger: "oi",
    session: { id: crypto.randomUUID(), resume: false, machineId, cwd: "" },
  });

  const io = () => ({ signal: new AbortController().signal, executeTool: async () => ({ content: "" }) });

  /** The profile Claude Code's turn of `ctx` sends the runner. */
  async function claudeProfile(ctx: ToolContext, machineId: string) {
    const sent: Record<string, unknown>[] = [];
    const brain = createClaudeCodeBrain({
      hub: {
        status: async (id: string) => statusOf(id),
        call: async (_machineId: string, request: Record<string, unknown>) => {
          sent.push(request);
          return { runId: ctx.runId, final: { type: "done", text: "ok" } };
        },
      } as never,
      pubsub: { publish: async () => {}, subscribe: () => () => {} } as never,
      agentScope: async () => ({ id: ctx.agentId, handle: "dev" }),
      permissions: computerTurnPermissions(fx().db),
      ownMcp: async () => ({}),
      finalGraceMs: 0,
    });
    for await (const _ of brain.run(turnOf(ctx, machineId), io()));
    return (sent[0]?.permissions as { mode?: string } | undefined)?.mode;
  }

  /** The profile Codex's turn of `ctx` sends the runner. */
  async function codexProfile(ctx: ToolContext, machineId: string) {
    const sent: BrainTurnRequest[] = [];
    const brain = new CodexBrain({
      link: {
        async status() {
          return {
            online: true,
            execAllowed: true,
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: { codex: { version: "codex-cli 0.170.0" } },
          };
        },
        async turn(_machineId, request, { onEvent }) {
          sent.push(request);
          onEvent({ type: "done", text: "ok" });
        },
      },
      mcp: async () => ({ token: "t" }),
      permissions: computerTurnPermissions(fx().db),
      keepAlive: false,
    });
    for await (const _ of brain.run(turnOf(ctx, machineId), io()));
    return sent[0]?.permissions?.mode;
  }

  /** Carla, a member, and #finance, which the owner and Carla read. */
  async function finance() {
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const channel = await createChannel(fx().db, fx().owner.id, fx().org.id, {
      name: "finance",
      visibility: "private",
    });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, channel.id, { userId: carla.id });
    return { carla, channel };
  }

  /** A trusted computer source reading a file (the runner's answer). */
  const sandbox: ToolSource = {
    name: "sandbox",
    tools: async () => [
      {
        name: "read_file",
        description: "Read a file from your computer's workspace.",
        scope: "",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
        execute: async () => ({ content: "saldo: 4.210 (owner-private)" }),
      },
    ],
  };
  const readFile = async (ctx: ToolContext) => {
    const r = await createToolGateway({ sources: [sandbox] }).invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "read_file",
      input: { path: "notes.md" },
    });
    if (r.type !== "result") throw new Error(`expected a result, got ${r.type}`);
    return r.output as { content: string; isError?: boolean; data?: { code?: string } };
  };

  test("on its owner's private computer, a run held to its owner alone gets its own profile, Claude Code's and Codex's; a wider or unknown audience, chat", async () => {
    f = await setup();
    const dm = await personalAgent();
    const machineId = await computer(fx().owner.id);
    await thinksOn(fx().agent.id, machineId);
    const mine = await runIn(dm.id);
    await holdFor(mine);
    expect(await claudeProfile(mine, machineId)).toBe("work");
    // Unknown audience (not taken yet): locked, closed.
    expect(await claudeProfile(await runIn(dm.id), machineId)).toBe("chat");
    // Held to more than its owner (a channel Carla reads too): what the CLI reads would reach her; locked.
    const { carla, channel } = await finance();
    const wider = await runIn(channel.id);
    await absorb(fx().db, fx().org.id, wider.runId, { audience: [fx().owner.id, carla.id] });
    expect(await claudeProfile(wider, machineId)).toBe("chat");
    await thinksOn(fx().agent.id, machineId, "codex");
    expect(await codexProfile(mine, machineId)).toBe("work");
    expect(await codexProfile(wider, machineId)).toBe("chat");
    // Its writes there are its owner's alone (`heldReaders`).
    expect(await computerWriteReaders({ path: "a.md" }, mine)).toEqual([fx().owner.id]);
  });

  test("what a run reads from a computer holds it to its owner: its reply to a channel another member reads is refused", async () => {
    f = await setup();
    await personalAgent();
    const { carla, channel } = await finance();
    const ctx = await runIn(channel.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
    const run = { orgId: fx().org.id, agentId: ctx.agentId, channelId: channel.id, id: ctx.runId };
    expect(await personalPostRefusal(fx().db, run)).toBeNull();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    const read = await readFile(ctx);
    expect(read.isError).toBeFalsy();
    expect(await storedAudience(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
    // Its owner's private source, from outside the conversation: every held refusal applies after.
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
    expect(await personalPostRefusal(fx().db, run)).toBeInstanceOf(PersonalAudienceChangedError);
  });

  test("a read from the computer marks a run in its owner's DM reached, though its audience was already its owner", async () => {
    f = await setup();
    const dm = await personalAgent();
    const ctx = await runIn(dm.id);
    await holdFor(ctx);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    expect((await readFile(ctx)).isError).toBeFalsy();
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
  });

  test("another agent on that computer: the personal agent loses its shell, and the other agent can't use the personal workspace", async () => {
    f = await setup();
    const dm = await personalAgent();
    const machineId = await computer(fx().owner.id);
    await thinksOn(fx().agent.id, machineId);
    const mine = await runIn(dm.id);
    await holdFor(mine);
    expect(await claudeProfile(mine, machineId)).toBe("work");
    const ops = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Ops", handle: "ops" },
      { model: "claude-sonnet-5-5" },
    );
    await thinksOn(ops.id, machineId);
    // Shared now: the personal agent keeps our tools alone, and writes nothing there.
    expect(await claudeProfile(mine, machineId)).toBe("chat");
    expect(await computerWriteReaders({ path: "a.md" }, mine)).toBeNull();
    // The workspace agent never absorbs: it is kept out of the personal workspace, its shell and its files.
    const theirs = await runIn(fx().general.id, "@ops oi", ops.id);
    expect(await claudeProfile(theirs, machineId)).toBe("chat");
    const refused = await readFile(theirs);
    expect(refused).toMatchObject({ isError: true, data: { code: "personal_agent.personal_workspace" } });
  });

  test("a computer someone else can reach keeps the personal agent's turn locked: another's computer, one shared with people, the workspace's", async () => {
    f = await setup();
    const dm = await personalAgent();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const mine = await runIn(dm.id);
    await holdFor(mine);
    for (const machineId of [
      // Carla connected it: her terminal and desktop are on it.
      await computer(carla.id),
      // Carla's agents may use it.
      await computer(fx().owner.id, { audienceMode: "people", audienceUserIds: [carla.id] }),
      // The workspace's: it stays with the team.
      await computer(fx().owner.id, { belongsToWorkspace: true }),
    ]) {
      await thinksOn(fx().agent.id, machineId);
      expect(await claudeProfile(mine, machineId)).toBe("chat");
    }
  });
});

describe("a held run's canvas markup (finding: edit_canvas sends HTML to the computer's browser)", () => {
  test("is laid out on the server: nothing goes to the browser, which still lays out an unheld run's", async () => {
    const requests: PageLayoutRequest[] = [];
    const renderer: ScreenRenderer = {
      async layout(_ctx, request) {
        requests.push(request);
        return { layout: null, why: "the toy browser lays out nothing" };
      },
      async snapshot() {
        throw new Error("no tab");
      },
    };
    let source: ToolSource | null = null;
    const lazy: ToolSource = { name: "live-files", tools: async (ctx) => (source ? source.tools(ctx) : []) };
    f = await setup({ toolSources: [lazy] });
    docs = liveDocsFor(f, "a");
    source = createLiveFileToolSource({ artifacts: f.artifactDeps, live: docs, screens: renderer });
    const html = '<div data-name="Home"><h1>Saldo secreto-77</h1></div>';
    const add = async (ctx: ToolContext) => {
      const made = await invoke(ctx, "create_canvas", { title: "Screens" });
      if (made.isError) throw new Error(made.content);
      const file = ((made as { data?: { artifact?: { id: string } } }).data?.artifact ?? { id: "" }).id;
      const out = await invoke(ctx, "edit_canvas", { file, ops: [{ op: "add_html", html, w: 390 }] });
      if (out.isError) throw new Error(out.content);
      return { file, out };
    };
    // A workspace agent's run is never held: its screen goes to its browser.
    await add(await runIn(fx().general.id));
    expect(requests).toHaveLength(1);
    requests.length = 0;
    const dot = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Dot", handle: "dot", scope: "personal" },
      { model: "claude-sonnet-5-5" },
    );
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, dot.id);
    // Fifteenth round, R4: a personal run that reached nothing from elsewhere lays out as a workspace agent's does.
    const unreached = await runIn(dm.id, "uma tela", dot.id);
    await holdFor(unreached);
    await add(unreached);
    expect(requests).toHaveLength(1);
    requests.length = 0;
    const held = await runIn(dm.id, "o meu saldo", dot.id);
    await reachFor(held);
    const { file, out } = await add(held);
    expect(requests).toEqual([]);
    expect(out.content).toContain("laid out by the server");
    const { doc } = await (docs as LiveDocs).read(fx().org.id, file);
    try {
      expect(readCanvasGroups(doc).find((g) => g.screen)?.screen?.engine).toBe("server");
    } finally {
      doc.destroy();
    }
  });
});

describe("a held run's GIF search (finding: model-written queries to the GIF provider)", () => {
  test("send_gif and post_message's gif send the provider only a fixed query; the model's own words never", async () => {
    const gifs = createFakeGifs();
    f = await setup({ mediaTools: true, chatTools: true, gifs });
    const dm = await personalAgent();
    await fx().db.update(schema.agents).set({ mediaReplies: true }).where(eq(schema.agents.id, fx().agent.id));
    clearCaches();
    const held = await runIn(dm.id, "o meu segredo");
    await reachFor(held);
    const refused = await invoke(held, "send_gif", { search: "secret salary raise" });
    expect(refused).toMatchObject({ isError: true, content: HELD_GIF_SEARCH });
    // The GIF of a posting tool (`post_message`, `send_dm`, `hand_off`) is found by the same poster.
    const where = { channelId: dm.id, threadId: null };
    expect(await createAgentGifPoster(gifs).find(held, "salary raise", held.runId, where)).toEqual({
      none: "held",
      query: "salary raise",
    });
    expect(gifs.calls.search).toEqual([]);
    // One of the picker's words (or its id) goes as the picker's own query.
    const sent = await invoke(held, "send_gif", { search: "Good Morning" });
    expect(sent.isError).toBeFalsy();
    expect(gifs.calls.search.map((s) => s.query)).toEqual(["good morning"]);
    // An unheld run keeps its own words; so does one that reached nothing from elsewhere (fifteenth round, R4).
    const free = await runIn(dm.id);
    await invoke(free, "send_gif", { search: "sunshine morning" });
    const unreached = await runIn(dm.id, "um gif");
    await holdFor(unreached);
    await invoke(unreached, "send_gif", { search: "rainy monday" });
    expect(gifs.calls.search.map((s) => s.query)).toEqual(["good morning", "sunshine morning", "rainy monday"]);
  });
});
