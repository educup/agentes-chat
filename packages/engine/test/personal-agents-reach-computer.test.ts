import { afterEach, describe, expect, test } from "bun:test";
import { createFakeGifs, MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import type { PageLayoutRequest } from "@agenteschat/adapters/page-layout";
import { eq, schema } from "@agenteschat/db";
import { readCanvasGroups } from "@agenteschat/live/canvas";
import {
  type BrainTurn,
  computerTurnPermissions,
  createAgent,
  createAgentGifPoster,
  createClaudeCodeBrain,
  createLiveFileToolSource,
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
import { absorb } from "../src/personal-agents/provenance";
import { SANDBOX_SCOPE } from "../src/sandbox-scope";
import { type Fixture, setup } from "./fixtures";
import { liveDocsFor } from "./live-fixtures";

/*
 * ADR 0283 §13, fourteenth round: what a held run (`agent_runs.personal_audience`) sends to a computer or to a
 * third-party provider. Its computer turn is locked to our tools (no native files, no shell), decided before each turn
 * for every computer brain; its canvas markup is laid out on the server, never by the computer's browser; and a GIF
 * search sends the provider only one of the picker's fixed queries, never the model's words.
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
  await fx()
    .db.update(schema.agents)
    .set({
      scope: "personal",
      ownerUserId: fx().owner.id,
      ownerRoleId: null,
      builtin: null,
      audienceMode: "owner",
      audienceUserIds: [],
      audienceRoleIds: [],
      consultable: false,
      planForOthers: false,
      editorUserIds: [],
      editorRoleIds: [],
    })
    .where(eq(schema.agents.id, fx().agent.id));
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

const invoke = async (ctx: ToolContext, name: string, input: Record<string, unknown>) => {
  const r = await fx().tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (r?.type !== "result") throw new Error(`expected a result, got ${r?.type}`);
  return r.output as { content: string; isError?: boolean };
};

describe("a held run's computer turn (finding: native files under the work profile)", () => {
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

  /** The owner's computer, Commands on, and the agent thinking there with `brain`, Run code granted. */
  async function onComputer(brain: "claude_code" | "codex") {
    const [machine] = await fx()
      .db.insert(schema.machines)
      .values({
        orgId: fx().org.id,
        name: "Workstation",
        access: { folders: [], tools: { claude: true, codex: true, commands: true } },
      })
      .returning();
    if (!machine) throw new Error("no machine");
    await fx()
      .db.update(schema.agents)
      .set({ brain, machineId: machine.id })
      .where(eq(schema.agents.id, fx().agent.id));
    await fx()
      .db.insert(schema.agentScopes)
      .values({ orgId: fx().org.id, agentId: fx().agent.id, scope: SANDBOX_SCOPE })
      .onConflictDoNothing();
    clearCaches();
    return machine.id;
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

  test("Claude Code: the profile the runner gets is chat once the run is held, decided again on the next turn", async () => {
    f = await setup();
    const dm = await personalAgent();
    const machineId = await onComputer("claude_code");
    const ctx = await runIn(dm.id);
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
      agentScope: async () => ({ id: fx().agent.id, handle: "dev" }),
      permissions: computerTurnPermissions(fx().db),
      ownMcp: async () => ({}),
      finalGraceMs: 0,
    });
    const turn = turnOf(ctx, machineId);
    for await (const _ of brain.run(turn, io()));
    // Not held yet (its audience not taken): the agent's own profile, with its files and shell.
    expect(sent[0]).toMatchObject({ op: "brain.turn", permissions: { mode: "work" } });
    // It reads its owner's private words mid-run: the next turn (a resume) goes out locked to our tools.
    await holdFor(ctx);
    sent.length = 0;
    for await (const _ of brain.run({ ...turn, session: { ...turn.session, resume: true } } as BrainTurn, io()));
    expect(sent[0]).toMatchObject({ op: "brain.turn", permissions: { mode: "chat" }, cwd: "" });
    // The whole audience is the computer's owner, and still: the folder keeps no audience (ADR 0283, fourteenth round).
    expect(sent[0]?.permissions).toEqual({ mode: "chat" });
  });

  test("Codex: a held run's turn goes out read-only (chat), never with a writable workspace", async () => {
    f = await setup();
    const dm = await personalAgent();
    const machineId = await onComputer("codex");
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
    const unheld = await runIn(dm.id);
    for await (const _ of brain.run(turnOf(unheld, machineId), io()));
    expect(sent[0]?.permissions).toMatchObject({ mode: "work" });
    const held = await runIn(dm.id, "o meu segredo");
    await holdFor(held);
    for await (const _ of brain.run(turnOf(held, machineId), io()));
    expect(sent[1]?.permissions).toEqual({ mode: "chat" });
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
    const held = await runIn(dm.id, "o meu saldo", dot.id);
    await holdFor(held);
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
    await holdFor(held);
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
    // An unheld run keeps its own words.
    const free = await runIn(dm.id);
    await invoke(free, "send_gif", { search: "sunshine morning" });
    expect(gifs.calls.search.map((s) => s.query)).toEqual(["good morning", "sunshine morning"]);
  });
});
