import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { userTopic } from "@agenteschat/adapters";
import { and, eq, schema, sql } from "@agenteschat/db";
import {
  CODE_CONVERSATION_TITLE_MAX,
  CODE_SESSION_CONVERSATIONS_MAX,
  claimCodeSessionWrite,
  codeSessionBrief,
  codeSessionCommands,
  codeSessionConversations,
  codeSessionOf,
  createCodeConversation,
  GITHUB_EVENT_JOB,
  getCodeSession,
  getMessage,
  insertMessage,
  queueGitHubAppEvent,
  recordCodeSessionPush,
  renameCodeConversation,
  setCodeConversationClosed,
} from "../src";
import {
  agentOn,
  BASE_SHA,
  BRANCH,
  codeSession,
  conversationRoot,
  pairedComputer,
  queuedTask,
  sessionNow,
  sessionRun,
} from "./code-session-helpers";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

/**
 * More conversations in one code session (ADR 0215 §16): each a thread of its own over the same worktree and branch,
 * numbered from 2, read apart with what each does now; and a failing check told in the one whose turn last pushed.
 */

setDefaultTimeout(30_000);

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function session(worktreeState: "ready" | "preparing" = "ready") {
  f = await setup();
  const mac = await pairedComputer(f);
  await agentOn(f, mac);
  const row = await codeSession(f, { machineId: mac, worktreeState });
  return { mac, row };
}

const deps = () => ({ db: f.db, pubsub: f.pubsub });

describe("+ Conversation", () => {
  test("numbered from 2, its root written directly, never published, and the session's people told", async () => {
    const { row } = await session();
    const heard: unknown[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => heard.push(e));
    const published = f.listen(row.channelId);
    const second = await createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    const third = await createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    expect([second.n, third.n]).toEqual([2, 3]);
    expect((await sessionNow(f, row.id)).conversations).toBe(3);
    const root = await getMessage(f.db, f.org.id, second.rootId);
    expect(root).toMatchObject({
      channelId: row.channelId,
      threadId: null,
      authorUserId: f.owner.id,
      body: "Code session: Fix the login · conversation 2",
    });
    expect(codeSessionOf(root?.meta)).toEqual({
      sessionId: row.id,
      repo: "acme/app",
      title: "Fix the login",
      conversation: 2,
    });
    expect(published.filter((e) => e.type === "message.created")).toEqual([]);
    expect(heard).toEqual([
      { type: "code_session.updated", sessionId: row.id },
      { type: "code_session.updated", sessionId: row.id },
    ]);
  });

  test(`at most ${CODE_SESSION_CONVERSATIONS_MAX}: one more is refused, with the cap`, async () => {
    const { row } = await session();
    await f.db
      .update(schema.codeSessions)
      .set({ conversations: CODE_SESSION_CONVERSATIONS_MAX - 1 })
      .where(eq(schema.codeSessions.id, row.id));
    expect((await createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).n).toBe(CODE_SESSION_CONVERSATIONS_MAX);
    const refused = createCodeConversation(deps(), f.owner.id, f.org.id, row.id);
    await expect(refused).rejects.toMatchObject({
      name: "ConflictError",
      code: "code_session.too_many_conversations",
      params: { max: CODE_SESSION_CONVERSATIONS_MAX },
    });
    expect((await sessionNow(f, row.id)).conversations).toBe(CODE_SESSION_CONVERSATIONS_MAX);
  });

  test("only once the worktree is ready, by someone who may post there, in an open session", async () => {
    const { row } = await session("preparing");
    await expect(createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).rejects.toMatchObject({
      code: "code_session.not_ready",
    });
    await f.db.update(schema.codeSessions).set({ worktreeState: "ready" }).where(eq(schema.codeSessions.id, row.id));
    const outsider = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(createCodeConversation(deps(), outsider.id, f.org.id, row.id)).rejects.toThrow();
    const reader = await addMember(f.db, f.org.id, "member", "Rafa");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: row.channelId, userId: reader.id });
    await everyoneWithout(f.db, f.org.id, "post");
    await expect(createCodeConversation(deps(), reader.id, f.org.id, row.id)).rejects.toThrow();
    await f.db.update(schema.codeSessions).set({ archivedAt: new Date() }).where(eq(schema.codeSessions.id, row.id));
    await expect(createCodeConversation(deps(), f.owner.id, f.org.id, row.id)).rejects.toMatchObject({
      name: "NotFoundError",
    });
    expect((await sessionNow(f, row.id)).conversations).toBe(1);
  });
});

describe("the session's conversations", () => {
  test("the main one first, each with what it does now for the reader; only roots of the session since it opened", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const third = await conversationRoot(f, row, 3);
    // Not conversations: a reply in a thread, a message without the session's mark, and a root older than the session.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      threadId: second,
      author: { type: "person", userId: f.owner.id },
      body: "a reply",
      meta: { codeSession: { sessionId: row.id, repo: row.repo, title: row.title, conversation: 9 } },
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "person", userId: f.owner.id },
      body: "loose",
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "person", userId: f.owner.id },
      body: "before",
      meta: { codeSession: { sessionId: row.id, repo: row.repo, title: row.title, conversation: 7 } },
      createdAt: new Date(row.createdAt.getTime() - 60_000),
    });
    const list = () => codeSessionConversations(f.db, row, f.owner.id);
    expect((await list()).map((c) => [c.rootId, c.n, c.work])).toEqual([
      [row.rootMessageId, 1, "idle"],
      [second, 2, "idle"],
      [third, 3, "idle"],
    ]);
    expect((await list())[1]).toMatchObject({ createdBy: f.owner.id });

    // A live run in the second; something waiting on the reader in the third, and one naming no thread (the main one).
    await sessionRun(f, row, second, "running");
    await sessionRun(f, row, third, "done");
    const waiting = (threadId?: string) =>
      f.db.insert(schema.notifications).values({
        orgId: f.org.id,
        userId: f.owner.id,
        kind: "approval",
        waiting: true,
        groupKey: `approval:${crypto.randomUUID()}`,
        source: { channelId: row.channelId, ...(threadId ? { threadId } : {}) },
      });
    await waiting(third);
    await waiting();
    expect((await list()).map((c) => c.work)).toEqual(["waiting", "working", "waiting"]);
    // Another reader has nothing waiting on them, and no reader reads only what runs.
    expect((await codeSessionConversations(f.db, row)).map((c) => c.work)).toEqual(["idle", "working", "idle"]);
    // The session's page carries the same list.
    expect((await getCodeSession(f.db, f.owner.id, f.org.id, row.id)).conversations).toEqual(await list());
  });

  test("its agent's brief says which conversation it is in, and the install line only on the main one's first turn", async () => {
    const { row } = await session();
    await f.db
      .update(schema.codeSessions)
      .set({ setupCommand: "bun install" })
      .where(eq(schema.codeSessions.id, row.id));
    const brief = async (options: { first?: boolean; conversation?: number }) =>
      (await codeSessionBrief(f.db, f.org.id, row.channelId, f.agent.id, options)) ?? "";
    const IDENTITY = "This is the session's conversation 2, opened beside its main one";
    const INSTALL = "The worktree is new: install the project first if it needs it (`bun install`).";
    expect(await brief({ first: true })).toContain(INSTALL);
    expect(await brief({ first: true })).not.toContain("opened beside its main one");
    expect(await brief({})).not.toContain(INSTALL);
    const second = await brief({ first: true, conversation: 2 });
    expect(second).toContain(
      `${IDENTITY}: the person reads each conversation apart, and this one starts without the others' history.`,
    );
    expect(second).not.toContain(INSTALL);
    // 1 or less is the main one.
    expect(await brief({ conversation: 1 })).not.toContain("opened beside its main one");
  });
});

describe("a conversation's name, closing it", () => {
  test("named by its title, else its first message from a person; a person names it, or gives the name back", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const named = async () =>
      (await codeSessionConversations(f.db, row, f.owner.id)).map((c) => [c.n, c.title, c.firstLine, c.closed]);
    expect(await named()).toEqual([
      [1, null, null, false],
      [2, null, null, false],
    ]);
    // Its first message from a person, as one line; the agent's never.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      threadId: second,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "On it",
    });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      threadId: second,
      author: { type: "person", userId: f.owner.id },
      body: "Make the   login\nbutton blue",
    });
    expect((await named())[1]).toEqual([2, null, "Make the login button blue", false]);

    const published = f.listen(row.channelId);
    const heard: unknown[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => heard.push(e));
    await renameCodeConversation(deps(), f.owner.id, f.org.id, row.id, second, "  Login   colors ");
    expect((await named())[1]).toEqual([2, "Login colors", "Make the login button blue", false]);
    expect(published.filter((e) => e.type === "thread.updated")).toEqual([
      expect.objectContaining({ channelId: row.channelId, threadId: second, change: "title" }),
    ]);
    expect(heard).toContainEqual({ type: "code_session.updated", sessionId: row.id });
    const [thread] = await f.db.select().from(schema.threads).where(eq(schema.threads.rootMessageId, second));
    // A person's name: the thread's assessment never writes over it.
    expect(thread).toMatchObject({ title: "Login colors", titleAuto: false });
    // The main one too; an empty name gives the first line back.
    await renameCodeConversation(deps(), f.owner.id, f.org.id, row.id, row.rootMessageId, "Main work");
    await renameCodeConversation(deps(), f.owner.id, f.org.id, row.id, second, "   ");
    expect((await named()).map((c) => c[1])).toEqual(["Main work", null]);
    await expect(
      renameCodeConversation(deps(), f.owner.id, f.org.id, row.id, second, "x".repeat(CODE_CONVERSATION_TITLE_MAX + 1)),
    ).rejects.toMatchObject({ code: "thread.title_too_long" });
    // Not one of the session's conversations: a reply, another channel's message.
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      threadId: second,
      author: { type: "person", userId: f.owner.id },
      body: "a reply",
    });
    await expect(renameCodeConversation(deps(), f.owner.id, f.org.id, row.id, reply.id, "x")).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("closed off the tabs and opened again; never the main one, nor with its agent at work unless stopped", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const closedOf = async () => (await codeSessionConversations(f.db, row, f.owner.id)).map((c) => c.closed);
    await expect(
      setCodeConversationClosed(deps(), f.owner.id, f.org.id, row.id, row.rootMessageId, true),
    ).rejects.toMatchObject({ code: "code_session.main_conversation" });

    const run = await sessionRun(f, row, second, "running");
    await expect(setCodeConversationClosed(deps(), f.owner.id, f.org.id, row.id, second, true)).rejects.toMatchObject({
      code: "code_session.conversation_working",
    });
    expect(await closedOf()).toEqual([false, false]);
    const published = f.listen(row.channelId);
    await setCodeConversationClosed(deps(), f.owner.id, f.org.id, row.id, second, true, { stop: true });
    const [stopped] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(stopped?.status).toBe("canceled");
    expect(await closedOf()).toEqual([false, true]);
    expect(published.filter((e) => e.type === "thread.updated")).toEqual([
      expect.objectContaining({ threadId: second, change: "closed", state: "closed" }),
    ]);
    const [thread] = await f.db.select().from(schema.threads).where(eq(schema.threads.rootMessageId, second));
    expect(thread).toMatchObject({ state: "closed", closedBy: f.owner.id });

    await setCodeConversationClosed(deps(), f.owner.id, f.org.id, row.id, second, false);
    expect(await closedOf()).toEqual([false, false]);
    // Only whoever may post in the session.
    const reader = await addMember(f.db, f.org.id, "member", "Rafa");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: row.channelId, userId: reader.id });
    await everyoneWithout(f.db, f.org.id, "post");
    await expect(setCodeConversationClosed(deps(), reader.id, f.org.id, row.id, second, true)).rejects.toThrow();
    expect(await closedOf()).toEqual([false, false]);
  });
});

describe("the agent's commands", () => {
  test("its CLI's commands in every conversation of the session, oldest first, with what each printed", async () => {
    const { mac, row } = await session();
    const second = await conversationRoot(f, row, 2);
    const main = await sessionRun(f, row, row.rootMessageId, "done");
    const beside = await sessionRun(f, row, second, "done");
    const other = await codeSession(f, { machineId: mac, title: "Another" });
    const elsewhere = await sessionRun(f, other, other.rootMessageId, "done");
    let seq = 0;
    const step = (runId: string, cliTool: Record<string, unknown>, at: number) =>
      f.db.insert(schema.agentRunSteps).values({
        orgId: f.org.id,
        runId,
        seq: seq++,
        kind: "context",
        data: { cliTool },
        createdAt: new Date(Date.now() - 60_000 + at * 1000),
      });
    await step(
      main.id,
      {
        id: "c1",
        name: "Bash",
        verb: "run",
        target: "bun test",
        ok: false,
        output: "1 fail",
        meta: { passed: 3, failed: 1 },
        ms: 2400,
      },
      1,
    );
    await step(main.id, { id: "c2", name: "Read", verb: "read", target: "src/app.ts", ok: true }, 2);
    await step(beside.id, { id: "c3", name: "shell", verb: "run", target: "git status", ok: true, output: "clean" }, 3);
    await step(elsewhere.id, { id: "c4", name: "Bash", verb: "run", target: "ls", ok: true }, 4);
    // Another agent's run in the session's channel is no command of the session's CLI.
    const [base] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, row.agentId));
    if (!base) throw new Error("no agent");
    const otherAgent = crypto.randomUUID();
    await f.db.insert(schema.agents).values({ ...base, id: otherAgent, name: "Other", handle: "other-cli" });
    const [mainRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, main.id));
    if (!mainRow) throw new Error("no run");
    const [stranger] = await f.db
      .insert(schema.agentRuns)
      .values({ ...mainRow, id: crypto.randomUUID(), agentId: otherAgent })
      .returning();
    if (!stranger) throw new Error("no run");
    await step(stranger.id, { id: "c5", name: "Bash", verb: "run", target: "cat secrets.txt", ok: true }, 5);
    const { commands } = await codeSessionCommands(f.db, f.owner.id, f.org.id, row.id);
    expect(commands.map((c) => [c.id, c.command, c.threadId, c.ok])).toEqual([
      ["c1", "bun test", row.rootMessageId, false],
      ["c3", "git status", second, true],
    ]);
    expect(commands[0]).toMatchObject({ runId: main.id, output: "1 fail", meta: { passed: 3, failed: 1 }, ms: 2400 });
    // Whoever doesn't read the session reads none of it.
    const outsider = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(codeSessionCommands(f.db, outsider.id, f.org.id, row.id)).rejects.toThrow();
  });
});

describe("a push and its checks", () => {
  test("a push of the session's branch records the conversation of whoever has the worktree", async () => {
    const { row } = await session();
    const second = await conversationRoot(f, row, 2);
    const third = await conversationRoot(f, row, 3);
    const push = (refs: string[], extra: Partial<Parameters<typeof recordCodeSessionPush>[1]> = {}) =>
      recordCodeSessionPush(f.db, { orgId: f.org.id, agentId: f.agent.id, repo: "Acme/App", refs, ...extra });
    const pushed = async () => (await sessionNow(f, row.id)).pushThreadId;
    // Nobody has it: the main one.
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(row.rootMessageId);
    // A live write task of the third.
    const task = await queuedTask(f, row, { threadRootId: third });
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(third);
    await f.db
      .update(schema.machineTasks)
      .set({ status: "done", endedAt: new Date() })
      .where(eq(schema.machineTasks.id, task.id));
    // The run holding the write, in the second.
    const run = await sessionRun(f, row, second);
    await claimCodeSessionWrite(f.db, row, run.id);
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(second);

    // Anything but a push of exactly this session's branch, by its agent, changes nothing.
    await f.db.update(schema.codeSessions).set({ pushThreadId: null }).where(eq(schema.codeSessions.id, row.id));
    await push([`refs/heads/${BRANCH}`, "refs/heads/agentes/dev/other-9f9f"]);
    await push([`refs/tags/${BRANCH}`]);
    await push(["refs/heads/agentes/dev/other-9f9f"]);
    await push([`refs/heads/${BRANCH}`], { agentId: crypto.randomUUID() });
    await push([`refs/heads/${BRANCH}`], { repo: "acme/site" });
    expect(await pushed()).toBeNull();
    // Two refs of the one branch are one push of it.
    await push([`refs/heads/${BRANCH}`, `refs/heads/${BRANCH}`]);
    expect(await pushed()).toBe(second);
    // A closed session isn't pushed to any more.
    await f.db
      .update(schema.codeSessions)
      .set({ pushThreadId: null, archivedAt: new Date() })
      .where(eq(schema.codeSessions.id, row.id));
    await push([`refs/heads/${BRANCH}`]);
    expect(await pushed()).toBeNull();
  });

  test("a failing check is told in the conversation that pushed, once per check and commit across the session", async () => {
    const { row } = await session();
    await f.db.insert(schema.githubAppInstallations).values({
      orgId: f.org.id,
      installationId: 7,
      accountLogin: "acme",
      accountType: "Organization",
      createdByUserId: f.owner.id,
    });
    const second = await conversationRoot(f, row, 2);
    const earlier = await sessionRun(f, row, second, "done");
    await f.db.update(schema.codeSessions).set({ pushThreadId: second }).where(eq(schema.codeSessions.id, row.id));

    const deliver = async (name = "lint") => {
      await queueGitHubAppEvent(f.db, {
        event: "check_run",
        delivery: crypto.randomUUID(),
        slug: "agentes-chat",
        payload: {
          installation: { id: 7 },
          repository: { full_name: "acme/app" },
          sender: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
          action: "completed",
          check_run: {
            name,
            head_sha: BASE_SHA,
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/app/runs/5",
            output: { title: "2 problems found", summary: "src/login.ts" },
            app: { slug: "github-actions" },
            check_suite: { head_branch: BRANCH, head_sha: BASE_SHA },
            pull_requests: [{ number: 12, head: { ref: BRANCH, sha: BASE_SHA } }],
          },
        },
      });
      const jobs = await f.db
        .select()
        .from(schema.outbox)
        .where(and(eq(schema.outbox.kind, GITHUB_EVENT_JOB), eq(schema.outbox.status, "pending")));
      for (const job of jobs) {
        await f.handlers[GITHUB_EVENT_JOB]?.(job, { finalAttempt: false });
        await f.db.update(schema.outbox).set({ status: "done" }).where(eq(schema.outbox.id, job.id));
      }
    };
    const notices = () =>
      f.db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.channelId, row.channelId),
            sql`${schema.messages.meta}->'notice'->>'kind' = 'github_check'`,
          ),
        )
        .orderBy(schema.messages.createdAt);

    await deliver();
    const [notice] = await notices();
    expect(notice).toMatchObject({ threadId: second, authorAgentId: f.agent.id });
    // It goes on from that conversation's last run.
    expect((notice?.meta.notice as { refs?: Record<string, string> } | undefined)?.refs?.runId).toBe(earlier.id);
    const [woke] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, notice?.id ?? ""));
    expect(woke).toMatchObject({ channelId: row.channelId, threadRootId: second });

    // The branch pushed from the main one since: the same check on the same commit isn't told again, anywhere.
    await f.db
      .update(schema.codeSessions)
      .set({ pushThreadId: row.rootMessageId })
      .where(eq(schema.codeSessions.id, row.id));
    await deliver();
    expect(await notices()).toHaveLength(1);
    // Another check is news, in the conversation that pushed now.
    await deliver("test");
    expect((await notices()).map((m) => m.threadId)).toEqual([second, row.rootMessageId]);
  });
});
