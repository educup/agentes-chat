import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { MachineRequest } from "@agenteschat/adapters";
import { and, eq, schema } from "@agenteschat/db";
import {
  type Brain,
  type BrainEvent,
  createAgentRuns,
  createJobHandlers,
  drainOutbox,
  insertContextItem,
  insertMessage,
  invokeToolForRun,
  type MachineStatus,
  openPersonAgentDm,
  postPersonMessage,
  type ToolSource,
} from "../src";
import type { ComputerTurn } from "../src/brains/prompt";
import { addRunStep } from "../src/runs";
import {
  agentOn,
  claimTask,
  codeSession,
  pairedComputer,
  queuedTask,
  sessionNow,
  sessionRun,
  WORKTREE,
} from "./code-session-helpers";
import { type Fixture, setup } from "./fixtures";

/**
 * A run in a code session, through the executor (ADR 0215 §3, §15, §19): it takes the worktree's write as it starts
 * when nobody else holds it, only the writing run's plan is pinned, its bridge calls know whether they write without
 * claiming, a fresh session of its CLI reads where the work was left off (never in its prompt key), and what its
 * sessions keep is recalled where everyone reads them, never in background work.
 */

setDefaultTimeout(30_000);

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const statusOf = (machineId: string): MachineStatus => ({
  id: machineId,
  orgId: "org",
  name: "Mac",
  online: true,
  execAllowed: true,
  os: "darwin",
  protocol: 8,
  executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
});

/** A computer of the owner's, the agent's, thinking with Claude Code there. */
async function computerAgent() {
  const machineId = await pairedComputer(f);
  await agentOn(f, machineId);
  await f.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, f.agent.id));
  return machineId;
}

/** A Claude Code stand-in: each turn replays `script`, and what it received is kept. */
function scriptedBrain(script: (n: number) => BrainEvent[]) {
  const turns: ComputerTurn[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      const n = turns.length;
      const computer = turn as ComputerTurn;
      // Read now: the getters build them from the run's context as it stands.
      turns.push({
        ...turn,
        system: computer.system,
        thisTurn: computer.thisTurn,
        thisTurnFound: computer.thisTurnFound,
        messages: [],
      });
      yield* script(n);
    },
  };
  return { brain, turns };
}

/** Runs the outbox with `brain` as the agent's Claude Code and `call` as its computer's answers. */
function handlersWith(brain: Brain, call?: (machineId: string, req: MachineRequest) => Promise<unknown>) {
  return createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id: string) => statusOf(id), ...(call ? { call: call as never } : {}) },
  });
}

const say = (channelId: string, body: string, threadId: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body, threadId });

const runOf = async (triggerMessageId: string) => {
  const [run] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.triggerMessageId, triggerMessageId));
  if (!run) throw new Error("no run");
  return run;
};

const PLAN_CALL: BrainEvent = {
  type: "tool_call",
  id: "todo-1",
  name: "TodoWrite",
  input: {
    todos: [
      { content: "Read the cart", status: "completed" },
      { content: "Fix the total", status: "in_progress" },
    ],
  },
  executed: { content: "ok" },
};

/** An earlier run of the agent's in the session's main conversation, three hours ago, that edited a file. */
async function earlierRun(row: Awaited<ReturnType<typeof codeSession>>) {
  const run = await sessionRun(f, row, row.rootMessageId, "done", {
    createdAt: new Date(Date.now() - 3 * 3600_000),
  });
  await addRunStep(f.db, run, "context", {
    cliTool: { id: "e1", name: "Edit", verb: "edit", target: "src/cart.ts", meta: { added: 12, removed: 3 }, ok: true },
  });
  return run;
}

describe("the worktree's write, through the executor", () => {
  test("a run in its session takes the write as it starts, and its CLI's plan is pinned on the session", async () => {
    f = await setup();
    const machineId = await computerAgent();
    const row = await codeSession(f, { machineId });
    const { brain, turns } = scriptedBrain(() => [PLAN_CALL, { type: "done", text: "Planned it." }]);
    const asked = await say(row.channelId, "@dev fix the coupon line", row.rootMessageId);
    await drainOutbox(f.db, handlersWith(brain));

    const run = await runOf(asked.id);
    expect(run.status).toBe("done");
    expect(turns[0]?.session).toMatchObject({ machineId, cwd: WORKTREE });
    // It writes: no turn block tells it to only read.
    expect(turns[0]?.thisTurn ?? "").not.toContain("# Changing files in this session");
    const after = await sessionNow(f, row.id);
    expect(after.writerRunId).toBe(run.id);
    expect(after.plan?.items).toEqual([
      { title: "Read the cart", status: "done" },
      { title: "Fix the total", status: "doing" },
    ]);
  });

  test("while a write task of the session holds the worktree, a run only reads: no claim, no plan pinned", async () => {
    f = await setup();
    const machineId = await computerAgent();
    const row = await codeSession(f, { machineId });
    await queuedTask(f, row, { title: "Refactor the cart" });
    const { brain, turns } = scriptedBrain(() => [PLAN_CALL, { type: "done", text: "It waits for the task." }]);
    const asked = await say(row.channelId, "@dev fix the coupon line", row.rootMessageId);
    await drainOutbox(f.db, handlersWith(brain));

    expect((await runOf(asked.id)).status).toBe("done");
    const thisTurn = turns[0]?.thisTurn ?? "";
    expect(thisTurn).toContain("# Changing files in this session");
    expect(thisTurn).toContain('your task "Refactor the cart"');
    expect(thisTurn).toContain("has that turn now, so this turn only reads");
    const after = await sessionNow(f, row.id);
    expect(after.writerRunId).toBeNull();
    expect(after.plan).toBeNull();
  });
});

describe("its commands' output, live (the overview's Commands)", () => {
  type Output = { type: "agent.tool.output"; toolUseId?: string; stream: string; text: string };
  const outputs = (events: { type: string }[]) =>
    (events as Output[]).filter((e) => e.type === "agent.tool.output").map((e) => [e.toolUseId, e.stream, e.text]);

  test("what a command prints as it runs, by its call, masked; one that streamed nothing, what its result printed", async () => {
    f = await setup();
    const machineId = await computerAgent();
    const row = await codeSession(f, { machineId });
    const { brain } = scriptedBrain(() => [
      { type: "tool_started", id: "s1", name: "Bash", input: { command: "bun test" } },
      { type: "tool_output", id: "s1", stream: "stdout", text: "3 pass\n" },
      { type: "tool_output", id: "s1", stream: "stderr", text: "key sk-ant-abcdefghijklmnopqrstuv\n" },
      { type: "tool_call", id: "s1", name: "Bash", input: { command: "bun test" }, executed: { content: "3 pass" } },
      // Claude Code: nothing while it runs, its result once it ended.
      { type: "tool_started", id: "s2", name: "Bash", input: { command: "git status" } },
      { type: "tool_call", id: "s2", name: "Bash", input: { command: "git status" }, executed: { content: "clean" } },
      // Not a command: never under a line.
      { type: "tool_call", id: "r1", name: "Read", input: { file_path: "a.ts" }, executed: { content: "1\tx" } },
      { type: "done", text: "Tested." },
    ]);
    const events = f.listen(row.channelId);
    await say(row.channelId, "@dev run the tests", row.rootMessageId);
    await drainOutbox(f.db, handlersWith(brain));
    expect(outputs(events)).toEqual([
      ["s1", "stdout", "3 pass\n"],
      ["s1", "stderr", "key ••••\n"],
      ["s2", "stdout", "clean"],
    ]);
  });

  test("none outside a code session", async () => {
    f = await setup();
    await computerAgent();
    const { brain } = scriptedBrain(() => [
      { type: "tool_started", id: "s1", name: "Bash", input: { command: "ls" } },
      { type: "tool_output", id: "s1", stream: "stdout", text: "a\n" },
      { type: "tool_call", id: "s1", name: "Bash", input: { command: "ls" }, executed: { content: "a" } },
      { type: "done", text: "Done." },
    ]);
    const events = f.listen(f.general.id);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev ls" });
    await drainOutbox(f.db, handlersWith(brain));
    expect(outputs(events)).toEqual([]);
  });
});

describe("its own calls outside a code session", () => {
  test("its calls of work are kept as steps without their output, never its reads, searches or plan", async () => {
    f = await setup();
    await computerAgent();
    const { brain } = scriptedBrain(() => [
      { type: "tool_call", id: "r1", name: "Read", input: { file_path: "notes.md" }, executed: { content: "x" } },
      { type: "tool_call", id: "g1", name: "Grep", input: { pattern: "audience" }, executed: { content: "a.md" } },
      PLAN_CALL,
      {
        type: "tool_call",
        id: "s1",
        name: "Bash",
        input: { command: "ads upload audience.csv" },
        executed: { content: "uploaded 1200 rows" },
      },
      {
        type: "tool_call",
        id: "e1",
        name: "Edit",
        input: { file_path: "list.csv", old_string: "a", new_string: "b" },
        executed: { content: "ok" },
      },
      { type: "done", text: "Uploaded." },
    ]);
    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev upload the audience list",
    });
    await drainOutbox(f.db, handlersWith(brain));
    const run = await runOf(asked.id);
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.kind, "context")));
    const kept = steps.flatMap((s) => {
      const cli = (s.data as { cliTool?: { name: string; target?: string; output?: string } }).cliTool;
      return cli ? [cli] : [];
    });
    expect(kept.map((c) => [c.name, c.target])).toEqual([
      ["Bash", "ads upload audience.csv"],
      ["Edit", "list.csv"],
    ]);
    expect(kept.some((c) => c.output !== undefined)).toBe(false);
  });
});

describe("where the work was left off, through the executor", () => {
  const PLAN = {
    items: [
      { title: "Read the cart", status: "done" as const },
      { title: "Fix the total", status: "doing" as const },
      { title: "Add a test", status: "todo" as const },
    ],
    at: new Date().toISOString(),
  };

  test("a fresh session of its CLI reads it as a turn block, never in its prompt key; a resumed one doesn't", async () => {
    f = await setup();
    const machineId = await computerAgent();
    const row = await codeSession(f, {
      machineId,
      patch: { plan: PLAN, files: 2, added: 5, removed: 1, statAt: new Date() },
    });
    await earlierRun(row);
    const { brain, turns } = scriptedBrain(() => [
      { type: "usage", input: 40, output: 9, source: "plan", model: "claude-sonnet-5-5" },
      { type: "done", text: "Going on." },
    ]);
    const handlers = handlersWith(brain);

    const first = await say(row.channelId, "@dev go on", row.rootMessageId);
    await drainOutbox(f.db, handlers);
    expect(turns[0]?.session?.resume).toBe(false);
    const block = turns[0]?.thisTurn ?? "";
    expect(block).toContain("# Where you left off in this session");
    expect(block).toContain("- Plan: 1 of 3 done;");
    // No computer to ask: the size last counted.
    expect(block).toContain("- Git, last counted: +5 −1 in 2 files.");
    expect(block).toContain("- Your last steps in this session, oldest first: edited src/cart.ts (+12 −3).");
    // Never in the system text its session keeps.
    expect(turns[0]?.system ?? "").not.toContain("# Where you left off");

    // The next message resumes the same session: it read all of that already.
    const second = await say(row.channelId, "@dev and the test?", row.rootMessageId);
    await drainOutbox(f.db, handlers);
    expect(turns[1]?.session?.resume).toBe(true);
    expect(turns[1]?.session?.id).toBe(turns[0]?.session?.id ?? "");
    expect(turns[1]?.thisTurn ?? "").not.toContain("# Where you left off");

    // The block changed nothing the session is keyed by.
    const keyOf = async (triggerId: string) => {
      const run = await runOf(triggerId);
      const kept = (run.state ?? run.transcript) as { promptKey?: string } | null;
      return { key: kept?.promptKey, parts: (run.transcript as { sessionParts?: unknown } | null)?.sessionParts };
    };
    const [a, b] = [await keyOf(first.id), await keyOf(second.id)];
    expect(a.key).toBeTruthy();
    expect(b.key).toBe(a.key as string);
    expect(JSON.stringify(a.parts ?? null)).not.toContain("Where you left off");
  });

  test("with the computer's hub, its git is asked there", async () => {
    f = await setup();
    const machineId = await computerAgent();
    const row = await codeSession(f, { machineId, patch: { files: 2, added: 5, removed: 1, statAt: new Date() } });
    await earlierRun(row);
    const asked: { machineId: string; req: MachineRequest }[] = [];
    const commandOf = (req: MachineRequest) => String((req as { command?: unknown }).command ?? "");
    const call = async (id: string, req: MachineRequest) => {
      asked.push({ machineId: id, req });
      // Git refuses here: the block says the computer was asked, with the size last counted.
      if (req.op === "exec" && commandOf(req).startsWith("git ")) throw new Error("git is not there");
      return req.op === "exec" ? { exitCode: 0, stdout: "", stderr: "", timedOut: false } : {};
    };
    const { brain, turns } = scriptedBrain(() => [{ type: "done", text: "Going on." }]);
    await say(row.channelId, "@dev go on", row.rootMessageId);
    await drainOutbox(f.db, handlersWith(brain, call));
    expect(asked.some((c) => c.machineId === machineId && commandOf(c.req).startsWith("git --no-pager"))).toBe(true);
    expect(turns[0]?.thisTurn ?? "").toContain(
      "- Git: your computer didn't answer in time. Last counted: +5 −1 in 2 files.",
    );
  });

  test("none for an agent that thinks through the API", async () => {
    f = await setup();
    const machineId = await pairedComputer(f);
    await agentOn(f, machineId);
    const row = await codeSession(f, { machineId, patch: { plan: PLAN } });
    await earlierRun(row);
    await say(row.channelId, "@dev go on", row.rootMessageId);
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(f.provider.calls.map((c) => c.request))).not.toContain("# Where you left off");
  });
});

describe("the bridge's calls in a session", () => {
  /** A tool that answers with what its call knows about its code session. */
  const probe: ToolSource = {
    name: "probe",
    tools: async () => [
      {
        name: "session_probe",
        description: "Say what the call knows about its code session.",
        scope: "context:read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, ctx) => ({ content: JSON.stringify(ctx.codeSession ?? null) }),
      },
    ],
  };

  test("a run's or a task's call knows whether it writes now, and never takes the write", async () => {
    f = await setup({ toolSources: [probe] });
    const machineId = await computerAgent();
    const row = await codeSession(f, { machineId });
    const writer = await sessionRun(f, row, row.rootMessageId);
    const other = await sessionRun(f, row, row.rootMessageId);
    await f.db.update(schema.codeSessions).set({ writerRunId: writer.id }).where(eq(schema.codeSessions.id, row.id));
    const ask = async (identity: { runId: string; taskId?: string }) => {
      const out = await invokeToolForRun(
        { db: f.db, pubsub: f.pubsub, tools: f.tools ?? null },
        { orgId: f.org.id, agentId: f.agent.id, machineId, ...identity },
        { id: crypto.randomUUID(), name: "session_probe", input: {} },
      );
      expect(out.result.isError ?? false).toBe(false);
      return JSON.parse(String(out.result.content)) as { id?: string; place: unknown; writes?: boolean };
    };

    expect(await ask({ runId: writer.id })).toEqual({ id: row.id, place: { machineId, cwd: WORKTREE }, writes: true });
    expect((await ask({ runId: other.id })).writes).toBe(false);
    // Asking never claims: the write stays where it was.
    expect((await sessionNow(f, row.id)).writerRunId).toBe(writer.id);

    // The writer ended; the session's write tasks wait, the one taken from the line first.
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, writer.id));
    const first = await queuedTask(f, row, { title: "First" });
    const second = await queuedTask(f, row, { title: "Second" });
    await claimTask(f, first.id);
    expect((await ask({ runId: "", taskId: first.id })).writes).toBe(true);
    expect((await ask({ runId: "", taskId: second.id })).writes).toBe(false);
    expect((await ask({ runId: other.id })).writes).toBe(false);
    expect((await sessionNow(f, row.id)).writerRunId).toBe(writer.id);
  });
});

describe("what its sessions keep, recalled elsewhere", () => {
  const memoryOf = async (runId: string) => {
    const steps = await f.db
      .select({ data: schema.agentRunSteps.data })
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, runId), eq(schema.agentRunSteps.kind, "context")));
    return steps.flatMap((s) => (s.data as { memoryItems?: string[] }).memoryItems ?? []);
  };

  test("in the person's DM a run reads it; background work there doesn't", async () => {
    f = await setup();
    const machineId = await pairedComputer(f);
    const row = await codeSession(f, { machineId });
    // Pinned: it comes in wherever it may, whatever the question.
    const note = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      channelIds: [row.channelId],
      content: "Coupons round down to the cent before tax.",
      evidence: [{ type: "self", ref: f.agent.id, agentId: f.agent.id, at: new Date().toISOString() }],
      pinned: true,
      createdByKind: "agent",
      createdById: f.agent.id,
    });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);

    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
      body: "how do coupons round?",
    });
    await drainOutbox(f.db, f.handlers);
    const person = await runOf(asked.id);
    expect(person.background).toBe(false);
    expect(await memoryOf(person.id)).toContain(note.id);

    // The same question as background work in the same DM.
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "how do coupons round?",
      meta: { background: true },
    });
    const [background] = await f.db.transaction((tx) =>
      createAgentRuns(tx, trigger, [f.agent.id], "mention", { background: true }),
    );
    if (!background) throw new Error("no run");
    await drainOutbox(f.db, f.handlers);
    const steps = await f.db
      .select({ kind: schema.agentRunSteps.kind })
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, background.id));
    expect(steps.some((s) => s.kind === "context")).toBe(true);
    expect(await memoryOf(background.id)).not.toContain(note.id);
  });
});
