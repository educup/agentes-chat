import { afterEach, describe, expect, test } from "bun:test";
import { and, asc, eq, schema, sql } from "@agenteschat/db";
import {
  addAgentReaction,
  addChannelMember,
  addReaction,
  CHAT_LIMITS,
  CHAT_ROUTINE_JOB,
  type ChatMatchInput,
  type ChatTriggerFilter,
  chatMatches,
  chatRoutineEventText,
  createAgent,
  createChannel,
  createRoutine,
  DEFAULT_CHAT_FILTER,
  deleteChannel,
  deleteRoutine,
  executeRoutineRun,
  executeRun,
  handleChatEvent,
  insertMessage,
  listMessages,
  mergeChatEvents,
  normalizeChatFilter,
  previewChatTrigger,
  type RoutinePatch,
  readChatRoutineEvent,
  regexRefusal,
  removeReaction,
  takeOverRoutine,
  updateRoutine,
} from "../src";
import { chatSourceBlock } from "../src/context";
import { routineBriefOf } from "../src/routine-brief";
import { addMember, type Fixture, setup } from "./fixtures";
import { provePrivacy } from "./personal-privacy";
import { routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const filter = (over: Partial<ChatTriggerFilter> = {}): ChatTriggerFilter => ({
  ...DEFAULT_CHAT_FILTER,
  channelIds: ["00000000-0000-4000-8000-000000000001"],
  ...over,
});
const person = (over: Partial<ChatMatchInput> = {}): ChatMatchInput => ({
  authorType: "person",
  userId: "u1",
  agentId: null,
  hop: 0,
  text: "",
  ...over,
});
const OWN = "agent-own";

describe("regexRefusal", () => {
  test("plain patterns pass", () => {
    for (const ok of ["^deploy\\b", "(foo|bar)+", "\\d{3}-\\d{4}", "[a-z]+@example\\.com", "(ab)*c", "a+b+c*"]) {
      expect(regexRefusal(ok)).toBeNull();
    }
  });
  test("a repeat inside a repeat is refused", () => {
    for (const bad of ["(a+)+", "(\\w*)*", "(x{2,})+", "((a)+)+", "(?:a|b+)*", "(a+){2,}", "([a-z]+)*$"]) {
      expect(regexRefusal(bad)).toBe("unsafe");
    }
  });
  test("back-references are refused", () => {
    expect(regexRefusal("(a)\\1")).toBe("unsafe");
    expect(regexRefusal("(?<x>a)\\k<x>")).toBe("unsafe");
  });
  test("a character class with a + inside isn't a repeat", () => {
    expect(regexRefusal("([+*])+")).toBeNull();
  });
  test("too long and invalid", () => {
    expect(regexRefusal("a".repeat(CHAT_LIMITS.regexChars + 1))).toBe("too_long");
    expect(regexRefusal("(unclosed")).toBe("invalid");
  });
  test("normalizeChatFilter refuses them with their codes", () => {
    const codeOf = (regex: string) => {
      try {
        normalizeChatFilter(filter({ regex }), "chat.message");
        return null;
      } catch (e) {
        return (e as { code?: string }).code;
      }
    };
    expect(codeOf("(a+)+")).toBe("routine.chat_regex_unsafe");
    expect(codeOf("a".repeat(201))).toBe("routine.chat_regex_too_long");
    expect(codeOf("[")).toBe("routine.chat_regex_invalid");
    expect(codeOf("^ok")).toBeNull();
    expect(codeOf("deploy(?= now)")).toBe("routine.chat_regex_unsafe");
    expect(codeOf("x{101}")).toBe("routine.chat_regex_unsafe");
  });
});

describe("normalizeChatFilter", () => {
  test("channels are required and capped", () => {
    expect(() => normalizeChatFilter({ channelIds: [] }, "chat.message")).toThrow("Pick at least one channel");
    const many = Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(() => normalizeChatFilter({ channelIds: many }, "chat.message")).toThrow("At most 20 channels");
  });
  test("a reaction needs an emoji and keeps no text filters", () => {
    expect(() => normalizeChatFilter(filter(), "chat.reaction")).toThrow("Pick at least one emoji");
    const saved = normalizeChatFilter(filter({ emojis: ["👍", "🚀"], contains: ["x"] }), "chat.reaction");
    expect(saved.emojis).toEqual(["+1", "🚀"]);
    expect(saved.contains).toEqual([]);
  });
  test("people by default", () => {
    expect(normalizeChatFilter(filter(), "chat.message").authors).toBe("person");
  });
});

describe("chatMatches", () => {
  test("never the routine's own agent", () => {
    const input = person({ authorType: "agent", userId: null, agentId: OWN });
    expect(chatMatches("chat.message", filter({ authors: "any" }), OWN, input)).toBe(false);
  });
  test("people only by default; agents when asked, below the hop limit", () => {
    const agent = person({ authorType: "agent", userId: null, agentId: "other", hop: 1 });
    expect(chatMatches("chat.message", filter(), OWN, person())).toBe(true);
    expect(chatMatches("chat.message", filter(), OWN, agent)).toBe(false);
    expect(chatMatches("chat.message", filter({ authors: "agent" }), OWN, agent)).toBe(true);
    expect(chatMatches("chat.message", filter({ authors: "agent" }), OWN, { ...agent, hop: 2 })).toBe(false);
    expect(chatMatches("chat.message", filter({ authors: "agent" }), OWN, person())).toBe(false);
    const app = person({ authorType: "app", userId: null });
    expect(chatMatches("chat.message", filter(), OWN, app)).toBe(false);
    expect(chatMatches("chat.message", filter({ authors: "app" }), OWN, app)).toBe(false);
    expect(chatMatches("chat.message", filter({ authors: "any" }), OWN, app)).toBe(false);
  });
  test("particular people", () => {
    expect(chatMatches("chat.message", filter({ people: ["u2"] }), OWN, person())).toBe(false);
    expect(chatMatches("chat.message", filter({ people: ["u1"] }), OWN, person())).toBe(true);
  });
  test("words, without case or accents, and how it starts", () => {
    const f1 = filter({ contains: ["urgente", "incidente"] });
    expect(chatMatches("chat.message", f1, OWN, person({ text: "Temos um INCIDENTE agora" }))).toBe(true);
    expect(chatMatches("chat.message", f1, OWN, person({ text: "É urgênte" }))).toBe(true);
    expect(chatMatches("chat.message", f1, OWN, person({ text: "tudo bem" }))).toBe(false);
    const f2 = filter({ startsWith: "/deploy" });
    expect(chatMatches("chat.message", f2, OWN, person({ text: "  /deploy web" }))).toBe(true);
    expect(chatMatches("chat.message", f2, OWN, person({ text: "please /deploy" }))).toBe(false);
  });
  test("a regular expression, over the first 4,000 characters", () => {
    const f1 = filter({ regex: "#\\d{3,}" });
    expect(chatMatches("chat.message", f1, OWN, person({ text: "see #1234" }))).toBe(true);
    expect(chatMatches("chat.message", f1, OWN, person({ text: `${"x".repeat(4_000)} #1234` }))).toBe(false);
    // One saved before a stricter check never runs.
    expect(chatMatches("chat.message", filter({ regex: "(a+)+" }), OWN, person({ text: "aaa" }))).toBe(false);
  });
  test("mentions: a person, an agent, a role, or its own agent", () => {
    const mentions = (over: Partial<ChatTriggerFilter["mentions"]>) =>
      filter({ mentions: { ...DEFAULT_CHAT_FILTER.mentions, ...over } });
    const said = person({ mentionedUserIds: ["u9"], mentionedAgentIds: [OWN], mentionedRoleIds: ["r1"] });
    expect(chatMatches("chat.message", mentions({ userIds: ["u9"] }), OWN, said)).toBe(true);
    expect(chatMatches("chat.message", mentions({ userIds: ["u8"] }), OWN, said)).toBe(false);
    expect(chatMatches("chat.message", mentions({ roleIds: ["r1"] }), OWN, said)).toBe(true);
    expect(chatMatches("chat.message", mentions({ ownAgent: true }), OWN, said)).toBe(true);
    expect(chatMatches("chat.message", mentions({ ownAgent: true }), OWN, person())).toBe(false);
  });
  test("reactions: the emoji, and whose message", () => {
    const f1 = filter({ emojis: ["+1", "🚀"] });
    expect(chatMatches("chat.reaction", f1, OWN, person({ emoji: "👍" }))).toBe(true);
    expect(chatMatches("chat.reaction", f1, OWN, person({ emoji: "🎉" }))).toBe(false);
    const own = filter({ emojis: ["🚀"], onMessagesOf: "own_agent" });
    expect(chatMatches("chat.reaction", own, OWN, person({ emoji: "🚀", messageAgentId: OWN }))).toBe(true);
    expect(chatMatches("chat.reaction", own, OWN, person({ emoji: "🚀", messageAgentId: "x" }))).toBe(false);
    // An agent's reaction only when asked.
    const agent = person({ authorType: "agent", userId: null, agentId: "other", emoji: "🚀" });
    expect(chatMatches("chat.reaction", f1, OWN, agent)).toBe(false);
    expect(chatMatches("chat.reaction", { ...f1, authors: "agent" }, OWN, agent)).toBe(true);
  });
});

test("a burst keeps the newest ten source references", () => {
  const ref = (i: number) => ({
    type: "chat.message",
    messageId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  });
  let event: Record<string, unknown> = ref(0);
  for (let i = 1; i < 15; i++) event = mergeChatEvents(event, ref(i));
  expect(event.events).toHaveLength(10);
  expect(event.extra).toBe(5);
  expect((event.events as { messageId: string }[]).at(-1)?.messageId).toBe(ref(14).messageId);
});

/** A chat routine of `@dev` that reports to its creator's DM. */
const chatRoutine = (event: "chat.message" | "chat.reaction", chat: Partial<ChatTriggerFilter>, creatorId?: string) =>
  createRoutine(routineDeps(f), creatorId ?? f.owner.id, f.org.id, {
    agentId: f.agent.id,
    prompt: "Resuma o que foi dito.",
    target: { type: "dm" },
    trigger: { type: "event", event, chat: { channelIds: [f.general.id], ...chat } },
  });

const runsOf = (routineId: string) =>
  f.db
    .select()
    .from(schema.routineRuns)
    .where(eq(schema.routineRuns.routineId, routineId))
    .orderBy(asc(schema.routineRuns.createdAt));

/** Runs every queued chat job as the worker would; returns how many routines they fired. */
async function drain() {
  const jobs = await f.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, CHAT_ROUTINE_JOB)));
  let fired = 0;
  for (const job of jobs) {
    fired += await handleChatEvent(f.db, f.org.id, job.payload);
    await f.db.delete(schema.outbox).where(eq(schema.outbox.id, job.id));
  }
  return fired;
}

type Who = { person: string } | { agent: string; runId?: string; hop?: number };
const say = (
  body: string,
  who: Who,
  extra: { meta?: Record<string, unknown>; threadId?: string; origin?: schema.MessageOrigin } = {},
) =>
  insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author:
      "person" in who
        ? { type: "person", userId: who.person }
        : who.runId
          ? { type: "agent", agentId: who.agent, runId: who.runId, hop: who.hop ?? 0 }
          : { type: "agent", agentId: who.agent, runId: null, hop: who.hop ?? 0, stretchId: null },
    body,
    ...extra,
  });

async function otherAgent() {
  const agent = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Atlas", handle: "atlas", role: "Analyst", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: agent.id });
  return agent;
}

describe("firing", () => {
  test("a person's matching message starts a run with the message as outside data", async () => {
    f = await setup();
    const routine = await chatRoutine("chat.message", { contains: ["incidente"] });
    expect(routine.trigger).toMatchObject({
      type: "event",
      event: "chat.message",
      chat: { channelIds: [f.general.id] },
    });
    await say("tudo calmo", { person: f.owner.id });
    expect(await drain()).toBe(0);
    const posted = await say("Temos um incidente no checkout", { person: f.owner.id });
    expect(await drain()).toBe(1);
    const [run] = await runsOf(routine.id);
    expect(run?.trigger).toBe("event");
    expect(run?.event).toMatchObject({ type: "chat.message", messageId: posted.id });
    expect(JSON.stringify(run?.event)).not.toContain(posted.body);
    const current = await readChatRoutineEvent(f.db, f.org.id, routine.id, run?.event ?? {});
    expect(current?.events).toMatchObject([{ text: posted.body, channel: { name: "general" } }]);
    // The same message never fires it twice.
    await f.db.insert(schema.outbox).values({
      orgId: f.org.id,
      kind: CHAT_ROUTINE_JOB,
      payload: { kind: "message", messageId: posted.id },
    });
    expect(await drain()).toBe(0);
  });

  test("a channel nobody watches queues no job", async () => {
    f = await setup();
    await say("olá", { person: f.owner.id });
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, CHAT_ROUTINE_JOB));
    expect(jobs).toHaveLength(0);
  });

  test("never the agent's own message, nor anything a routine wrote or started", async () => {
    f = await setup();
    const routine = await chatRoutine("chat.message", { authors: "any" });
    await say("eu mesmo", { agent: f.agent.id });
    expect(await drain()).toBe(0);
    // A routine's trigger written on a person's behalf, and a routine's own post.
    await say("brief", { person: f.owner.id }, { meta: { background: true } });
    const atlas = await otherAgent();
    await say("relatório", { agent: atlas.id }, { meta: { routine: { id: routine.id } } });
    expect(await drain()).toBe(0);
    // An agent's message in a chain a routine's background run started.
    const brief = await say("trabalho", { person: f.owner.id }, { meta: { background: true } });
    const [bg] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: atlas.id,
        channelId: f.general.id,
        threadRootId: brief.id,
        triggerMessageId: brief.id,
        trigger: "mention",
        hop: 0,
        background: true,
      })
      .returning();
    await say("feito", { agent: atlas.id, runId: bg?.id ?? "" });
    expect(await drain()).toBe(0);
    expect(await runsOf(routine.id)).toHaveLength(0);
  });

  test.each(["false", "true"])(
    "MCP relays and their agent descendants never match (descendant: %s)",
    async (isDescendant) => {
      const descendant = isDescendant === "true";
      f = await setup();
      await chatRoutine("chat.message", { authors: "any" });
      const root = await say("MCP relayed under the member's identity", { person: f.owner.id }, { origin: "mcp" });
      const atlas = await otherAgent();
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: atlas.id,
          channelId: f.general.id,
          threadRootId: root.id,
          triggerMessageId: root.id,
          trigger: "mention",
          hop: 0,
        })
        .returning();
      if (!run) throw new Error("no agent run");
      const reply = await say("Agent reply to the relayed message", { agent: atlas.id, runId: run.id });
      const control = await say("A member's own words", { person: f.owner.id });
      expect(
        await handleChatEvent(f.db, f.org.id, { kind: "message", messageId: (descendant ? reply : root).id }),
      ).toBe(0);
      expect(await handleChatEvent(f.db, f.org.id, { kind: "message", messageId: control.id })).toBe(1);
      expect(
        await previewChatTrigger(f.db, f.owner.id, f.org.id, {
          agentId: f.agent.id,
          event: "chat.message",
          filter: { channelIds: [f.general.id], authors: "any" },
        }),
      ).toMatchObject({ count: 1 });
    },
  );

  test("other agents only when asked and below the hop limit", async () => {
    f = await setup();
    const people = await chatRoutine("chat.message", {});
    const atlas = await otherAgent();
    const posted = await say("oi", { agent: atlas.id });
    expect(await drain()).toBe(0);
    await updateRoutine(routineDeps(f), f.owner.id, f.org.id, people.id, {
      trigger: { type: "event", event: "chat.message", chat: { channelIds: [f.general.id], authors: "agent" } },
    });
    await f.db.insert(schema.outbox).values({
      orgId: f.org.id,
      kind: CHAT_ROUTINE_JOB,
      payload: { kind: "message", messageId: posted.id },
    });
    expect(await drain()).toBe(1);
    await say("de novo", { agent: atlas.id, hop: 2 });
    expect(await drain()).toBe(0);
  });

  test("a confidential thread never fires one", async () => {
    f = await setup();
    await chatRoutine("chat.message", {});
    const root = await say("raiz", { person: f.owner.id });
    await drain();
    await f.db
      .insert(schema.confidentialThreads)
      .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: root.id });
    await say("segredo", { person: f.owner.id }, { threadId: root.id });
    expect(await drain()).toBe(0);
  });

  test("a reaction fires its routine; an agent's only when asked", async () => {
    f = await setup();
    const routine = await chatRoutine("chat.reaction", { emojis: ["🚀"] });
    const posted = await say("lançamos", { person: f.owner.id });
    await drain();
    await addReaction(f.db, f.owner.id, f.org.id, posted.id, "🎉");
    expect(await drain()).toBe(0);
    await addReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
    expect(await drain()).toBe(1);
    const atlas = await otherAgent();
    await addAgentReaction(f.db, { orgId: f.org.id, agentId: atlas.id, messageId: posted.id, reaction: "🚀" });
    expect(await drain()).toBe(0);
    expect(await runsOf(routine.id)).toHaveLength(1);
  });
});

provePrivacy(import.meta.path)("workspace chat routines ignore reactions to personal work cards", async (compare) => {
  f = await setup();
  const reader = await addMember(f.db, f.org.id, "admin", "reader");
  const dot = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Personal", handle: "personal", scope: "personal" },
    { model: f.agent.model },
  );
  const routine = await chatRoutine("chat.reaction", { emojis: ["🚀"] }, reader.id);
  const datum = "Only the owner sees this approval";
  const card = await say(datum, { agent: dot.id }, { meta: { approvalId: crypto.randomUUID() } });
  const shared = await say("Visible reply", { agent: dot.id });
  await addReaction(f.db, f.owner.id, f.org.id, card.id, "🚀");
  await addReaction(f.db, f.owner.id, f.org.id, shared.id, "🚀");
  const reactions = await f.db
    .select()
    .from(schema.messageReactions)
    .where(eq(schema.messageReactions.orgId, f.org.id));
  const event = {
    type: "chat.reaction",
    events: reactions.map(({ id, messageId }) => ({ messageId, reactionId: id })),
  };
  const output = await readChatRoutineEvent(f.db, f.org.id, routine.id, event);
  compare(await listMessages(f.db, f.owner.id, f.org.id, f.general.id), output, datum);
  expect(output?.events.map(({ text }) => text)).toEqual(["Visible reply"]);
  expect(await drain()).toBe(1);
  const preview = await previewChatTrigger(f.db, reader.id, f.org.id, {
    agentId: f.agent.id,
    event: "chat.reaction",
    filter: { emojis: ["🚀"], channelIds: [f.general.id] },
  });
  expect(preview).toMatchObject({ count: 1, scanned: 1 });
});

describe("privacy", () => {
  test("only channels both its agent and its creator read; checked again when it fires", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    // A channel the agent isn't in.
    const vendas = await createChannel(f.db, f.owner.id, f.org.id, { name: "vendas" });
    await expect(chatRoutine("chat.message", { channelIds: [vendas.id] })).rejects.toMatchObject({
      code: "routine.chat_channel_not_allowed",
    });
    // A private channel its creator only reads as an administrator.
    const secreto = await createChannel(f.db, bia.id, f.org.id, { name: "secreto", visibility: "private" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: secreto.id, agentId: f.agent.id });
    await expect(chatRoutine("chat.message", { channelIds: [secreto.id] })).rejects.toMatchObject({
      code: "routine.chat_channel_not_allowed",
    });
    // Never a DM.
    const [dm] = await f.db.select().from(schema.channels).where(eq(schema.channels.kind, "dm")).limit(1);
    if (dm) {
      await expect(chatRoutine("chat.message", { channelIds: [dm.id] })).rejects.toMatchObject({
        code: "routine.chat_channel_not_allowed",
      });
    }
    // Bia's routine on #general (she owns the agent) stops hearing it once she left.
    await f.db.update(schema.agents).set({ ownerUserId: bia.id }).where(eq(schema.agents.id, f.agent.id));
    const hers = await chatRoutine("chat.message", {}, bia.id);
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, f.general.id), eq(schema.channelMembers.userId, bia.id)));
    await say("algo", { person: f.owner.id });
    expect(await drain()).toBe(0);
    expect(await runsOf(hers.id)).toHaveLength(0);
  });
});

describe("limits", () => {
  test("10 routines on a channel, and the watches go with a deleted routine", async () => {
    f = await setup();
    const made = [];
    for (let i = 0; i < CHAT_LIMITS.perChannel; i++) made.push(await chatRoutine("chat.message", {}));
    await expect(chatRoutine("chat.message", {})).rejects.toMatchObject({ code: "routine.chat_channel_full" });
    await deleteRoutine(routineDeps(f), f.owner.id, f.org.id, made[0]?.id ?? "");
    const watches = await f.db.select().from(schema.routineChatWatches);
    expect(watches).toHaveLength(CHAT_LIMITS.perChannel - 1);
    expect(await chatRoutine("chat.message", {})).toBeTruthy();
  });

  test("counts starts under the lock, even if their rows were queued more than an hour ago", async () => {
    f = await setup();
    const routine = await chatRoutine("chat.message", {});
    await say("Um evento que pode começar agora", { person: f.owner.id });
    expect(await drain()).toBe(1);
    const [pending] = await runsOf(routine.id);
    if (!pending) throw new Error("no run");
    const now = Date.now();
    await f.db.insert(schema.routineRuns).values(
      Array.from({ length: CHAT_LIMITS.runsPerHour }, (_, i) => ({
        orgId: f.org.id,
        routineId: routine.id,
        at: new Date(now - 7_200_000 + i),
        createdAt: new Date(now - 7_200_000 + i),
        chatStartedAt: new Date(now - 1_800_000 + i),
        trigger: "event",
        status: "reported",
        finishedAt: new Date(),
      })),
    );
    await expect(executeRoutineRun(routineDeps(f), pending.id)).rejects.toMatchObject({ handback: true });
    expect((await runsOf(routine.id)).at(-1)).toMatchObject({ id: pending.id, agentRunId: null, status: "queued" });
    await f.db
      .update(schema.routineRuns)
      .set({ chatStartedAt: new Date(now - 3_600_001) })
      .where(eq(schema.routineRuns.routineId, routine.id));
    await executeRoutineRun(routineDeps(f), pending.id);
    expect((await runsOf(routine.id)).at(-1)).toMatchObject({
      id: pending.id,
      status: "started",
      chatStartedAt: expect.any(Date),
    });
  });

  test("a burst keeps receipts for discarded events without growing the run JSON", async () => {
    f = await setup();
    const routine = await chatRoutine("chat.message", {});
    const first = await say("first event", { person: f.owner.id });
    for (let i = 0; i < 12; i++) await say(`event ${i}`, { person: f.owner.id });
    expect(await drain()).toBe(13);
    const [run] = await runsOf(routine.id);
    expect(run?.event?.events).toHaveLength(10);
    expect(run?.event?.extra).toBe(3);
    expect(run?.event).not.toHaveProperty("dedupeKeys");
    expect(await handleChatEvent(f.db, f.org.id, { kind: "message", messageId: first.id })).toBe(0);
  });

  test("concurrent edits compete for one remaining watch, and deletion releases it", async () => {
    f = await setup();
    const extra = await createChannel(f.db, f.owner.id, f.org.id, { name: "other-source" });
    await addChannelMember(f.db, f.owner.id, f.org.id, extra.id, { agentId: f.agent.id });
    for (let i = 0; i < CHAT_LIMITS.perChannel - 1; i++) await chatRoutine("chat.message", { channelIds: [extra.id] });
    const first = await chatRoutine("chat.message", {});
    const second = await chatRoutine("chat.message", {});
    const changed = await Promise.allSettled(
      [first, second].map(({ id }) =>
        updateRoutine(routineDeps(f), f.owner.id, f.org.id, id, {
          trigger: { type: "event", event: "chat.message", chat: { channelIds: [extra.id] } },
        }),
      ),
    );
    expect(changed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(changed.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "routine.chat_channel_full" } },
    ]);
    await deleteChannel(routineDeps(f), f.owner.id, f.org.id, extra.id, extra.name);
    const left = await f.db
      .select()
      .from(schema.routineChatWatches)
      .where(eq(schema.routineChatWatches.channelId, extra.id));
    expect(left).toEqual([]);
  });
});

describe("preview", () => {
  test("counts last week's matches with the same filters", async () => {
    f = await setup();
    const atlas = await otherAgent();
    await say("deploy feito", { person: f.owner.id });
    await say("deploy de novo", { person: f.owner.id });
    await say("almoço?", { person: f.owner.id });
    await say("deploy pelo agente", { agent: atlas.id });
    await say("deploy do routine", { person: f.owner.id }, { meta: { background: true } });
    const old = await say("deploy antigo", { person: f.owner.id });
    await f.db
      .update(schema.messages)
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where(eq(schema.messages.id, old.id));
    const preview = (chat: Partial<ChatTriggerFilter>) =>
      previewChatTrigger(f.db, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        event: "chat.message",
        filter: { channelIds: [f.general.id], ...chat },
      });
    expect(await preview({ contains: ["deploy"] })).toMatchObject({ count: 2, truncated: false });
    expect(await preview({ contains: ["deploy"], authors: "any" })).toMatchObject({ count: 3 });
  });

  test("refuses a channel the person doesn't read", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const secreto = await createChannel(f.db, f.owner.id, f.org.id, { name: "secreto", visibility: "private" });
    await expect(
      previewChatTrigger(f.db, bia.id, f.org.id, {
        agentId: f.agent.id,
        event: "chat.message",
        filter: { channelIds: [secreto.id] },
      }),
    ).rejects.toThrow();
  });
});

test("re-reads retained sources and skips a queued run after the agent leaves", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.message", {});
  const visible = await say("still visible", { person: f.owner.id });
  const sealed = await say("sealed after queueing", { person: f.owner.id });
  const deleted = await say("deleted after queueing", { person: f.owner.id });
  expect(await drain()).toBe(3);
  const [run] = await runsOf(routine.id);
  if (!run?.event) throw new Error("no event");
  await f.db
    .insert(schema.confidentialThreads)
    .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: sealed.id });
  await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, deleted.id));
  const data = await readChatRoutineEvent(f.db, f.org.id, routine.id, run.event);
  expect(data?.events.map((e) => e.messageId)).toEqual([visible.id]);
  expect(data?.omitted).toBe(2);
  await f.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, f.general.id), eq(schema.channelMembers.agentId, f.agent.id)));
  await executeRoutineRun(routineDeps(f), run.id);
  expect((await runsOf(routine.id))[0]).toMatchObject({
    status: "skipped",
    code: "chat_sources_unavailable",
    agentRunId: null,
  });
});

test("rechecks after the routine has queued the agent run and before its model is called", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.message", {});
  const posted = await say("only in this event", { person: f.owner.id });
  expect(await drain()).toBe(1);
  const [run] = await runsOf(routine.id);
  if (!run) throw new Error("no routine run");
  await executeRoutineRun(routineDeps(f), run.id);
  const [started] = await runsOf(routine.id);
  if (!started?.agentRunId) throw new Error("no agent run");
  const [agentRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, started.agentRunId));
  const [briefMessage] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, agentRun?.triggerMessageId ?? ""));
  const brief = briefMessage && routineBriefOf(briefMessage.meta);
  if (!agentRun || !brief) throw new Error("no brief");
  expect((await chatSourceBlock(f.db, agentRun, brief))?.text).toContain(posted.body);
  await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, posted.id));
  await executeRun(f.jobDeps, agentRun.id, { finalAttempt: true });
  expect((await runsOf(routine.id))[0]).toMatchObject({ status: "skipped", code: "chat_sources_unavailable" });
});

test("a manager must take over to redirect a report and cannot take over without seeing the source", async () => {
  f = await setup();
  const privateChannel = await createChannel(f.db, f.owner.id, f.org.id, {
    name: "private-source",
    visibility: "private",
  });
  await addChannelMember(f.db, f.owner.id, f.org.id, privateChannel.id, { agentId: f.agent.id });
  const routine = await chatRoutine("chat.message", { channelIds: [privateChannel.id] });
  const manager = await addMember(f.db, f.org.id, "admin", "editor");
  const patches: RoutinePatch[] = [
    { target: { type: "channel", channelId: f.general.id } },
    { report: "always" },
    { trigger: { type: "event", event: "chat.message", chat: { channelIds: [f.general.id] } } },
  ];
  for (const patch of patches) {
    await expect(updateRoutine(routineDeps(f), manager.id, f.org.id, routine.id, patch)).rejects.toMatchObject({
      code: "routine.chat_take_over",
    });
  }
  try {
    await takeOverRoutine(routineDeps(f), manager.id, f.org.id, routine.id);
    throw new Error("takeover succeeded");
  } catch (error) {
    expect(error).toMatchObject({ code: "routine.chat_channel_not_allowed" });
    expect(JSON.stringify(error)).not.toContain(privateChannel.name);
  }
});

test("an old watch row cannot queue a removed channel's event", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.message", {});
  await f.db
    .update(schema.routines)
    .set({ eventFilter: { channelIds: [] } })
    .where(eq(schema.routines.id, routine.id));
  await say("out of scope", { person: f.owner.id });
  expect(await drain()).toBe(0);
});

test("a removed reaction's job does not match its replacement insertion", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.reaction", { emojis: ["🚀"] });
  const posted = await say("launch", { person: f.owner.id });
  await addReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
  expect(await drain()).toBe(1);
  await removeReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
  await addReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
  await removeReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
  await addReaction(f.db, f.owner.id, f.org.id, posted.id, "🚀");
  expect(await drain()).toBe(1);
  const [run] = await runsOf(routine.id);
  const fresh = await readChatRoutineEvent(f.db, f.org.id, routine.id, run?.event ?? {});
  expect(fresh?.events).toHaveLength(1);
  expect(fresh?.omitted).toBe(1);
});

test("preview refuses a readable channel without the agent and matches an agent reaction's run", async () => {
  f = await setup();
  const atlas = await otherAgent();
  const posted = await say("launch", { person: f.owner.id });
  const [background] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: atlas.id,
      channelId: f.general.id,
      threadRootId: posted.id,
      triggerMessageId: posted.id,
      trigger: "mention",
      hop: 0,
      background: true,
    })
    .returning();
  if (!background) throw new Error("no background run");
  await addAgentReaction(
    f.db,
    { orgId: f.org.id, agentId: atlas.id, messageId: posted.id, reaction: "🚀" },
    undefined,
    { runId: background.id },
  );
  const preview = (channelId: string) =>
    previewChatTrigger(f.db, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      event: "chat.reaction",
      filter: { channelIds: [channelId], authors: "agent", emojis: ["🚀"] },
    });
  expect(await preview(f.general.id)).toEqual({ count: 0, scanned: 1, truncated: false });
  const noAgent = await createChannel(f.db, f.owner.id, f.org.id, { name: "no-agent" });
  await expect(preview(noAgent.id)).rejects.toMatchObject({ code: "routine.chat_channel_not_allowed" });
});

test("the prompt keeps its newest event and says how many it omitted", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.message", {});
  for (let i = 0; i < 3; i++) {
    const m = await say(`source-${i}`, { person: f.owner.id });
    await f.db
      .update(schema.messages)
      .set({ body: `source-${i} ${'"'.repeat(3_000)}` })
      .where(eq(schema.messages.id, m.id));
    await drain();
  }
  const [run] = await runsOf(routine.id);
  const data = await readChatRoutineEvent(f.db, f.org.id, routine.id, run?.event ?? {});
  if (!data) throw new Error("no source");
  const text = chatRoutineEventText(data);
  expect(text).toContain("source-2");
  expect(text).not.toContain("source-0");
  expect(text).toContain('"omitted": 2');
  expect(text).not.toContain("more characters cut");
});

test("preview and live matching use the same Unicode case folding", async () => {
  f = await setup();
  const chat = { channelIds: [f.general.id], regex: "^k$" };
  await chatRoutine("chat.message", chat);
  await say("K", { person: f.owner.id });
  expect(
    await previewChatTrigger(f.db, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      event: "chat.message",
      filter: chat,
    }),
  ).toMatchObject({ count: 1 });
  expect(await drain()).toBe(1);
});

test("delayed jobs cannot push newer sources out of a full burst", async () => {
  f = await setup();
  const routine = await chatRoutine("chat.message", {});
  const since = Date.now() - 60_000;
  const messages = [];
  for (let i = 0; i <= CHAT_LIMITS.eventsPerRun; i++) {
    const posted = await say(`source ${i}`, { person: f.owner.id });
    await f.db
      .update(schema.messages)
      .set({ createdAt: new Date(since + i) })
      .where(eq(schema.messages.id, posted.id));
    messages.push(posted);
  }
  const [oldest, ...newer] = messages;
  if (!oldest) throw new Error("no oldest event");
  for (const message of [...newer, oldest]) {
    expect(await handleChatEvent(f.db, f.org.id, { kind: "message", messageId: message.id })).toBe(1);
  }
  const [run] = await runsOf(routine.id);
  expect(run?.event?.events).toMatchObject(messages.slice(1).map(({ id }) => ({ messageId: id })));
});

test.each(["message", "reaction"] as const)(
  "burst ordering keeps PostgreSQL microseconds for %s sources",
  async (kind) => {
    f = await setup();
    const event = kind === "message" ? "chat.message" : "chat.reaction";
    const routine = await chatRoutine(event, kind === "reaction" ? { emojis: ["🚀"] } : {});
    const messages = await Promise.all([say("one", { person: f.owner.id }), say("two", { person: f.owner.id })]);
    const sources = [];
    for (const message of messages) {
      if (kind === "message") {
        sources.push({ id: message.id, messageId: message.id });
      } else {
        await addReaction(f.db, f.owner.id, f.org.id, message.id, "🚀");
        const [reaction] = await f.db
          .select()
          .from(schema.messageReactions)
          .where(eq(schema.messageReactions.messageId, message.id));
        if (!reaction) throw new Error("no reaction");
        sources.push({ id: reaction.id, reactionId: reaction.id, messageId: message.id });
      }
    }
    const [newer, older] = sources.sort((a, b) => a.id.localeCompare(b.id));
    if (!newer || !older) throw new Error("missing sources");
    const second = new Date(Date.now() - 60_000).toISOString().slice(0, 19);
    for (const [source, fraction] of [
      [newer, "000900"],
      [older, "000100"],
    ] as const) {
      const table = kind === "message" ? schema.messages : schema.messageReactions;
      const ts = `${second}.${fraction}Z`;
      await f.db
        .update(table)
        .set({ createdAt: sql`${ts}::timestamptz` })
        .where(eq(table.id, source.id));
      expect(await handleChatEvent(f.db, f.org.id, { kind, ...source })).toBe(1);
    }
    const [run] = await runsOf(routine.id);
    expect(run?.event?.events).toMatchObject([{ messageId: older.messageId }, { messageId: newer.messageId }]);
    const current = await readChatRoutineEvent(f.db, f.org.id, routine.id, run?.event ?? {});
    expect(current?.events).toMatchObject([
      { messageId: newer.messageId, at: `${second}.000900Z` },
      { messageId: older.messageId, at: `${second}.000100Z` },
    ]);
  },
);
