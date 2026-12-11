import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { and, asc, eq, inArray, isNotNull, rowsOf, schema, sql } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import { systemText } from "@agenteschat/providers";
import {
  addChannelMember,
  archiveAgent,
  askAgentToImplement,
  assignHandle,
  authenticateExternalAgent,
  CONSULTATION_TTL_MS,
  clearCaches,
  consentView,
  consultationConversation,
  consultationsIn,
  continueRun,
  createAgent,
  createArtifact,
  createAskAgentToolSource,
  createExternalAgent,
  createIssue,
  createToolGateway,
  deliverExternalWebhook,
  deliverWakeEvent,
  drainOutbox,
  EXTERNAL_LATE_ANSWER_MS,
  EXTERNAL_NOTE_WAIT_MS,
  type ExternalAgentPrincipal,
  eventDescriptors,
  expireConsultations,
  externalOrigins,
  getExternalAgent,
  grantAgent,
  handOffsFrom,
  insertMessage,
  listExternalAgents,
  listMessages,
  MCP_EVENT_DELIVERY_JOB,
  type Message,
  markThreadConfidential,
  openAgentDm,
  openDm,
  PERSONAL_LIMITS,
  personalOwnerActive,
  postAsExternalAgent,
  postPersonMessage,
  readExternalConversation,
  readExternalThread,
  readInbox,
  recordWakes,
  replyThreadOf,
  restartAfterStopAndSend,
  revokeGrant,
  rotateExternalToken,
  sendNote,
  sendTestWake,
  setPersonalAgentHold,
  subscribeEvent,
  type Transcript,
  unarchiveAgent,
  updateExternalWebhook,
  WAKE_DELIVERY_ATTEMPTS,
  WAKE_PARKED_RETRY_MS,
  wakeExternalInThread,
  wakeJsonSchema,
} from "../src";
import { CONFIDENTIAL_KEEP_DAYS } from "../src/confidential";
import { pruneConfidential } from "../src/confidential-prune";
import type { ConsultationOrigin } from "../src/consultation-origins";
import { lockAudience } from "../src/consultation-origins";
import { enqueueRunJob } from "../src/mission-runs";
import type { OutboxJob } from "../src/outbox";
import { admitFile, admitHeldMessages } from "../src/personal-agents/admit";
import { heldWordsForPeople } from "../src/personal-agents/held-text";
import { absorb } from "../src/personal-agents/provenance";
import { audienceOfAnchors, ensurePersonalAudience } from "../src/personal-agents/reach";
import { settleReach } from "../src/reach";
import { handOnMessages } from "../src/run-inbox";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

/**
 * Personal external agents and consultations of external agents (ADR 0283 §10, §13): a member's own ChatGPT dot or
 * Grok Bot, managed by its owner alone, woken by its owner alone; and another agent's question or note to any external
 * agent, answered through `/mcp`.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const PUBLIC_DNS = async () => ["93.184.215.14"];
const deps = () => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  pubsub: f.pubsub,
  resolveHost: PUBLIC_DNS,
  publicUrl: "https://chat.example.com",
});
const traffic = () => ({ db: f.db, pubsub: f.pubsub, rateLimiter: createMemoryRateLimiter() });
const codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

/** A member with their own handle, in #general. */
async function member(name: string, role: "member" | "admin" = "member") {
  const user = await addMember(f.db, f.org.id, role, name);
  await assignHandle(f.db, f.org.id, user.id);
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: user.id });
  return user;
}

/** `userId`'s own personal external agent, with its token's principal. */
async function personalExternal(userId: string, name = "Dot", handle = "dot") {
  const out = await createExternalAgent(deps(), userId, f.org.id, { name, handle, scope: "personal" });
  const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
  return { agentId: out.externalAgent.agent.id, principal, out };
}

/** The workspace's external agent @grok, in #general. */
async function workspaceExternal() {
  const out = await createExternalAgent(deps(), f.owner.id, f.org.id, { name: "Grok", handle: "grok" });
  const agentId = out.externalAgent.agent.id;
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId });
  const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
  return { agentId, principal };
}

const post = (userId: string, body: string, channelId = f.general.id, threadId?: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, channelId, { body, threadId });

const runsOf = (agentId: string) => f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agentId));

const consultations = () =>
  f.db
    .select()
    .from(schema.agentConsultations)
    .orderBy(asc(schema.agentConsultations.createdAt), asc(schema.agentConsultations.id));

/** The `consult_reply` notices written in a conversation, oldest first. */
async function noticesIn(channelId: string) {
  const rows = await f.db
    .select({ meta: schema.messages.meta })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.channelId, channelId),
        sql`${schema.messages.meta} -> 'notice' ->> 'kind' = 'consult_reply'`,
      ),
    )
    .orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));
  return rows.map((r) => (r.meta as { notice: { text: string; refs: Record<string, string> } }).notice);
}

const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content);
const inAgentDm = (req: ModelRequest) => systemText(req.system).includes("A private conversation between agents");

/** @dev asks @grok (or hands it work) when a person says so, and relays what comes back. */
const devAsks = (req: ModelRequest) => {
  if (inAgentDm(req)) return { chunks: ["ok"] };
  const last = lastText(req);
  if (last.includes("consult_reply") || last.includes("answer")) return { chunks: ["Relayed."] };
  if (last.includes("tool_result")) return { chunks: ["Asked @grok."] };
  if (last.includes("ask grok"))
    return { chunks: [], toolUses: [{ name: "ask_agent", input: { agent: "@grok", question: "Is staging up?" } }] };
  if (last.includes("hand grok"))
    return {
      chunks: [],
      toolUses: [{ name: "tell_agent", input: { agent: "@grok", message: "Watch the deploy and report." } }],
    };
  if (last.includes("ask dot"))
    return { chunks: [], toolUses: [{ name: "ask_agent", input: { agent: "@dot", question: "What's on today?" } }] };
  return { chunks: ["ok"] };
};

describe("a personal external agent (ADR 0283 §2, §10)", () => {
  test("any member makes one for themselves: external, personal, answering only them", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { out, principal } = await personalExternal(bruno.id);
    expect(out.token).toMatch(/^agx_/);
    expect(out.externalAgent.agent).toMatchObject({ scope: "personal", ownerUserId: bruno.id, external: true });
    expect(principal).toMatchObject({ kind: "external_agent", handle: "dot" });
    const [row] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, out.externalAgent.agent.id));
    expect(row).toMatchObject({ external: true, scope: "personal", audienceMode: "owner", consultable: false });
  });

  test("its owner alone sees and manages its token and webhook: never an admin nor another member", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const ana = await member("ana");
    const admin = await member("carla", "admin");
    const { agentId } = await personalExternal(bruno.id);
    expect((await listExternalAgents(f.db, bruno.id, f.org.id)).map((x) => x.agent.id)).toEqual([agentId]);
    for (const other of [ana.id, admin.id, f.owner.id]) {
      expect((await listExternalAgents(f.db, other, f.org.id)).map((x) => x.agent.id)).not.toContain(agentId);
      expect(await codeOf(getExternalAgent(f.db, other, f.org.id, agentId))).toBe("forbidden");
      expect(await codeOf(rotateExternalToken(deps(), other, f.org.id, agentId))).toBe("forbidden");
      expect(
        await codeOf(
          updateExternalWebhook(deps(), other, f.org.id, agentId, {
            webhookUrl: "https://bot.example.com/hook",
            webhookKey: "k-123",
          }),
        ),
      ).toBe("forbidden");
    }
    const rotated = await rotateExternalToken(deps(), bruno.id, f.org.id, agentId);
    expect(rotated.token).toMatch(/^agx_/);
    const hooked = await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-123",
    });
    expect(hooked.webhook).toMatchObject({ url: "https://bot.example.com/hook", auth: "bearer" });
  });

  test("at most 10 external among a person's personal agents, apart from the workspace's", async () => {
    f = await setup();
    const bruno = await member("bruno");
    await createExternalAgent(deps(), f.owner.id, f.org.id, { name: "Grok", handle: "grok" });
    for (let i = 0; i < PERSONAL_LIMITS.external; i++) await personalExternal(bruno.id, `Dot ${i}`, `dot-${i}`);
    expect(await codeOf(personalExternal(bruno.id, "One more", "one-more"))).toBe("personal_agent.external_limit");
    // Someone else's limit is their own, and the workspace's agents are counted apart.
    const ana = await member("ana");
    expect((await personalExternal(ana.id)).agentId).toBeString();
    expect(
      (await createExternalAgent(deps(), f.owner.id, f.org.id, { name: "Grok 2", handle: "grok-2" })).token,
    ).toMatch(/^agx_/);
  });

  test("none while the workspace turns personal agents off; a workspace one still needs manage_agents", async () => {
    f = await setup();
    const bruno = await member("bruno");
    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, personalAgents: { enabled: false } })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { personalAgents: { enabled: false } } });
    expect(await codeOf(personalExternal(bruno.id))).toBe("personal_agent.disabled");
    expect(await codeOf(createExternalAgent(deps(), bruno.id, f.org.id, { name: "Grok", handle: "grok" }))).toBe(
      "forbidden",
    );
  });

  test("a connection made as it acts as it only while its owner is a member and no admin holds it", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const ana = await member("ana");
    const { agentId } = await personalExternal(bruno.id);
    expect((await grantAgent(f.db, { orgId: f.org.id, userId: bruno.id, agentId }, { fresh: true }))?.id).toBe(agentId);
    // Anyone else's connection as it never acts as it.
    expect(await grantAgent(f.db, { orgId: f.org.id, userId: ana.id, agentId }, { fresh: true })).toBeNull();
    expect(await grantAgent(f.db, { orgId: f.org.id, userId: f.owner.id, agentId }, { fresh: true })).toBeNull();
    await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, agentId, true);
    expect(await grantAgent(f.db, { orgId: f.org.id, userId: bruno.id, agentId }, { fresh: true })).toBeNull();
    await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, agentId, false);
    await f.db
      .delete(schema.organizationMembers)
      .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, bruno.id)));
    expect(await grantAgent(f.db, { orgId: f.org.id, userId: bruno.id, agentId }, { fresh: true })).toBeNull();
  });
});

describe("who wakes a personal external agent (ADR 0283 §4, §10)", () => {
  test("its owner's DM wakes it; another member's mention of @dot names nothing of it", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const ana = await member("ana");
    const { agentId } = await personalExternal(bruno.id);
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const hello = await post(bruno.id, "hello", dm.id);
    await drainOutbox(f.db, f.handlers);
    const inbox = await readInbox(f.db, f.org.id, agentId, {});
    expect(inbox.items.map((w) => [w.message_id, w.reason])).toEqual([[hello.id, "dm"]]);
    // Another member can't open a DM with it, and their @dot is plain text.
    expect(await codeOf(openDm(f.db, ana.id, f.org.id, { agentId }))).not.toBe("none");
    await post(ana.id, "@dot are you there?");
    await drainOutbox(f.db, f.handlers);
    expect(await runsOf(agentId)).toHaveLength(1);
  });

  test("in a thread it wrote, its owner's reply wakes it and another member's doesn't", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const ana = await member("ana");
    const { agentId, principal } = await personalExternal(bruno.id);
    // Phase 1's membership-based reach (`externalReadsSql`): it reads #general here as a member.
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId });
    const { message: root } = await postAsExternalAgent(traffic(), principal, {
      channelId: f.general.id,
      text: "Morning summary",
    });
    const reply = async (userId: string) => {
      const m = await post(userId, "thanks", f.general.id, root.id);
      return wakeExternalInThread(f.db, {
        id: m.id,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: root.id,
        authorType: "person",
        authorUserId: userId,
        mentionedAgentIds: [],
        mentionedUserIds: [],
      });
    };
    expect(await reply(ana.id)).toBe(0);
    expect(await reply(bruno.id)).toBe(1);
  });

  test("a wake in a conversation it doesn't read (no membership yet: phase 2 brings its reach) is neither shown nor sent", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await post(bruno.id, "@dot summarize this channel");
    await drainOutbox(f.db, f.handlers);
    expect(await runsOf(agentId)).toHaveLength(1);
    expect((await readInbox(f.db, f.org.id, agentId, {})).items).toHaveLength(0);
    const deliveries = await f.db
      .select()
      .from(schema.outbox)
      .where(sql`${schema.outbox.kind} in ('mcp_event.deliver', 'external_agent.webhook')`);
    expect(deliveries).toHaveLength(0);
  });

  test("another member's agent run never consults someone's personal external agent", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const bruno = await member("bruno");
    const ana = await member("ana");
    await personalExternal(bruno.id);
    await post(ana.id, "@dev ask dot");
    await drainOutbox(f.db, f.handlers);
    expect(await consultations()).toHaveLength(0);
  });
});

describe("consultations of an external agent (ADR 0283 §13)", () => {
  test("the wake carries the question; reply_to_message answers it and the asker relays it", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { agentId, principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    expect(row).toMatchObject({ targetAgentId: agentId, status: "open", kind: "question" });
    const wake = (await readInbox(f.db, f.org.id, agentId, {})).items.find((w) => w.reason === "consultation");
    expect(wake?.consultation).toMatchObject({
      id: row?.id,
      kind: "question",
      from: { agent: "dev" },
      question_message_id: row?.messageId,
    });
    expect(wake?.consultation?.instructions).toContain("reply_to_message");
    // Waiting on its post (the "waiting_external" state): the conversation's list says so.
    const [listed] = await consultationsIn(f.db, f.org.id, f.general.id, f.owner.id);
    expect(listed).toMatchObject({ status: "open", waiting: "external" });
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Staging is up." });
    await drainOutbox(f.db, f.handlers);
    const [closed] = await consultations();
    expect(closed).toMatchObject({ status: "answered", answer: "Staging is up." });
    const [notice] = await noticesIn(f.general.id);
    expect(notice?.text).toContain("Staging is up.");
    expect(notice?.refs).toMatchObject({ status: "answered", agentId });
    await drainOutbox(f.db, f.handlers);
    // The asker woke on the answer where it asked, and relayed it; the agents' DM itself wakes nobody.
    const devRuns = await runsOf(f.agent.id);
    expect(devRuns.filter((r) => r.channelId === f.general.id).length).toBeGreaterThanOrEqual(2);
    expect(devRuns.filter((r) => r.channelId === row?.channelId)).toHaveLength(0);
    const relayed = await f.db
      .select({ body: schema.messages.body })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, f.general.id), eq(schema.messages.authorAgentId, f.agent.id)));
    expect(relayed.map((m) => m.body)).toContain("Relayed.");
  });

  test("unanswered in 15 minutes the asker is told so; a late answer within a day reaches it, once", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    expect(row?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + CONSULTATION_TTL_MS);
    // Before its 15 minutes nothing closes it: no run of ours is at work to keep it alive, and none needs to.
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 10 * 60_000))).toBe(0);
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000))).toBe(1);
    const [expired] = await consultations();
    expect(expired?.status).toBe("expired");
    const [told] = await noticesIn(f.general.id);
    expect(told?.text).toContain(
      "@grok didn't answer within 15 minutes; its answer, if it comes, will reach you here.",
    );
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Sorry, staging is up." });
    await drainOutbox(f.db, f.handlers);
    const [late] = await consultations();
    expect(late).toMatchObject({ status: "expired", closeReason: "answered_late", answer: "Sorry, staging is up." });
    const notices = await noticesIn(f.general.id);
    expect(notices).toHaveLength(2);
    expect(notices[1]?.text).toContain("A late answer");
    expect(notices[1]?.refs).toMatchObject({ status: "answered", late: "1" });
    // The list shows the late answer as the answer it is.
    const [listed] = await consultationsIn(f.db, f.org.id, f.general.id, f.owner.id);
    expect(listed).toMatchObject({ closeReason: "answered_late", answer: "Sorry, staging is up." });
    // A second post is only a message there.
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Also, prod is up." });
    await drainOutbox(f.db, f.handlers);
    expect(await noticesIn(f.general.id)).toHaveLength(2);
  });

  test("an answer more than a day after the question expired is only a message", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "expired", expiresAt: new Date(Date.now() - EXTERNAL_LATE_ANSWER_MS - 60_000) })
      .where(eq(schema.agentConsultations.id, row?.id as string));
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Staging is up." });
    await drainOutbox(f.db, f.handlers);
    const [after] = await consultations();
    expect(after).toMatchObject({ status: "expired", closeReason: null, answer: null });
    expect(await noticesIn(f.general.id)).toHaveLength(0);
  });

  test("a note to an external agent waits a day, and its next post in that DM answers it", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { agentId, principal } = await workspaceExternal();
    await post(f.owner.id, "@dev hand grok the deploy");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    expect(row).toMatchObject({ kind: "note", status: "open", targetAgentId: agentId });
    expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + EXTERNAL_NOTE_WAIT_MS - 60_000);
    const wake = (await readInbox(f.db, f.org.id, agentId, {})).items.find((w) => w.reason === "note");
    expect(wake?.consultation).toMatchObject({ kind: "note", question_message_id: row?.messageId });
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000))).toBe(0);
    // post_message in that DM, without naming the note: the oldest open one of it there takes it.
    await postAsExternalAgent(traffic(), principal, { channelId: row?.channelId, text: "Deploy watched: all green." });
    await drainOutbox(f.db, f.handlers);
    const [closed] = await consultations();
    expect(closed).toMatchObject({ status: "answered", answer: "Deploy watched: all green." });
  });

  test("a note unanswered for a day ends with words that say so", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    await workspaceExternal();
    await post(f.owner.id, "@dev hand grok the deploy");
    await drainOutbox(f.db, f.handlers);
    expect(
      await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + EXTERNAL_NOTE_WAIT_MS + 60_000)),
    ).toBe(1);
    const [row] = await consultations();
    expect(row?.status).toBe("expired");
    const [told] = await noticesIn(f.general.id);
    expect(told?.text).toContain("@grok said nothing of it within 24 hours");
  });

  test("a post elsewhere, or by another agent, answers nothing", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    await postAsExternalAgent(traffic(), principal, { channelId: f.general.id, text: "Staging is up." });
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    expect(row?.status).toBe("open");
  });
});

/** The rollback blocks of ADRs 0281 and 0283, read from them and run as written. */
function adrBlocks(file: string, reason: string) {
  const adr = readFileSync(new URL(`../../../docs/adr/${file}`, import.meta.url), "utf8");
  const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)]
    .map((m) => (m[1] ?? "").replace(/^ {2}/gm, ""))
    .filter((b) => b.includes(reason));
  const rollback = blocks.find((b) => b.includes("operator_hold_at = now()"));
  const restore = blocks.find((b) => b.includes("operator_hold_at = NULL"));
  if (!rollback || !restore) throw new Error(`${file}'s rollback blocks not found`);
  const statements = (block: string) =>
    block
      .split(/;\n/)
      .reduce<string[]>((out, part) => {
        const last = out.at(-1);
        if (last !== undefined && (last.match(/\$\$/g) ?? []).length % 2 === 1)
          out[out.length - 1] = `${last};\n${part}`;
        else out.push(part);
        return out;
      }, [])
      .map((x) => x.trim().replace(/;$/, ""))
      .filter(Boolean);
  return { rollback: statements(rollback), restore: statements(restore) };
}

/** Phase 4's own pair of ADR 0283's rollback blocks: parking personal external agents' credentials, and back. */
function parkingBlocks() {
  const adr = readFileSync(new URL("../../../docs/adr/0283-personal-agents.md", import.meta.url), "utf8");
  const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").replace(/^ {2}/gm, ""));
  const park = blocks.find((b) => b.includes("INSERT INTO personal_agent_parked_credentials"));
  const restore = blocks.find((b) => b.includes("DELETE FROM personal_agent_parked_credentials;"));
  if (!park || !restore) throw new Error("ADR 0283's parking blocks not found");
  return { rollback: [park.trim().replace(/;$/, "")], restore: [restore.trim().replace(/;$/, "")] };
}

describe("a rollback past personal agents, and back (ADR 0283 §11)", () => {
  test("both blocks hold a personal external agent once and lift only their own holds, before or after 0281's", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    const { agentId: other } = await personalExternal(bruno.id, "Notes", "notes");
    const { agentId: grok } = await workspaceExternal();
    // An operator's own hold on one of them stays as it was.
    await f.db
      .update(schema.agents)
      .set({ operatorHoldAt: new Date(), operatorHoldReason: "operator" })
      .where(eq(schema.agents.id, other));
    const run = (list: string[]) =>
      f.db.transaction(async (tx) => {
        for (const statement of list) await tx.execute(sql.raw(statement));
      });
    const external = adrBlocks("0281-external-agents.md", "rollback.external_agent");
    const personal = adrBlocks("0283-personal-agents.md", "rollback.personal_agent");
    // The deploy holds personal agents first, then external ones, each idempotent.
    await run(personal.rollback);
    await run(external.rollback);
    await run(personal.rollback);
    const reasons = async () =>
      new Map(
        (await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, f.org.id))).map((a) => [
          a.id,
          a.operatorHoldReason,
        ]),
      );
    const held = await reasons();
    expect(held.get(agentId)).toBe("rollback.personal_agent");
    expect(held.get(other)).toBe("operator");
    expect(held.get(grok)).toBe("rollback.external_agent");
    await run(external.restore);
    await run(personal.restore);
    const lifted = await reasons();
    expect(lifted.get(agentId)).toBeNull();
    expect(lifted.get(grok)).toBeNull();
    expect(lifted.get(other)).toBe("operator");
  });
});

describe("review fixes (ADR 0283 phase 4)", () => {
  const runSql = (list: string[]) =>
    f.db.transaction(async (tx) => {
      for (const statement of list) await tx.execute(sql.raw(statement));
    });

  test("a rollback to a server with external agents but not personal ones parks their credentials, and back restores them", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const admin = await member("carla", "admin");
    const { agentId, out } = await personalExternal(bruno.id);
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
    });
    const [before] = await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    await f.db
      .insert(schema.oauthAppClients)
      .values({ id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] });
    const grantRow = (userId: string) => ({
      orgId: f.org.id,
      userId,
      kind: "oauth" as const,
      clientId: "c1",
      displayKind: "https" as const,
      displayName: "ChatGPT",
      scopes: ["read", "write"],
      agentId,
    });
    const [owners] = await f.db.insert(schema.appGrants).values(grantRow(bruno.id)).returning();
    const personal = parkingBlocks();
    await runSql(personal.rollback);
    await runSql(personal.rollback);
    // The older server finds no row: nothing to rotate, re-point or authenticate with.
    expect(
      await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId)),
    ).toHaveLength(0);
    expect(await authenticateExternalAgent(f.db, `Bearer ${out.token}`)).toBeNull();
    // Meanwhile it lets an admin connect an app as the agent (it knows no owner rule).
    const [window] = await f.db.insert(schema.appGrants).values(grantRow(admin.id)).returning();
    await runSql(personal.restore);
    const [after] = await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    expect(after).toMatchObject({
      tokenHash: before?.tokenHash,
      webhookUrl: "https://bot.example.com/hook",
      webhookKeyCiphertext: before?.webhookKeyCiphertext,
    });
    expect((await authenticateExternalAgent(f.db, `Bearer ${out.token}`))?.agentId).toBe(agentId);
    const grants = new Map(
      (await f.db.select().from(schema.appGrants).where(eq(schema.appGrants.agentId, agentId))).map((g) => [g.id, g]),
    );
    expect(grants.get(owners?.id as string)?.revokedAt).toBeNull();
    expect(grants.get(window?.id as string)?.revokedAt).not.toBeNull();
    expect(await f.db.select().from(schema.personalAgentParkedCredentials)).toHaveLength(0);
    const [lifted] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(lifted?.operatorHoldAt).toBeNull();
  });

  test("the deploy script runs ADR 0283's blocks as written", () => {
    const script = readFileSync(new URL("../../../deploy/fork/agentes-deploy.sh", import.meta.url), "utf8");
    const body = (name: string) => {
      const m = new RegExp(`${name}\\(\\) \\{\\n  psql_tx <<'SQL'\\n([\\s\\S]*?)SQL\\n\\}`).exec(script);
      return (m?.[1] ?? "").replace(/\s+/g, " ").trim();
    };
    const adr = readFileSync(new URL("../../../docs/adr/0283-personal-agents.md", import.meta.url), "utf8");
    const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)]
      .map((m) => (m[1] ?? "").replace(/\s+/g, " ").trim())
      .filter((b) => b.includes("rollback.personal_agent"));
    const all = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").replace(/\s+/g, " ").trim());
    expect(blocks).toContain(body("hold_personal_agents"));
    expect(blocks).toContain(body("release_personal_agents"));
    expect(all).toContain(body("park_personal_external_agents"));
    expect(all).toContain(body("restore_personal_external_agents"));
    expect(script).toContain("hold_personal_agents || return 1");
    expect(script).toContain("release_personal_agents || return 1");
    // Phase 4's pair runs on its own capability, apart from the core's personal agents.
    expect(script).toContain('_personal_external_agents$\' "$1"; then\n    park_personal_external_agents || return 1');
    expect(script).toContain(
      '_personal_external_agents$\' "$1"; then\n    restore_personal_external_agents || return 1',
    );
  });

  test("a question from a conversation the external agent can't read never reaches it", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    await workspaceExternal();
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: finance?.id as string, userId: f.owner.id },
      { orgId: f.org.id, channelId: finance?.id as string, agentId: f.agent.id },
    ]);
    await post(f.owner.id, "@dev ask grok", finance?.id);
    await drainOutbox(f.db, f.handlers);
    expect(await consultations()).toHaveLength(0);
    // The asking agent read why, as its tool's result.
    expect(JSON.stringify(f.provider.calls)).toContain("can't read the conversation this comes from");
  });

  test("once the external agent can't read where a question came from, its wake and the question are gone", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { agentId, principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    const [question] = await f.db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(eq(schema.messages.id, row?.messageId as string));
    expect(
      (question?.meta as { consultation?: { origins?: { channelId?: string }[] } } | undefined)?.consultation
        ?.origins?.[0],
    ).toMatchObject({
      channelId: f.general.id,
    });
    expect((await readInbox(f.db, f.org.id, agentId, {})).items.some((w) => w.reason === "consultation")).toBe(true);
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, f.general.id), eq(schema.channelMembers.agentId, agentId)));
    expect((await readInbox(f.db, f.org.id, agentId, {})).items.some((w) => w.reason === "consultation")).toBe(false);
    expect(await codeOf(readExternalThread(f.db, principal, { messageId: row?.messageId as string }))).toBe(
      "external_agent.message",
    );
    const dm = await readExternalConversation(f.db, principal, { channelId: row?.channelId as string });
    expect(dm.messages.map((m) => m.id)).not.toContain(row?.messageId);
  });

  test("an explicit reply answers exactly the question it names; a plain post only the one open question", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [first] = await consultations();
    // A reply to a message of that DM that isn't a question answers nothing, even with one open.
    const { message: aside } = await postAsExternalAgent(traffic(), principal, {
      channelId: first?.channelId,
      text: "thinking",
    });
    await drainOutbox(f.db, f.handlers);
    // That plain post had one open question: it answered it.
    expect((await consultations())[0]?.status).toBe("answered");
    await post(f.owner.id, "@dev ask grok again");
    await drainOutbox(f.db, f.handlers);
    await post(f.owner.id, "@dev ask grok once more");
    await drainOutbox(f.db, f.handlers);
    const open = (await consultations()).filter((c) => c.status === "open");
    expect(open).toHaveLength(2);
    await postAsExternalAgent(traffic(), principal, { replyTo: aside.id, text: "not an answer" });
    await postAsExternalAgent(traffic(), principal, { channelId: first?.channelId, text: "which one?" });
    await drainOutbox(f.db, f.handlers);
    expect((await consultations()).filter((c) => c.status === "open")).toHaveLength(2);
    await postAsExternalAgent(traffic(), principal, { replyTo: open[1]?.messageId, text: "The second." });
    await drainOutbox(f.db, f.handlers);
    const now = new Map((await consultations()).map((c) => [c.id, c]));
    expect(now.get(open[1]?.id as string)).toMatchObject({ status: "answered", answer: "The second." });
    expect(now.get(open[0]?.id as string)?.status).toBe("open");
  });

  test("an answer is settled by a job queued with its post, and its deadline holds whatever its hand-off run does", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Up." });
    const queued = await f.db.select().from(schema.outbox).where(sql`${schema.outbox.kind} = 'external_agent.answer'`);
    expect(queued).toHaveLength(1);
    await drainOutbox(f.db, f.handlers);
    expect((await consultations())[0]).toMatchObject({ status: "answered", answer: "Up." });
    // A second question whose hand-off run is still queued: no extension past its 15 minutes.
    await post(f.owner.id, "@dev ask grok again");
    await drainOutbox(f.db, f.handlers);
    const second = (await consultations()).find((c) => c.status === "open");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "queued" })
      .where(eq(schema.agentRuns.id, second?.targetRunId as string));
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000))).toBe(1);
    expect((await consultations()).find((c) => c.id === second?.id)?.status).toBe("expired");
  });

  test("a generic app revocation never ends a connection made as an agent", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await f.db
      .insert(schema.oauthAppClients)
      .values({ id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] });
    const [grant] = await f.db
      .insert(schema.appGrants)
      .values({
        orgId: f.org.id,
        userId: bruno.id,
        kind: "oauth",
        clientId: "c1",
        displayKind: "https",
        displayName: "ChatGPT",
        scopes: ["read", "write"],
        agentId,
      })
      .returning();
    expect(await codeOf(revokeGrant(f.db, f.owner.id, f.org.id, grant?.id as string, "oauth"))).toBe("not_found");
    const [still] = await f.db
      .select()
      .from(schema.appGrants)
      .where(eq(schema.appGrants.id, grant?.id as string));
    expect(still?.revokedAt).toBeNull();
  });

  test("a blocked owner's agent: its token, its token's subscriptions and its webhook stop", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, out } = await personalExternal(bruno.id);
    expect(await authenticateExternalAgent(f.db, `Bearer ${out.token}`)).not.toBeNull();
    await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, bruno.id));
    clearCaches();
    expect(await authenticateExternalAgent(f.db, `Bearer ${out.token}`)).toBeNull();
    const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(await personalOwnerActive(f.db, agent as typeof schema.agents.$inferSelect)).toBe(false);
  });

  test("the cap holds for two made at once and for a restore", async () => {
    f = await setup();
    const bruno = await member("bruno");
    for (let i = 0; i < PERSONAL_LIMITS.external - 1; i++) await personalExternal(bruno.id, `Dot ${i}`, `dot-${i}`);
    const both = await Promise.allSettled([
      personalExternal(bruno.id, "Ten", "ten"),
      personalExternal(bruno.id, "Eleven", "eleven"),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const live = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.ownerUserId, bruno.id), eq(schema.agents.external, true)));
    expect(live).toHaveLength(PERSONAL_LIMITS.external);
    // No external row without its agent, nor an agent without its row.
    expect(await f.db.select().from(schema.externalAgents)).toHaveLength(PERSONAL_LIMITS.external);
    const first = live[0]?.id as string;
    await archiveAgent(f.db, bruno.id, f.org.id, first);
    await personalExternal(bruno.id, "Replacement", "replacement");
    expect(await codeOf(unarchiveAgent(f.db, bruno.id, f.org.id, first))).toBe("personal_agent.external_limit");
  });

  test("a personal one's wake in a confidential thread isn't one: no inbox row, nothing on a thread reply", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, principal } = await personalExternal(bruno.id);
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId });
    const { message: root } = await postAsExternalAgent(traffic(), principal, {
      channelId: f.general.id,
      text: "Morning summary",
    });
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
    );
    const reply = await post(bruno.id, "thanks", f.general.id, root.id);
    expect(
      await wakeExternalInThread(f.db, {
        id: reply.id,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: root.id,
        authorType: "person",
        authorUserId: bruno.id,
        mentionedAgentIds: [],
        mentionedUserIds: [],
      }),
    ).toBe(0);
    // Even a wake recorded for it there stays out of its inbox.
    await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: reply.id, channelId: f.general.id, threadRootId: root.id, reason: "thread" }],
        hop: 1,
        stretchId: null,
      }),
    );
    expect((await readInbox(f.db, f.org.id, agentId, {})).items).toHaveLength(0);
  });

  test("the consent page omits a personal agent an admin holds", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, agentId, true);
    await f.db
      .insert(schema.oauthAppClients)
      .values({ id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] });
    const [request] = await f.db
      .insert(schema.oauthAppRequests)
      .values({
        clientId: "c1",
        redirectUri: "https://chatgpt.com/cb",
        codeChallenge: "x".repeat(43),
        scopes: ["read", "write"],
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();
    const view = await consentView(
      { db: f.db, publicUrl: "https://chat.example.com" },
      bruno.id,
      request?.id as string,
    );
    expect(view.workspaces.find((w) => w.id === f.org.id)?.externalAgents ?? []).toHaveLength(0);
  });
});

describe("review fixes, round 2 (ADR 0283 phase 4)", () => {
  const runSql = (list: string[]) =>
    f.db.transaction(async (tx) => {
      for (const statement of list) await tx.execute(sql.raw(statement));
    });

  /** @dev asks @grok from #general: the consultation, its question message and the asking person's message. */
  async function asked() {
    const { agentId, principal } = await workspaceExternal();
    const ask = await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    return { agentId, principal, ask, row: row as typeof schema.agentConsultations.$inferSelect };
  }

  test("a copy marked as a consultation without its source is never read (fail closed)", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    const copy = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: row.channelId,
      author: { type: "agent", agentId: f.agent.id, runId: row.askerRunId, hop: 1 },
      body: "a coalesced copy with no source",
      meta: { agentNote: { mention: true }, consultation: { id: row.id } },
    });
    const dm = await readExternalConversation(f.db, principal, { channelId: row.channelId });
    expect(dm.messages.map((m) => m.id)).toContain(row.messageId);
    expect(dm.messages.map((m) => m.id)).not.toContain(copy?.id);
    expect(await codeOf(readExternalThread(f.db, principal, { messageId: copy?.id as string }))).toBe(
      "external_agent.message",
    );
  });

  test("the source is resolved when read: moved into a confidential thread since, the question is gone", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { agentId, principal, ask, row } = await asked();
    const root = await post(f.owner.id, "a thread");
    await f.db.update(schema.messages).set({ threadId: root.id }).where(eq(schema.messages.id, ask.id));
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
    );
    expect((await readInbox(f.db, f.org.id, agentId, {})).items.some((w) => w.reason === "consultation")).toBe(false);
    expect(await codeOf(readExternalThread(f.db, principal, { messageId: row.messageId }))).toBe(
      "external_agent.message",
    );
  });

  test("an answer posted in time is the answer: the sweep waits for it and never turns it into a late one", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "In time." });
    // Past the deadline, before the answer's job ran: the sweep, on the row held, sees it queued and leaves it.
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000))).toBe(0);
    await drainOutbox(f.db, f.handlers);
    expect((await consultations())[0]).toMatchObject({ status: "answered", answer: "In time.", closeReason: null });
    // The asker never heard it expire.
    const notices = await noticesIn(f.general.id);
    expect(notices.some((n) => n.text.includes("didn't answer within"))).toBe(false);
  });

  test("the late window is the post's own time, not when its job runs", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    // Expired 25 hours ago; the answer was posted 2 hours ago, inside its day; its job runs now, past that day.
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "expired", expiresAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(schema.agentConsultations.id, row.id));
    const { message } = await postAsExternalAgent(traffic(), principal, {
      replyTo: row.messageId,
      text: "Late, but in its day.",
    });
    await f.db
      .update(schema.messages)
      .set({ createdAt: new Date(Date.now() - 2 * 3600_000) })
      .where(eq(schema.messages.id, message.id));
    await drainOutbox(f.db, f.handlers);
    expect((await consultations())[0]).toMatchObject({ closeReason: "answered_late", answer: "Late, but in its day." });
  });

  test("a post after the deadline is late even before the sweep runs", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    await f.db
      .update(schema.agentConsultations)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.agentConsultations.id, row.id));
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "Too late." });
    await drainOutbox(f.db, f.handlers);
    expect((await consultations())[0]).toMatchObject({ status: "expired", closeReason: "answered_late" });
    const notices = await noticesIn(f.general.id);
    expect(notices.at(-1)?.refs).toMatchObject({ late: "1" });
  });

  test("a parked agent's grants can't be used, widened or minted from meanwhile; back, only the untouched ones return", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await f.db.insert(schema.oauthAppClients).values([
      { id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] },
      { id: "c2", kind: "dcr", redirectUris: ["https://claude.ai/cb"] },
    ]);
    const grantRow = (clientId: string) => ({
      orgId: f.org.id,
      userId: bruno.id,
      kind: "oauth" as const,
      clientId,
      displayKind: "https" as const,
      displayName: clientId,
      scopes: ["read"],
      agentId,
    });
    const [kept, widened] = await f.db
      .insert(schema.appGrants)
      .values([grantRow("c1"), grantRow("c2")])
      .returning();
    const personal = parkingBlocks();
    await runSql(personal.rollback);
    const parked = await f.db.select().from(schema.appGrants).where(eq(schema.appGrants.agentId, agentId));
    expect(parked.every((g) => g.revokedAt !== null && g.revokedBy === "rollback.personal_agent")).toBe(true);
    // Meanwhile the older server's consent connects c2 again with more access, and a token is minted on c1.
    await f.db
      .update(schema.appGrants)
      .set({ revokedAt: null, revokedBy: null, scopes: ["read", "write"], generation: 1 })
      .where(eq(schema.appGrants.id, widened?.id as string));
    const [minted] = await f.db
      .insert(schema.appTokens)
      .values({
        orgId: f.org.id,
        grantId: kept?.id as string,
        kind: "access",
        tokenHash: "agx:minted-meanwhile",
        familyId: Bun.randomUUIDv7(),
        scopes: ["read"],
      })
      .returning();
    await runSql(personal.restore);
    const back = new Map(
      (await f.db.select().from(schema.appGrants).where(eq(schema.appGrants.agentId, agentId))).map((g) => [g.id, g]),
    );
    expect(back.get(kept?.id as string)).toMatchObject({ revokedAt: null, revokedBy: null, scopes: ["read"] });
    expect(back.get(widened?.id as string)?.revokedAt).not.toBeNull();
    const [token] = await f.db
      .select()
      .from(schema.appTokens)
      .where(eq(schema.appTokens.id, minted?.id as string));
    expect(token?.revokedAt).not.toBeNull();
  });

  test("events/list describes consultation wakes", () => {
    const [wake] = eventDescriptors();
    const properties = wake?.payloadSchema.properties;
    expect([...(properties?.reason.enum ?? [])]).toEqual(expect.arrayContaining(["consultation", "note"]));
    expect(properties?.consultation).toBeDefined();
  });
});

describe("deliveries of a personal external agent's wakes (ADR 0283 §10)", () => {
  test("its wakes leave by webhook only to its owner's endpoint, only while its owner is a member, never from a confidential thread", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
    });
    const hits: { url: string; body: string }[] = [];
    const fetchFake = Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        hits.push({ url: String(input), body: String(init.body ?? "") });
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const hook = { db: f.db, keyWrappers: [f.keyWrapper], fetch: fetchFake, publicUrl: "https://chat.example.com" };
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const secret = await post(bruno.id, "my private plan", dm.id);
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: secret.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    await deliverExternalWebhook(hook, agentId, wakeId as string);
    expect(hits.map((h) => h.url)).toEqual(["https://bot.example.com/hook"]);
    // Its owner gone: nothing of theirs leaves any more.
    await f.db
      .delete(schema.organizationMembers)
      .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, bruno.id)));
    clearCaches();
    await deliverExternalWebhook(hook, agentId, wakeId as string);
    expect(hits).toHaveLength(1);
    // A confidential thread's wake is never even shown.
    await f.db.insert(schema.organizationMembers).values({ orgId: f.org.id, userId: bruno.id, role: "member" });
    clearCaches();
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: dm.id, rootId: secret.id }),
    );
    await deliverExternalWebhook(hook, agentId, wakeId as string);
    expect(hits).toHaveLength(1);
    expect(hits.every((h) => !h.body.includes("private plan") || h.url === "https://bot.example.com/hook")).toBe(true);
  });
});

describe("a mention's note to an external agent (ADR 0283 §13)", () => {
  test("a mention-made note reaches an external agent with no AI here; any other agent without one is still refused", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId: grok } = await workspaceExternal();
    const infra = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Infra", handle: "infra", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    // Neither answers Bruno, both take consultations: an agent's mention of them goes as a note.
    await f.db
      .update(schema.agents)
      .set({ audienceMode: "people", audienceUserIds: [], audienceRoleIds: [], consultable: true })
      .where(inArray(schema.agents.id, [grok, infra.id]));
    clearCaches();
    await post(bruno.id, "@dev hello");
    await drainOutbox(f.db, f.handlers);
    const [reply] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.authorAgentId, f.agent.id), isNotNull(schema.messages.agentRunId)));
    // No AI in the workspace any more.
    await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
    clearCaches();
    const entries = await settleReach(
      { db: f.db, pubsub: f.pubsub, gateway: f.gateway, machines: f.machineHub },
      reply as Message,
      { blocked: [grok, infra.id] },
    );
    const byAgent = new Map(entries.map((e) => [e.agentId, e]));
    expect(byAgent.get(grok)?.consultationId).toBeString();
    expect(byAgent.get(grok)?.noAi).toBeUndefined();
    expect(byAgent.get(infra.id)?.noAi).toBe(true);
    expect(byAgent.get(infra.id)?.consultationId).toBeUndefined();
  });
});

describe("review fixes, round 3 (ADR 0283 phase 4)", () => {
  /** A run of @dev answering two notes, one from #general and one from #finance, where @grok isn't. */
  async function mixed() {
    const { agentId: grok } = await workspaceExternal();
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: finance?.id as string, userId: f.owner.id },
      { orgId: f.org.id, channelId: finance?.id as string, agentId: f.agent.id },
    ]);
    const [ops] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "ops", visibility: "private", kind: "channel" })
      .returning();
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: ops?.id as string, userId: f.owner.id },
      { orgId: f.org.id, channelId: ops?.id as string, agentId: f.agent.id },
    ]);
    await post(f.owner.id, "@dev hello from general");
    await post(f.owner.id, "@dev hello from finance", finance?.id);
    // The run that answers both notes, in a third conversation of its own.
    await post(f.owner.id, "@dev the run that answers both", ops?.id);
    await drainOutbox(f.db, f.handlers);
    const devRuns = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.agentId, f.agent.id))
      .orderBy(asc(schema.agentRuns.createdAt));
    const fromGeneral = devRuns.find((r) => r.channelId === f.general.id) as typeof schema.agentRuns.$inferSelect;
    const fromFinance = devRuns.find((r) => r.channelId === finance?.id) as typeof schema.agentRuns.$inferSelect;
    const answering = devRuns.find((r) => r.channelId === ops?.id) as typeof schema.agentRuns.$inferSelect;
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, grok);
    for (const asker of [fromGeneral, fromFinance]) {
      const note = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: f.agent.id, runId: asker.id, hop: 1 },
        body: "a note",
      });
      await f.db.insert(schema.agentConsultations).values({
        orgId: f.org.id,
        askerRunId: asker.id,
        askerAgentId: f.agent.id,
        targetAgentId: f.agent.id,
        targetRunId: answering.id,
        channelId: dm.id,
        messageId: note.id,
        waitId: `async:${Bun.randomUUIDv7()}`,
        question: "a note",
        chain: [],
        kind: "note",
        expiresAt: new Date(Date.now() + 600_000),
      });
    }
    return { grok, answering, finance: finance as typeof schema.channels.$inferSelect, dm };
  }

  test("a run that mixes an allowed origin and a sealed one sends nothing to an external agent", async () => {
    f = await setup();
    const { grok, answering, finance } = await mixed();
    const found = await externalOrigins(f.db, answering, grok);
    // Both chains it answers, and its own conversation (round 4: every source of its words).
    expect(found.origins.map((o) => o.channelId).sort()).toEqual(
      [f.general.id, finance.id, answering.channelId].sort(),
    );
    expect(found.readable).toBe(false);
    // With access to all, it may.
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: finance.id, agentId: grok },
      { orgId: f.org.id, channelId: answering.channelId, agentId: grok },
    ]);
    expect((await externalOrigins(f.db, answering, grok)).readable).toBe(true);
  });

  test("a copy carrying two origins is read only while both are readable", async () => {
    f = await setup();
    const { grok, finance } = await mixed();
    const out = await createExternalAgent(deps(), f.owner.id, f.org.id, { name: "Two", handle: "two" });
    const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
    const two = out.externalAgent.agent.id;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: f.general.id, agentId: two },
      { orgId: f.org.id, channelId: finance.id, agentId: two },
    ]);
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, two);
    const [run] = await runsOf(f.agent.id);
    const copy = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: run?.id as string, hop: 1 },
      body: "mixed words",
      meta: {
        consultation: {
          id: Bun.randomUUIDv7(),
          origins: [
            { channelId: f.general.id, messageId: null },
            { channelId: finance.id, messageId: null },
          ],
        },
      },
    });
    const ids = async () =>
      (await readExternalConversation(f.db, principal, { channelId: dm.id })).messages.map((m) => m.id);
    expect(await ids()).toContain(copy.id);
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, finance.id), eq(schema.channelMembers.agentId, two)));
    expect(await ids()).not.toContain(copy.id);
    expect(grok).toBeString();
  });

  test("a webhook re-keyed while its wake was being prepared isn't sent the old way", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
    });
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const said = await post(bruno.id, "my plan", dm.id);
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: said.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    const hits: { url: string; body: string }[] = [];
    const fetchFake = Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        hits.push({ url: String(input), body: String(init.body ?? "") });
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    // The webhook moves while the old key is being opened.
    const moving = {
      id: f.keyWrapper.id,
      wrap: (k: Uint8Array, aad: string) => f.keyWrapper.wrap(k, aad),
      unwrap: async (w: string, aad: string) => {
        await f.db
          .update(schema.externalAgents)
          .set({ webhookUrl: "https://elsewhere.example.com/hook" })
          .where(eq(schema.externalAgents.agentId, agentId));
        return f.keyWrapper.unwrap(w, aad);
      },
    };
    // Tried again (the next try sends it the new way), never sent the old way.
    await expect(
      deliverExternalWebhook(
        { db: f.db, keyWrappers: [moving], fetch: fetchFake, publicUrl: "https://chat.example.com" },
        agentId,
        wakeId as string,
      ),
    ).rejects.toThrow("webhook changed");
    expect(hits).toHaveLength(0);
    // Sent as it is now, a personal agent's webhook carries ids only: no words, no names.
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
    });
    await deliverExternalWebhook(
      { db: f.db, keyWrappers: [f.keyWrapper], fetch: fetchFake, publicUrl: "https://chat.example.com" },
      agentId,
      wakeId as string,
    );
    expect(hits).toHaveLength(1);
    const body = JSON.parse(hits[0]?.body ?? "{}") as { wake: Record<string, unknown>; agent: Record<string, unknown> };
    expect(body.wake.message_id).toBe(said.id);
    expect(body.wake.untrusted_snippet).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("my plan");
    // Ids only: no one's name, nor the agent's.
    expect(body.wake.author).toEqual({ type: "person", id: bruno.id });
    expect(body.agent.name).toBeUndefined();
    expect(body.agent.handle).toBeUndefined();
  });
});

describe("review fixes, round 4 (ADR 0283 phase 4)", () => {
  test("a coalesced note's sources join the run that takes it, even sharing the first note's row", async () => {
    f = await setup();
    const { agentId: grok } = await workspaceExternal();
    const ivo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ivo", handle: "ivo", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    const financeId = finance?.id as string;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: financeId, userId: f.owner.id },
      { orgId: f.org.id, channelId: financeId, agentId: f.agent.id },
    ]);
    const runOn = async (channelId: string, body: string) => {
      const m = await post(f.owner.id, body, channelId);
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId,
          threadRootId: m.id,
          triggerMessageId: m.id,
          trigger: "mention",
          hop: 1,
          status: "done",
        })
        .returning();
      return run as typeof schema.agentRuns.$inferSelect;
    };
    // Since the upstream sync, notes coalesce only for the same principal, which counts where each began (ADR 0053
    // §9, addendum of 2026-12-10): two chains of #finance, each a source of its own.
    const fromGeneral = await runOn(financeId, "the finance report");
    const fromFinance = await runOn(financeId, "the finance sheet");
    const copy = (runId: string, body: string) =>
      sendNote(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId,
        hop: 1,
        targetAgentId: ivo.id,
        body,
        chain: [f.agent.id],
        fromMention: true,
      });
    const a = await copy(fromGeneral.id, "[@dev mentioned you] the report");
    const b = await copy(fromFinance.id, "[@dev mentioned you] the sheet");
    // The real coalescing path: the second copy joins the run at work and shares the first one's row.
    expect(b?.consultationId).toBe(a?.consultationId ?? "");
    const [ivoRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, ivo.id));
    if (!ivoRun) throw new Error("no run");
    expect(ivoRun.pendingMessageIds).toEqual([b?.message.id ?? ""]);
    expect((ivoRun.absorbedOrigins ?? []).map((o) => o.messageId).sort()).toEqual(
      [fromGeneral.triggerMessageId, fromFinance.triggerMessageId].sort(),
    );
    // What that run says carries #finance's words too: not for an external agent that can't read #finance.
    expect((await externalOrigins(f.db, ivoRun, grok)).readable).toBe(false);
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: financeId, agentId: grok });
    expect((await externalOrigins(f.db, ivoRun, grok)).readable).toBe(true);
  });

  test("a rollback's parking keeps a personal agent's event subscriptions: a delivery meanwhile waits, then goes", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, out } = await personalExternal(bruno.id);
    const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
    const hits: string[] = [];
    const fetchFake = Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { type?: string; challenge?: string };
        if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
        hits.push(String(input));
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const eventDeps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      fetch: fetchFake,
      rateLimiter: createMemoryRateLimiter(),
      resolveHost: PUBLIC_DNS,
    };
    const bySub = await subscribeEvent(eventDeps, principal, {
      name: "agent.wake",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://hooks.example.com/mcp-events/1",
        secret: `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`,
      },
    });
    // And one made through a connection as the agent.
    await f.db
      .insert(schema.oauthAppClients)
      .values({ id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] });
    const [grant] = await f.db
      .insert(schema.appGrants)
      .values({
        orgId: f.org.id,
        userId: bruno.id,
        kind: "oauth",
        clientId: "c1",
        displayKind: "https",
        displayName: "ChatGPT",
        scopes: ["read", "write"],
        agentId,
      })
      .returning();
    const [access] = await f.db
      .insert(schema.appTokens)
      .values({
        orgId: f.org.id,
        grantId: grant?.id as string,
        kind: "access",
        tokenHash: Bun.randomUUIDv7(),
        familyId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning({ id: schema.appTokens.id });
    const byGrant = await subscribeEvent(
      eventDeps,
      {
        ...principal,
        principal: `grant:${grant?.id}`,
        grantId: grant?.id as string,
        grantGeneration: grant?.generation as number,
        tokenId: access?.id as string,
      },
      {
        name: "agent.wake",
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://hooks.example.com/mcp-events/2",
          secret: `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`,
        },
      },
    );
    const byGrantId = byGrant.id;
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const said = await post(bruno.id, "ping", dm.id);
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: said.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    const subs = () =>
      f.db
        .select({ id: schema.mcpEventSubscriptions.id })
        .from(schema.mcpEventSubscriptions)
        .where(eq(schema.mcpEventSubscriptions.agentId, agentId));
    const { rollback, restore } = parkingBlocks();
    await f.db.transaction(async (tx) => {
      for (const statement of rollback) await tx.execute(sql.raw(statement));
    });
    const before = hits.length;
    // Parked: neither delivery goes, both are tried again later, and no subscription ends.
    for (const id of [bySub.id, byGrantId])
      await expect(deliverWakeEvent(eventDeps, id, wakeId as string)).rejects.toThrow("parked");
    expect(hits.length).toBe(before);
    expect((await subs()).map((s) => s.id).sort()).toEqual([bySub.id, byGrantId].sort());
    await f.db.transaction(async (tx) => {
      for (const statement of restore) await tx.execute(sql.raw(statement));
    });
    // Back: the same deliveries go.
    for (const id of [bySub.id, byGrantId]) await deliverWakeEvent(eventDeps, id, wakeId as string);
    expect(hits.length).toBe(before + 2);
  });

  test("a personal agent's MCP event carries ids only, as its webhook does", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, out } = await personalExternal(bruno.id);
    const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
    const bodies: string[] = [];
    const fetchFake = Object.assign(
      async (_input: string | URL | Request, init: RequestInit = {}) => {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { type?: string; challenge?: string };
        if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
        bodies.push(String(init.body ?? ""));
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const eventDeps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      fetch: fetchFake,
      rateLimiter: createMemoryRateLimiter(),
      resolveHost: PUBLIC_DNS,
    };
    const sub = await subscribeEvent(eventDeps, principal, {
      name: "agent.wake",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://hooks.example.com/mcp-events/1",
        secret: `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`,
      },
    });
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const said = await post(bruno.id, "my secret plan", dm.id);
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: said.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    await deliverWakeEvent(eventDeps, sub.id, wakeId as string);
    expect(bodies).toHaveLength(1);
    const event = JSON.parse(bodies[0] ?? "{}") as { data: Record<string, unknown> };
    expect(event.data.message_id).toBe(said.id);
    expect(event.data.author).toEqual({ type: "person", id: bruno.id });
    expect(event.data.untrusted_snippet).toBeUndefined();
    expect(bodies[0]).not.toContain("my secret plan");
    expect(JSON.stringify(event.data)).not.toContain('"name"');
  });

  test("a sealed consultation's wake names nobody: no asker, and its words name no one", async () => {
    f = await setup();
    const { agentId: grok } = await workspaceExternal();
    await post(f.owner.id, "@dev hello");
    await drainOutbox(f.db, f.handlers);
    const [run] = await runsOf(f.agent.id);
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, grok);
    const consultationId = Bun.randomUUIDv7();
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: run?.id as string, hop: 1 },
      body: "the sealed question",
      meta: {
        confidential: true,
        consultation: { id: consultationId, origins: [{ channelId: f.general.id, messageId: null }] },
      },
    });
    await f.db.insert(schema.agentConsultations).values({
      id: consultationId,
      orgId: f.org.id,
      askerRunId: run?.id as string,
      askerAgentId: f.agent.id,
      targetAgentId: grok,
      channelId: dm.id,
      messageId: asked.id,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "the sealed question",
      chain: [],
      expiresAt: new Date(Date.now() + CONSULTATION_TTL_MS),
    });
    await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId: grok,
        wakes: [{ messageId: asked.id, channelId: dm.id, threadRootId: null, reason: "consultation" }],
        hop: 1,
        stretchId: null,
      }),
    );
    const [item] = (await readInbox(f.db, f.org.id, grok, {})).items;
    expect(item?.consultation?.from).toEqual({ agent: "", name: "" });
    expect(item?.author).toEqual({ type: "agent", id: null, name: "" });
    expect(item?.untrusted_snippet).toBe("");
    expect(JSON.stringify(item)).not.toContain("@dev");
    expect(JSON.stringify(item)).not.toContain(f.agent.name);
  });

  test("a webhook removed while its wake was being prepared ends the delivery; moved, it is tried again", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId } = await personalExternal(bruno.id);
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
    });
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const said = await post(bruno.id, "hi", dm.id);
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: said.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    let hits = 0;
    const fetchFake = Object.assign(
      async () => {
        hits++;
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const changing = (change: Partial<typeof schema.externalAgents.$inferInsert>) => ({
      id: f.keyWrapper.id,
      wrap: (k: Uint8Array, aad: string) => f.keyWrapper.wrap(k, aad),
      unwrap: async (w: string, aad: string) => {
        await f.db.update(schema.externalAgents).set(change).where(eq(schema.externalAgents.agentId, agentId));
        return f.keyWrapper.unwrap(w, aad);
      },
    });
    const send = (wrapper: ReturnType<typeof changing>) =>
      deliverExternalWebhook(
        { db: f.db, keyWrappers: [wrapper], fetch: fetchFake, publicUrl: "https://chat.example.com" },
        agentId,
        wakeId as string,
      );
    await expect(send(changing({ webhookUrl: "https://elsewhere.example.com/hook" }))).rejects.toThrow(
      "webhook changed",
    );
    await f.db
      .update(schema.externalAgents)
      .set({ webhookUrl: "https://bot.example.com/hook" })
      .where(eq(schema.externalAgents.agentId, agentId));
    await send(changing({ webhookUrl: null }));
    expect(hits).toBe(0);
  });

  // Locks between connections: a real server only (`TEST_DATABASE_URL`).
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    "the expiry sweep takes the audience lock before the question's row: no deadlock with a relay holding it",
    async () => {
      f = await setup();
      const { agentId: grok } = await workspaceExternal();
      await post(f.owner.id, "@dev hello");
      await drainOutbox(f.db, f.handlers);
      const [run] = await runsOf(f.agent.id);
      const dm = await openAgentDm(f.db, f.org.id, f.agent.id, grok);
      const question = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: f.agent.id, runId: run?.id as string, hop: 1 },
        body: "a question",
      });
      const [row] = await f.db
        .insert(schema.agentConsultations)
        .values({
          orgId: f.org.id,
          askerRunId: run?.id as string,
          askerAgentId: f.agent.id,
          targetAgentId: grok,
          channelId: dm.id,
          messageId: question.id,
          waitId: `async:${Bun.randomUUIDv7()}`,
          question: "a question",
          chain: [],
          expiresAt: new Date(Date.now() - 1000),
        })
        .returning();
      const id = row?.id as string;
      // A writer that keeps the order (the audience, then rows), as phase 2's relays do, holds the audience first.
      let release = () => {};
      const go = new Promise<void>((r) => {
        release = r;
      });
      let taken = () => {};
      const audienceTaken = new Promise<void>((r) => {
        taken = r;
      });
      const relay = f.db.transaction(async (tx) => {
        await lockAudience(tx, f.org.id);
        taken();
        await go;
        await tx
          .select({ id: schema.agentConsultations.id })
          .from(schema.agentConsultations)
          .where(eq(schema.agentConsultations.id, id))
          .for("update");
      });
      await audienceTaken;
      const sweep = expireConsultations({ db: f.db, pubsub: f.pubsub });
      // The sweep is waiting by now: on the audience, never holding the row the relay wants next.
      await Bun.sleep(500);
      release();
      const [relayed, swept] = await Promise.allSettled([relay, sweep]);
      expect(relayed.status).toBe("fulfilled");
      expect(swept.status).toBe("fulfilled");
      const [after] = await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.id, id));
      expect(after?.status).toBe("expired");
    },
  );
});

describe("review fixes, round 5 (ADR 0283 phase 4)", () => {
  const hookFetch = (bodies: { url: string; body: string; headers: Headers }[]) =>
    Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { type?: string; challenge?: string };
        if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
        bodies.push({ url: String(input), body: String(init.body ?? ""), headers: new Headers(init.headers) });
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
  const secret = () => `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

  test("a parked delivery waits through the worker without spending its tries, and goes once restored", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, out } = await personalExternal(bruno.id);
    const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
    const bodies: { url: string; body: string; headers: Headers }[] = [];
    const eventDeps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      fetch: hookFetch(bodies),
      rateLimiter: createMemoryRateLimiter(),
      resolveHost: PUBLIC_DNS,
    };
    const sub = await subscribeEvent(eventDeps, principal, {
      name: "agent.wake",
      arguments: {},
      delivery: { mode: "webhook", url: "https://hooks.example.com/mcp-events/1", secret: secret() },
    });
    // The worker, wired as the server wires it.
    const handlers = {
      ...f.handlers,
      [MCP_EVENT_DELIVERY_JOB]: async (job: OutboxJob) => {
        await deliverWakeEvent(eventDeps, String(job.payload.subscriptionId), String(job.payload.wakeId));
      },
    };
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId });
    const said = await post(bruno.id, "ping", dm.id);
    await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: said.id, channelId: dm.id, threadRootId: null, reason: "dm" }],
        hop: 1,
        stretchId: null,
      }),
    );
    // Its delivery is queued; then a rollback parks the agent before the worker gets to it.
    const { rollback, restore } = parkingBlocks();
    await f.db.transaction(async (tx) => {
      for (const statement of rollback) await tx.execute(sql.raw(statement));
    });
    const job = async () => {
      const [row] = await f.db
        .select()
        .from(schema.outbox)
        .where(
          and(
            eq(schema.outbox.kind, MCP_EVENT_DELIVERY_JOB),
            sql`${schema.outbox.payload} ->> 'subscriptionId' = ${sub.id}`,
          ),
        );
      return row as typeof schema.outbox.$inferSelect;
    };
    // More turns than its tries: each one handed back, none spent.
    for (let i = 0; i < WAKE_DELIVERY_ATTEMPTS + 2; i++) {
      await f.db
        .update(schema.outbox)
        .set({ nextAttemptAt: new Date() })
        .where(eq(schema.outbox.id, (await job()).id));
      await drainOutbox(f.db, handlers);
      const now = await job();
      expect(now).toMatchObject({ status: "pending", attempts: 0 });
      expect(now.lastError).toContain("parked");
      expect(now.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + WAKE_PARKED_RETRY_MS - 60_000);
    }
    expect(bodies).toHaveLength(0);
    await f.db.transaction(async (tx) => {
      for (const statement of restore) await tx.execute(sql.raw(statement));
    });
    await f.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date() })
      .where(eq(schema.outbox.id, (await job()).id));
    await drainOutbox(f.db, handlers);
    expect((await job()).status).toBe("done");
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]?.body ?? "{}").data.message_id).toBe(said.id);
  });

  test("a personal agent's test wake carries ids only on both transports, a template's {{agent}} too", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId, out } = await personalExternal(bruno.id);
    const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
    const bodies: { url: string; body: string; headers: Headers }[] = [];
    const fetchFake = hookFetch(bodies);
    await updateExternalWebhook(deps(), bruno.id, f.org.id, agentId, {
      webhookUrl: "https://bot.example.com/hook",
      webhookKey: "k-owner",
      webhookBody: '{"who": "{{agent}}", "text": "{{snippet}}", "id": "{{wake_id}}"}',
    });
    await subscribeEvent(
      {
        db: f.db,
        keyWrappers: [f.keyWrapper],
        fetch: fetchFake,
        rateLimiter: createMemoryRateLimiter(),
        resolveHost: PUBLIC_DNS,
      },
      principal,
      {
        name: "agent.wake",
        arguments: {},
        delivery: { mode: "webhook", url: "https://hooks.example.com/mcp-events/1", secret: secret() },
      },
    );
    const testDeps = { ...deps(), fetch: fetchFake, rateLimiter: createMemoryRateLimiter() };
    const { results } = await sendTestWake(testDeps, bruno.id, f.org.id, agentId);
    expect(results.map((r) => [r.via, r.status])).toEqual([
      ["webhook", 200],
      ["event", 200],
    ]);
    const hook = bodies.find((b) => b.url === "https://bot.example.com/hook");
    expect(JSON.parse(hook?.body ?? "{}")).toMatchObject({ who: "", text: "" });
    const event = JSON.parse(bodies.find((b) => b.url.includes("mcp-events"))?.body ?? "{}") as {
      data: Record<string, unknown>;
    };
    expect(event.data.test).toBe(true);
    expect(event.data.untrusted_snippet).toBeUndefined();
    expect(event.data.conversation_name).toBeUndefined();
    expect(event.data.author).toEqual({ type: "person", id: null });
    // The default body: the agent by id only, the wake by ids, still a test.
    await f.db
      .update(schema.externalAgents)
      .set({ webhookBody: null })
      .where(eq(schema.externalAgents.agentId, agentId));
    bodies.length = 0;
    await sendTestWake(testDeps, bruno.id, f.org.id, agentId);
    const plain = JSON.parse(bodies.find((b) => b.url === "https://bot.example.com/hook")?.body ?? "{}") as {
      agent: Record<string, unknown>;
      wake: Record<string, unknown>;
    };
    expect(plain.agent).toEqual({ id: agentId });
    expect(plain.wake.test).toBe(true);
    expect(plain.wake.untrusted_snippet).toBeUndefined();
    for (const b of bodies) {
      expect(b.body).not.toContain('"dot"');
      expect(b.body).not.toContain("Dot");
    }
  });

  test("the wake's schema has two variants: a workspace agent's with its words, a personal one's ids only", () => {
    const s = wakeJsonSchema("https://chat.example.com");
    const [workspace, personal] = s.oneOf;
    expect(workspace?.required).toContain("untrusted_snippet");
    expect(workspace?.properties.author.required).toEqual(["type", "id", "name"]);
    expect(personal?.required).not.toContain("untrusted_snippet");
    expect(personal?.not).toEqual({
      anyOf: [{ required: ["untrusted_snippet"] }, { required: ["conversation_name"] }],
    });
    expect(personal?.properties.author).toEqual({ required: ["type", "id"], not: { required: ["name"] } });
  });

  test("a question an agents' DM run asked an external agent goes back to that run when it expires", async () => {
    f = await setup();
    const { agentId: grok } = await workspaceExternal();
    const ivo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ivo", handle: "ivo", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await post(f.owner.id, "@dev hello");
    await drainOutbox(f.db, f.handlers);
    const [devRun] = await runsOf(f.agent.id);
    await sendNote(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: devRun?.id as string,
      hop: 1,
      targetAgentId: ivo.id,
      body: "check staging",
      chain: [f.agent.id],
    });
    const [ivoRun] = await runsOf(ivo.id);
    if (!ivoRun) throw new Error("no run");
    // Ivo's run, answering Dev in their DM, asked Grok in turn; Grok never answered.
    const dm = await openAgentDm(f.db, f.org.id, ivo.id, grok);
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: ivo.id, runId: ivoRun.id, hop: 2 },
      body: "is staging up?",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: f.general.id, messageId: null }] } },
    });
    const [row] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        askerRunId: ivoRun.id,
        askerAgentId: ivo.id,
        targetAgentId: grok,
        channelId: dm.id,
        messageId: asked.id,
        waitId: `async:${Bun.randomUUIDv7()}`,
        question: "is staging up?",
        chain: [f.agent.id, ivo.id],
        expiresAt: new Date(Date.now() - 1000),
      })
      .returning();
    const published: string[] = [];
    const pubsub: typeof f.pubsub = {
      subscribe: (topic, handler) => f.pubsub.subscribe(topic, handler),
      publish: async (topic, event) => {
        published.push(`${topic} ${JSON.stringify(event)}`);
        return f.pubsub.publish(topic, event);
      },
    };
    expect(await expireConsultations({ db: f.db, pubsub })).toBe(1);
    const [closed] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.id, row?.id as string));
    expect(closed?.status).toBe("expired");
    // What came back reached Ivo's run, published once its close committed.
    expect(published.some((p) => p.includes(ivoRun.channelId))).toBe(true);
    expect(published.some((p) => p.includes("agent.consulted"))).toBe(true);
  });
});

describe("absorbed sources ride on phase 2's provenance (ADR 0283 §13, round 5)", () => {
  /** #finance (the owner and @dev), where @grok isn't; @grok reads #general. */
  async function financeWorld() {
    const { agentId: grok, principal } = await workspaceExternal();
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    const financeId = finance?.id as string;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: financeId, userId: f.owner.id },
      { orgId: f.org.id, channelId: financeId, agentId: f.agent.id },
    ]);
    const fromFinance: ConsultationOrigin = { channelId: financeId, messageId: null };
    return { grok, principal, financeId, fromFinance };
  }
  const runRow = async (id: string) =>
    (
      await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id))
    )[0] as typeof schema.agentRuns.$inferSelect;
  /** The run kept #finance among its sources, and so can't consult @grok. */
  async function carriesFinance(runId: string, financeId: string, grok: string) {
    const run = await runRow(runId);
    expect((run.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(financeId);
    expect((await externalOrigins(f.db, run, grok)).readable).toBe(false);
  }

  test("a continued run carries the stopped run's sources", async () => {
    f = await setup({ reply: () => ({ chunks: ["Continued."] }) });
    const { grok, financeId, fromFinance } = await financeWorld();
    const root = await post(f.owner.id, "@dev start");
    const [run] = await runsOf(f.agent.id);
    if (!run) throw new Error("no run");
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "Part one",
      meta: { stepLimit: true },
    });
    await f.db
      .update(schema.agentRuns)
      .set({
        status: "done",
        replyMessageId: reply.id,
        replyInThread: true,
        transcript: { messages: [{ role: "user", content: "Start" }], system: [{ type: "text", text: "Test" }] },
      })
      .where(eq(schema.agentRuns.id, run.id));
    await absorb(f.db, f.org.id, run.id, { origins: [fromFinance] });
    const next = await continueRun({ db: f.db }, f.owner.id, f.org.id, run.id);
    await carriesFinance(next.runId, financeId, grok);
  });

  test("a run restarted by Stop and send carries the stopped run's sources", async () => {
    f = await setup();
    const { grok, financeId, fromFinance } = await financeWorld();
    await post(f.owner.id, "@dev analyse the logs");
    const [run] = await runsOf(f.agent.id);
    if (!run) throw new Error("no run");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "running", brain: "claude_code" })
      .where(eq(schema.agentRuns.id, run.id));
    await absorb(f.db, f.org.id, run.id, { origins: [fromFinance] });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "only the first three",
      steer: "now",
    });
    const stopped = await runRow(run.id);
    expect(stopped.status).toBe("canceled");
    const next = await restartAfterStopAndSend(
      { db: f.db, pubsub: f.pubsub },
      stopped.id,
      { id: null, threadId: replyThreadOf(stopped) },
      { system: "", messages: [], postedUpTo: 0, postedCount: 0 } as unknown as Transcript,
    );
    await carriesFinance(next as string, financeId, grok);
  });

  test("an external agent's late answer reaches the asker's next run with the asker's sources", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { grok, principal, financeId, fromFinance } = await financeWorld();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    const asker = row?.askerRunId as string;
    expect(await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000))).toBe(1);
    await absorb(f.db, f.org.id, asker, { origins: [fromFinance] });
    await postAsExternalAgent(traffic(), principal, { replyTo: row?.messageId, text: "Sorry, staging is up." });
    await drainOutbox(f.db, f.handlers, { maxBatches: 1 });
    const [late] = (await noticesIn(f.general.id)).filter((n) => n.text.includes("A late answer"));
    expect(late).toBeDefined();
    const [notice] = await f.db
      .select()
      .from(schema.messages)
      .where(
        sql`${schema.messages.meta} -> 'notice' ->> 'kind' = 'consult_reply' and ${schema.messages.meta} -> 'notice' -> 'refs' ->> 'late' = '1'`,
      );
    expect(((notice?.meta.noticeOrigins ?? []) as ConsultationOrigin[]).map((o) => o.channelId)).toContain(financeId);
    // The run that reads it (the one the first notice started, which it joined and which has read it by now) keeps
    // the asker's sources: before the late answer none of the asker's other runs had them.
    const next = (await runsOf(f.agent.id)).find((r) => r.id !== asker);
    if (!next) throw new Error("the late answer reached no run");
    await carriesFinance(next.id, financeId, grok);
    expect(grok).toBeString();
  });

  test("an answer delivered as a notice carries the answering run's sources to the asker", async () => {
    f = await setup();
    const { grok, financeId, fromFinance } = await financeWorld();
    const ivo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ivo", handle: "ivo", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await post(f.owner.id, "@dev hello");
    await drainOutbox(f.db, f.handlers);
    const [devRun] = await runsOf(f.agent.id);
    if (!devRun) throw new Error("no run");
    // Ivo's run answered from #finance's words; Dev asked from #general.
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, ivo.id);
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: devRun.id, hop: 1 },
      body: "what does the sheet say?",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: f.general.id, messageId: null }] } },
    });
    const [ivoRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: ivo.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "dm",
        hop: 2,
        status: "done",
      })
      .returning();
    await absorb(f.db, f.org.id, ivoRun?.id as string, { origins: [fromFinance] });
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      askerRunId: devRun.id,
      askerAgentId: f.agent.id,
      targetAgentId: ivo.id,
      targetRunId: ivoRun?.id as string,
      channelId: dm.id,
      messageId: asked.id,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "what does the sheet say?",
      answer: "42",
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() - 1000),
    });
    await expireConsultations({ db: f.db, pubsub: f.pubsub });
    await carriesFinance(devRun.id, financeId, grok);
    const notices = await f.db
      .select()
      .from(schema.messages)
      .where(sql`${schema.messages.meta} -> 'notice' ->> 'kind' = 'consult_reply'`);
    expect(
      notices.some((n) =>
        ((n.meta.noticeOrigins ?? []) as ConsultationOrigin[]).some((o) => o.channelId === financeId),
      ),
    ).toBe(true);
  });

  test("an inbox handed on in one batch: the run that takes it keeps every message's sources", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    const copy = (body: string, origins: ConsultationOrigin[]) =>
      insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
        body,
        meta: { consultation: { id: Bun.randomUUIDv7(), origins } },
      });
    const first = await copy("first", [{ channelId: f.general.id, messageId: null }]);
    const second = await copy("second", [{ channelId: financeId, messageId: null }]);
    await post(f.owner.id, "@dev look at this");
    const [from] = await runsOf(f.agent.id);
    if (!from) throw new Error("no run");
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", pendingMessageIds: [first.id, second.id] })
      .where(eq(schema.agentRuns.id, from.id));
    const out = await handOnMessages(f.db, f.pubsub, await runRow(from.id), [first.id, second.id]);
    if (!out) throw new Error("nothing handed on");
    await carriesFinance(out.runId, financeId, grok);
  });

  test("a task handed on by an agent's run: the run that does it keeps the handing run's sources", async () => {
    f = await setup();
    const { grok, financeId, fromFinance } = await financeWorld();
    const ivo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ivo", handle: "ivo", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await post(f.owner.id, "@dev hand this on");
    const [devRun] = await runsOf(f.agent.id);
    if (!devRun) throw new Error("no run");
    await absorb(f.db, f.org.id, devRun.id, { origins: [fromFinance] });
    const deps = { db: f.db, pubsub: f.pubsub };
    const issue = await createIssue(deps, { type: "person", userId: f.owner.id }, f.org.id, { title: "Fix login" });
    await askAgentToImplement(deps, f.owner.id, f.org.id, issue.id, ivo.id, {
      agentId: f.agent.id,
      runId: devRun.id,
      hop: 1,
    });
    const [ivoRun] = await runsOf(ivo.id);
    if (!ivoRun) throw new Error("no task run");
    await carriesFinance(ivoRun.id, financeId, grok);
  });

  test("a mission's message that starts a run: the run keeps its sources (the run-taint trigger)", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "the mission's report",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: financeId, messageId: null }] } },
    });
    const { run } = await f.db.transaction((tx) => enqueueRunJob(tx, { ...notice, stretchId: null }, f.agent.id));
    if (!run) throw new Error("no run");
    await carriesFinance(run.id, financeId, grok);
  });
});

describe("review fixes, round 6 (ADR 0283 phase 4)", () => {
  const runRow = async (id: string) =>
    (
      await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id))
    )[0] as typeof schema.agentRuns.$inferSelect;
  const channelIdsOf = (run: typeof schema.agentRuns.$inferSelect) =>
    (run.absorbedOrigins ?? []).map((o) => o.channelId).sort();

  // Locks between connections: a real server only (`TEST_DATABASE_URL`).
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    "two absorptions at once each keep the other's: the audience narrowed by both, the sources of both",
    async () => {
      f = await setup();
      await post(f.owner.id, "@dev hello");
      const [run] = await runsOf(f.agent.id);
      if (!run) throw new Error("no run");
      const [privateId, sharedId] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()].sort();
      let release = () => {};
      const go = new Promise<void>((r) => {
        release = r;
      });
      let taken = () => {};
      const held = new Promise<void>((r) => {
        taken = r;
      });
      // One absorbs and holds the row; the other, on another connection, waits for it.
      const first = f.db.transaction(async (tx) => {
        await absorb(tx, f.org.id, run.id, {
          audience: ["a", "b"],
          origins: [{ channelId: privateId, messageId: null }],
        });
        taken();
        await go;
      });
      await held;
      const second = absorb(f.db, f.org.id, run.id, {
        audience: ["b", "c"],
        origins: [{ channelId: sharedId, messageId: null }],
      });
      await Bun.sleep(300);
      release();
      await Promise.all([first, second]);
      const after = await runRow(run.id);
      expect(after.personalAudience).toEqual(["b"]);
      expect(channelIdsOf(after)).toEqual([privateId, sharedId].sort());
    },
  );

  /** #finance (the owner and @dev), where @grok isn't; @grok reads #general. */
  async function financeWorld() {
    const { agentId: grok, principal } = await workspaceExternal();
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    const financeId = finance?.id as string;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: financeId, userId: f.owner.id },
      { orgId: f.org.id, channelId: financeId, agentId: f.agent.id },
    ]);
    return { grok, principal, financeId };
  }
  const agentNamed = (name: string) =>
    createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name, handle: name.toLowerCase(), credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );

  /**
   * Dev (in #general) handed work to Ivo (note C0, open, answered by Ivo's run in their DM); Ivo's run handed part to
   * Kim (C1, closed with an answer by Kim's run, which worked from `kimFrom`). Returns the rows to close C1 with.
   */
  async function chain(
    kimFrom: { origins?: ConsultationOrigin[]; audience?: string[] },
    options: { kimPersonal?: boolean } = {},
  ) {
    await post(f.owner.id, "@dev hand this on");
    const [devRun] = await runsOf(f.agent.id);
    if (!devRun) throw new Error("no run");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, devRun.id));
    const ivo = await agentNamed("Ivo");
    const kim = await agentNamed("Kim");
    // An agent's scope is fixed once it has run (phase 2's thirteenth round): personal from the start.
    if (options.kimPersonal) await makePersonal(f.db, kim.id, f.owner.id);
    const devIvo = await openAgentDm(f.db, f.org.id, f.agent.id, ivo.id);
    const note = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: devIvo.id,
      author: { type: "agent", agentId: f.agent.id, runId: devRun.id, hop: 1 },
      body: "check staging",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: f.general.id, messageId: null }] } },
    });
    const [ivoRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: ivo.id,
        channelId: devIvo.id,
        threadRootId: note.id,
        triggerMessageId: note.id,
        trigger: "dm",
        hop: 2,
        status: "done",
      })
      .returning();
    if (!ivoRun) throw new Error("no run");
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      kind: "note",
      askerRunId: devRun.id,
      askerAgentId: f.agent.id,
      targetAgentId: ivo.id,
      targetRunId: ivoRun.id,
      channelId: devIvo.id,
      messageId: note.id,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "check staging",
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const ivoKim = await openAgentDm(f.db, f.org.id, ivo.id, kim.id);
    const handed = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ivoKim.id,
      author: { type: "agent", agentId: ivo.id, runId: ivoRun.id, hop: 2 },
      body: "check the queue",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: f.general.id, messageId: null }] } },
    });
    const [kimRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: kim.id,
        channelId: ivoKim.id,
        threadRootId: handed.id,
        triggerMessageId: handed.id,
        trigger: "dm",
        hop: 3,
        status: "done",
      })
      .returning();
    if (!kimRun) throw new Error("no run");
    await absorb(f.db, f.org.id, kimRun.id, kimFrom);
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      kind: "note",
      askerRunId: ivoRun.id,
      askerAgentId: ivo.id,
      targetAgentId: kim.id,
      targetRunId: kimRun.id,
      channelId: ivoKim.id,
      messageId: handed.id,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "check the queue",
      answer: "3 jobs stuck in the queue",
      chain: [f.agent.id, ivo.id],
      expiresAt: new Date(Date.now() - 1000),
    });
    return { ivo, ivoRun, kim, kimRun };
  }

  test("a run that goes on with what came back keeps the earlier run's sources and every result's", async () => {
    f = await setup({ judge: (kind) => (kind === "handed_back_next" ? 0.9 : undefined) });
    const { grok, financeId } = await financeWorld();
    const { ivo, ivoRun } = await chain({ origins: [{ channelId: financeId, messageId: null }] });
    await expireConsultations({ db: f.db, pubsub: f.pubsub, judge: f.context.judge });
    const next = (await runsOf(ivo.id)).find((r) => r.id !== ivoRun.id);
    if (!next) throw new Error("it didn't go on");
    // Where the earlier run worked from (#general) and what Kim's result came from (#finance).
    expect(channelIdsOf(next)).toEqual([f.general.id, financeId].sort());
    // Grok reads #general, where Ivo's work began, but not #finance: Ivo's next run can't consult it.
    expect((await externalOrigins(f.db, next, grok)).readable).toBe(false);
  });

  test("an answer held to an audience is withheld from the answer a run owes upstream (phase 2's twelfth round)", async () => {
    f = await setup();
    const everyone = await audienceOfAnchors(f.db, f.org.id, [f.general.id]);
    // Kim's run kept an audience (it read words held to #general's readers and someone more).
    // Only a personal agent's run is held now: Kim is the owner's personal agent here.
    const { ivoRun, kimRun } = await chain({ audience: [...everyone, "someone-else"] }, { kimPersonal: true });
    expect((await runRow(kimRun.id)).personalAudience).not.toBeNull();
    await expireConsultations({ db: f.db, pubsub: f.pubsub });
    // Ivo's workspace run is never held; what it owes Dev carries Kim's answer withheld, not its words.
    expect((await runRow(ivoRun.id)).personalAudience).toBeNull();
    const [owed] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetRunId, ivoRun.id));
    expect(owed?.answer ?? "").not.toContain("3 jobs stuck in the queue");
  });

  test("an on-time answer is the answer even when the worker takes a late one first", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    if (!row) throw new Error("no question");
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "On time: staging is up." });
    // Its deadline passes between the two posts.
    await f.db
      .update(schema.agentConsultations)
      .set({ expiresAt: new Date() })
      .where(eq(schema.agentConsultations.id, row.id));
    await Bun.sleep(5);
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "Late: staging is down." });
    const jobs = async () =>
      f.db
        .select()
        .from(schema.outbox)
        .where(eq(schema.outbox.kind, "external_agent.answer"))
        .orderBy(asc(schema.outbox.createdAt));
    const [onTime, late] = await jobs();
    if (!onTime || !late) throw new Error("two answers expected");
    const due = (id: string, when: Date) =>
      f.db.update(schema.outbox).set({ nextAttemptAt: when }).where(eq(schema.outbox.id, id));
    // The late one first: it waits for the on-time one, its tries kept.
    await due(onTime.id, new Date(Date.now() + 3600_000));
    await drainOutbox(f.db, f.handlers);
    const [, waiting] = await jobs();
    expect(waiting).toMatchObject({ status: "pending", attempts: 0 });
    expect((await consultations())[0]?.status).toBe("open");
    // The on-time one answers; the late one then finds it answered.
    await due(onTime.id, new Date());
    await due(late.id, new Date(Date.now() + 3600_000));
    await drainOutbox(f.db, f.handlers);
    await due(late.id, new Date());
    await drainOutbox(f.db, f.handlers);
    const [settled] = await consultations();
    expect(settled).toMatchObject({ status: "answered", answer: "On time: staging is up." });
    expect(settled?.closeReason).not.toBe("answered_late");
    expect((await jobs()).map((j) => j.status)).toEqual(["done", "done"]);
  });
});

describe("review fixes, round 7 (ADR 0283 phase 4)", () => {
  const answerJobs = () =>
    f.db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "external_agent.answer"))
      .orderBy(asc(schema.outbox.createdAt));
  const due = (id: string, when: Date) =>
    f.db.update(schema.outbox).set({ nextAttemptAt: when }).where(eq(schema.outbox.id, id));
  async function asked() {
    const { principal } = await workspaceExternal();
    await post(f.owner.id, "@dev ask grok");
    await drainOutbox(f.db, f.handlers);
    const [row] = await consultations();
    if (!row) throw new Error("no question");
    return { principal, row };
  }

  test("a post in the deadline's own millisecond is on time for the worker and the late answer's check alike", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    const onTime = await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "On time." });
    // The deadline is that post's millisecond; the post itself is 456 µs into it.
    await f.db.execute(sql`update agent_consultations set expires_at = (select date_trunc('milliseconds', created_at)
      from messages where id = ${onTime.message.id}::uuid) where id = ${row.id}::uuid`);
    await f.db.execute(sql`update messages set created_at = (select expires_at from agent_consultations
      where id = ${row.id}::uuid) + interval '456 microseconds' where id = ${onTime.message.id}::uuid`);
    await Bun.sleep(5);
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "Late." });
    const [first, second] = await answerJobs();
    if (!first || !second) throw new Error("two answers expected");
    // The late one first: the on-time one, in the deadline's millisecond, is still the answer it waits for.
    await due(first.id, new Date(Date.now() + 3600_000));
    await drainOutbox(f.db, f.handlers);
    expect((await answerJobs())[1]).toMatchObject({ status: "pending", attempts: 0 });
    await due(first.id, new Date());
    await due(second.id, new Date(Date.now() + 3600_000));
    await drainOutbox(f.db, f.handlers);
    await due(second.id, new Date());
    await drainOutbox(f.db, f.handlers);
    expect((await consultations())[0]).toMatchObject({ status: "answered", answer: "On time." });
  });

  test("two on-time answers reaching a question already expired both settle, neither waiting for the other", async () => {
    f = await setup({ askAgent: true, reply: devAsks });
    const { principal, row } = await asked();
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "First." });
    await postAsExternalAgent(traffic(), principal, { replyTo: row.messageId, text: "Second." });
    // Expired meanwhile, its deadline after both posts.
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "expired", expiresAt: new Date() })
      .where(eq(schema.agentConsultations.id, row.id));
    await drainOutbox(f.db, f.handlers);
    expect((await answerJobs()).map((j) => j.status)).toEqual(["done", "done"]);
    const [settled] = await consultations();
    expect(settled?.closeReason).toBe("answered_late");
    expect(["First.", "Second."]).toContain(settled?.answer ?? "");
  });
});

describe("sources on phase 2's held-text store (ADR 0283 §13, phase 2 round 6)", () => {
  async function financeWorld() {
    const { agentId: grok } = await workspaceExternal();
    const [finance] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "finance", visibility: "private", kind: "channel" })
      .returning();
    const financeId = finance?.id as string;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: financeId, userId: f.owner.id },
      { orgId: f.org.id, channelId: financeId, agentId: f.agent.id },
    ]);
    return { grok, financeId };
  }
  const runRow = async (id: string) =>
    (
      await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id))
    )[0] as typeof schema.agentRuns.$inferSelect;
  async function runIn(channelId: string, body: string) {
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId,
      author: { type: "person", userId: f.owner.id },
      body,
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    return run as typeof schema.agentRuns.$inferSelect;
  }

  test("a file a run wrote into carries that run's sources to whoever reads it (`admitFile`)", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    const file = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Plan",
      channelId: f.general.id,
      content: { kind: "document", markdown: "# plan" },
    });
    // A run that read #finance changed it.
    const writer = await runIn(f.general.id, "@dev edit the plan");
    await absorb(f.db, f.org.id, writer.id, { origins: [{ channelId: financeId, messageId: null }] });
    await f.db.insert(schema.liveDocUpdates).values({
      artifactId: file.id,
      orgId: f.org.id,
      seq: 1,
      update: "AA==",
      bytes: 1,
      actorType: "agent",
      actorId: f.agent.id,
      runId: writer.id,
    });
    const reader = await runIn(f.general.id, "@dev what does the plan say?");
    expect(await admitFile(f.db, f.org.id, reader.id, file.id)).toBe(true);
    const after = await runRow(reader.id);
    expect((after.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(financeId);
    expect((await externalOrigins(f.db, after, grok)).readable).toBe(false);
  });

  test("a message read from a conversation's history hands its sources to the run that reads it (`admitHeld`)", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    // An answer delivered as a notice in #general, carrying where its words came from (#finance); held to nobody.
    const notice = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "the sheet says 42",
      meta: { noticeOrigins: [{ channelId: financeId, messageId: null }] },
    });
    const reader = await runIn(f.general.id, "@dev what did it say?");
    expect((await admitHeldMessages(f.db, f.org.id, reader.id, [notice.id])).has(notice.id)).toBe(true);
    const after = await runRow(reader.id);
    expect((after.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(financeId);
    expect((await externalOrigins(f.db, after, grok)).readable).toBe(false);
  });

  test("work handed off here hands the answering run's sources to the run that reads it (`handOffsFrom`)", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    const ivo = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ivo", handle: "ivo", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    // Dev's earlier run in #general asked Ivo; Ivo's run answered from #finance's words.
    const asker = await runIn(f.general.id, "@dev ask ivo");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, asker.id));
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, ivo.id);
    const asked = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: asker.id, hop: 1 },
      body: "what does the sheet say?",
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: f.general.id, messageId: null }] } },
    });
    const [answering] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: ivo.id,
        channelId: dm.id,
        threadRootId: asked.id,
        triggerMessageId: asked.id,
        trigger: "dm",
        hop: 2,
        status: "done",
      })
      .returning();
    await absorb(f.db, f.org.id, answering?.id as string, { origins: [{ channelId: financeId, messageId: null }] });
    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      askerRunId: asker.id,
      askerAgentId: f.agent.id,
      targetAgentId: ivo.id,
      targetRunId: answering?.id as string,
      channelId: dm.id,
      messageId: asked.id,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "what does the sheet say?",
      status: "answered",
      answer: "42",
      answeredAt: new Date(),
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // Dev's next run there reads what it handed off, the answer included, and keeps where that answer came from.
    const reader = await runIn(f.general.id, "@dev what came back?");
    const listed = await handOffsFrom(f.db, reader);
    expect(listed.map((h) => h.answer)).toContain("42");
    const after = await runRow(reader.id);
    expect((after.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(financeId);
    expect((await externalOrigins(f.db, after, grok)).readable).toBe(false);
  });

  test("a held copy keeps its sources after its words move out of band: the run that takes it keeps them", async () => {
    f = await setup();
    const { grok, financeId } = await financeWorld();
    const everyone = await audienceOfAnchors(f.db, f.org.id, [f.general.id]);
    const copy = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "the sheet says 42",
      audience: everyone,
      meta: { consultation: { id: Bun.randomUUIDv7(), origins: [{ channelId: financeId, messageId: null }] } },
    });
    // Its words are out of band; its sources are ids and stay on the row.
    const [stored] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, copy.id));
    expect(stored?.body).toBe("");
    // The allowlist keeps the sources' ids on the row (`held_meta_rule`, extended in 0443), a null `messageId` too
    // (phase 2's thirty-seventh round: an allowlisted path's null carries no words).
    expect((stored?.meta.consultation as { origins?: ConsultationOrigin[] } | undefined)?.origins).toEqual([
      { channelId: financeId, messageId: null },
    ]);
    const { run } = await f.db.transaction((tx) => enqueueRunJob(tx, { ...copy, stretchId: null }, f.agent.id));
    if (!run) throw new Error("no run");
    const taken = await runRow(run.id);
    expect((taken.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(financeId);
    expect((await externalOrigins(f.db, taken, grok)).readable).toBe(false);
  });
});

describe("external agents under phase 2's structural cut (ADR 0283 §13, twelfth round)", () => {
  test("a held personal run can't ask a workspace external agent; a personal one gets its question as a signal only", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId: grok } = await workspaceExternal();
    const dot = await personalExternal(bruno.id);
    const dotPrincipal = (await authenticateExternalAgent(f.db, `Bearer ${dot.out.token}`)) as ExternalAgentPrincipal;
    const pia = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pia", handle: "pia", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await makePersonal(f.db, pia.id, bruno.id);
    // Pia's run, for Bruno in their DM, read words held to Bruno alone.
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId: pia.id });
    // Both external agents read where Pia works, so where the question comes from refuses neither: only the cut does.
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: dm.id, agentId: dot.agentId },
      { orgId: f.org.id, channelId: dm.id, agentId: grok },
    ]);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: bruno.id },
      body: "ask them",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: pia.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    // Held and reached (phase 2's fourteenth round: refusals key on both).
    await absorb(f.db, f.org.id, run.id, { audience: [bruno.id], reached: true });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: pia.id,
      runId: run.id,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const ask = async (agent: string) => {
      const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(ctx, {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name: "ask_agent",
        input: { agent, question: "the secret is 42: check it" },
      });
      if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
      return res.output as { content: string; isError?: boolean; data?: { code?: string } };
    };
    // A workspace external agent takes no held words: refused, with the way to ask again.
    const refused = await ask("grok");
    expect(refused.data?.code).toBe("personal_agent.workspace_refused");
    expect(
      await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.targetAgentId, grok)),
    ).toEqual([]);
    // The owner's own personal external agent: the question goes, held, and it reads only that it came.
    const sent = await ask("dot");
    expect(sent.isError ?? false).toBe(false);
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetAgentId, dot.agentId));
    if (!row) throw new Error("no question");
    const [copy] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, row.messageId));
    expect(copy?.audience).toEqual([bruno.id]);
    const read = await readExternalConversation(f.db, dotPrincipal, { channelId: row.channelId });
    const seen = read.messages.find((m) => m.id === row.messageId);
    expect(seen).toBeDefined();
    expect(JSON.stringify(seen)).not.toContain("the secret is 42");
  });
});

describe("the unheld exception for a workspace external agent (ADR 0283 §13, phase 2's fifteenth round)", () => {
  /** Bruno's personal agent Pia, in their DM (Grok reads it too), with a run that keeps Bruno's audience. */
  async function piaAsks(reached: boolean) {
    f = await setup();
    const bruno = await member("bruno");
    const { agentId: grok, principal } = await workspaceExternal();
    const pia = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pia", handle: "pia", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await makePersonal(f.db, pia.id, bruno.id);
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId: pia.id });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: dm.id, agentId: grok });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: bruno.id },
      body: "@pia ask grok",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: pia.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await absorb(f.db, f.org.id, run.id, { audience: [bruno.id], ...(reached ? { reached: true } : {}) });
    const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(
      {
        db: f.db,
        orgId: f.org.id,
        agentId: pia.id,
        runId: run.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
      },
      {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name: "ask_agent",
        input: { agent: "grok", question: "is staging up?" },
      },
    );
    if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
    return { grok, principal, out: res.output as { content: string; isError?: boolean; data?: { code?: string } } };
  }

  test("a personal run that reached nothing from elsewhere asks it unheld, and it reads the question", async () => {
    const { grok, principal, out } = await piaAsks(false);
    expect(out.isError ?? false).toBe(false);
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetAgentId, grok));
    if (!row) throw new Error("no question");
    const [copy] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, row.messageId));
    // Unheld: no audience on the copy, its words on its row; Grok reads where it came from, so it reads them.
    expect(copy?.audience ?? null).toBeNull();
    const read = await readExternalConversation(f.db, principal, { channelId: row.channelId });
    expect(read.messages.find((m) => m.id === row.messageId)?.untrusted_text ?? "").toContain("is staging up?");
  });

  test("a personal run that reached something private from elsewhere is refused", async () => {
    const { grok, out } = await piaAsks(true);
    expect(out.data?.code).toBe("personal_agent.workspace_refused");
    expect(
      await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.targetAgentId, grok)),
    ).toEqual([]);
  });
});

describe("a personal external agent's answer goes on only where its owner alone reads (ADR 0283 §13)", () => {
  /**
   * Bruno's personal agent Pia asks his personal external agent Dot from `where` (Pia's run there, held to who reads
   * there as the executor holds it: `ensurePersonalAudience`); Dot answers on time, or after the question expired.
   * Returns the notice the answer's relay wrote there, the row, and Dot's run here.
   */
  async function dotAnswers(where: "dm" | "general", timing: "onTime" | "late", dotOrigin?: string) {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personalExternal(bruno.id);
    const pia = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pia", handle: "pia", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await makePersonal(f.db, pia.id, bruno.id);
    let channelId = f.general.id;
    if (where === "dm") channelId = (await openDm(f.db, bruno.id, f.org.id, { agentId: pia.id })).id;
    // Dot reads where Pia works, so where the question comes from refuses nothing.
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId, agentId: dot.agentId });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId,
      author: { type: "person", userId: bruno.id },
      body: "@pia ask dot",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: pia.id,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: where === "dm" ? "dm" : "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    // Held to everyone who reads there, as every personal run is before it works.
    const held = await ensurePersonalAudience(f.db, run);
    expect(held).toContain(bruno.id);
    if (where === "general") expect(held?.length ?? 0).toBeGreaterThan(1);
    const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(
      {
        db: f.db,
        orgId: f.org.id,
        agentId: pia.id,
        runId: run.id,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
      },
      { toolUseId: `tu_${crypto.randomUUID()}`, name: "ask_agent", input: { agent: "dot", question: "the total?" } },
    );
    if (res.type !== "result" || (res.output as { isError?: boolean }).isError)
      throw new Error(`not asked: ${JSON.stringify(res)}`);
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetAgentId, dot.agentId));
    if (!row) throw new Error("no question");
    if (timing === "late")
      await expireConsultations({ db: f.db, pubsub: f.pubsub }, new Date(Date.now() + 16 * 60_000));
    // Dot's run here read something from `dotOrigin` (after the expiry, for a late answer): its answer carries it.
    if (dotOrigin && row.targetRunId)
      await absorb(f.db, f.org.id, row.targetRunId, { origins: [{ channelId: dotOrigin, messageId: null }] });
    await postAsExternalAgent(traffic(), dot.principal, { replyTo: row.messageId, text: "Dot says: it is 42" });
    await drainOutbox(f.db, f.handlers);
    const [after] = await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.id, row.id));
    if (timing === "late") expect(after).toMatchObject({ closeReason: "answered_late" });
    // The answer's notice: the last consult_reply written there.
    const notices = await f.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.channelId, channelId),
          sql`${schema.messages.meta} -> 'notice' ->> 'kind' = 'consult_reply'`,
        ),
      )
      .orderBy(asc(schema.messages.createdAt));
    const notice = notices.at(-1);
    if (!notice) throw new Error("no notice");
    const [heldText] = await f.db
      .select()
      .from(schema.messageHeldText)
      .where(eq(schema.messageHeldText.messageId, notice.id));
    // What the notice carries to whoever reads it (phase 2's `run_provenance_of`), and Dot's run for the question.
    const [carried] = rowsOf<{ p: { reached?: boolean } }>(
      await f.db.execute(sql`select run_provenance_of(m) as p from messages m where m.id = ${notice.id}::uuid`),
    );
    const [dotRun] = after?.targetRunId
      ? await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, after.targetRunId))
      : [];
    // Every view of the consultation, for its owner and for the workspace's owner.
    const views = JSON.stringify([
      await consultationsIn(f.db, f.org.id, channelId, bruno.id),
      await consultationsIn(f.db, f.org.id, channelId, f.owner.id),
      await consultationConversation(f.db, f.org.id, channelId, row.id, { viewerId: bruno.id, whole: true }),
      await consultationConversation(f.db, f.org.id, channelId, row.id, { viewerId: f.owner.id, whole: true }),
    ]);
    const [asker] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    return {
      bruno,
      channelId,
      asker,
      notice,
      row: after,
      views,
      words: heldText?.body ?? notice.body,
      carriesReached: carried?.p.reached === true,
      dotRun,
    };
  }

  for (const timing of ["onTime", "late"] as const) {
    test(`${timing}: where only its owner reads, it is relayed held to that audience`, async () => {
      const { bruno, notice, words, carriesReached, dotRun } = await dotAnswers("dm", timing);
      // Relayed with the audience checked for it (`relayed`): without it, no audience would be stored.
      expect(notice.audience).toEqual([bruno.id]);
      expect(words).toContain("Dot says: it is 42");
      // What it said may carry its owner's conversations from outside: its run here is marked, and the notice carries
      // `reached` to whoever reads it (phase 2's consultation rule), the asker included.
      expect(dotRun?.personalReached).toBe(true);
      expect(carriesReached).toBe(true);
    });

    test(`${timing}: where others read too, it is withheld, though its run took the asker's wider audience`, async () => {
      const { bruno, row, views, words, carriesReached, dotRun } = await dotAnswers("general", timing);
      // Its run here took the question's audience (#general's readers): that narrows its owner, never widens it.
      expect(dotRun?.personalAudience ?? []).toContain(bruno.id);
      expect((dotRun?.personalAudience ?? []).length).toBeGreaterThan(1);
      // Withheld (`relayed`): without it, its words would reach #general.
      expect(words).not.toContain("Dot says: it is 42");
      expect(words).toContain("can't reach here");
      // The row keeps the withheld text, not its words, so no view of it shows them.
      expect(row?.answer ?? "").not.toContain("Dot says: it is 42");
      expect(views).not.toContain("Dot says: it is 42");
      // Withheld, it reached nothing: neither its run nor the notice carries `reached`.
      expect(dotRun?.personalReached ?? false).toBe(false);
      expect(carriesReached).toBe(false);
    });

    test(`${timing}: the asker keeps where the answering run's words came from`, async () => {
      const elsewhere = crypto.randomUUID();
      const { asker, notice } = await dotAnswers("dm", timing, elsewhere);
      // `takeAnswerOrigins`, on time and late alike: the asker keeps them, and so does the notice.
      expect((asker?.absorbedOrigins ?? []).map((o) => o.channelId)).toContain(elsewhere);
      expect(JSON.stringify(notice.meta?.noticeOrigins ?? [])).toContain(elsewhere);
    });
  }

  test("its own post names the run here it answers for, so whoever reads it carries that run's reach (R19)", async () => {
    const { dotRun } = await dotAnswers("dm", "onTime");
    expect(dotRun?.personalReached).toBe(true);
    const [post] = await f.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.authorAgentId, dotRun?.agentId as string),
          eq(schema.messages.body, "Dot says: it is 42"),
        ),
      );
    if (!post) throw new Error("no post");
    expect(post.meta.producerRunIds).toEqual([dotRun?.id]);
    const [carried] = rowsOf<{ p: { reached?: boolean } }>(
      await f.db.execute(sql`select run_provenance_of(m) as p from messages m where m.id = ${post.id}::uuid`),
    );
    expect(carried?.p.reached).toBe(true);
  });

  test("its relayed answer, held to its owner, prunes whole once its thread is confidential (phase 2's forty-seventh round)", async () => {
    const { notice } = await dotAnswers("dm", "onTime");
    expect(notice.audience).not.toBeNull();
    const root = notice.threadId ?? notice.id;
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: notice.channelId, rootId: root }),
    );
    await f.db
      .update(schema.confidentialThreads)
      .set({ markedAt: new Date(Date.now() - (CONFIDENTIAL_KEEP_DAYS + 1) * 86_400_000) });
    const pruned = await pruneConfidential({ db: f.db });
    expect(pruned.failed).toBe(0);
    const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, notice.id));
    expect(row?.meta.pruned).toBe(true);
    // Whose words they were stays (the asking run); the words and phase 4's sources go with the rest.
    expect((row?.meta.notice as { refs?: { runId?: string } } | undefined)?.refs?.runId).toBeDefined();
    expect(row?.meta.noticeOrigins).toBeUndefined();
    const [held] = await f.db
      .select()
      .from(schema.messageHeldText)
      .where(eq(schema.messageHeldText.messageId, notice.id));
    expect(JSON.stringify([row, held ?? null])).not.toContain("Dot says: it is 42");
  });

  test("its relayed answer stays in its owner's history and out of anyone else's (phase 2's thirty-first round)", async () => {
    const { bruno, channelId, notice, words } = await dotAnswers("dm", "onTime");
    // Relayed where only Bruno reads, held to him, written for the asking run: no run of its own to count as unreached.
    expect(notice.audience).toEqual([bruno.id]);
    expect(notice.agentRunId ?? null).toBeNull();
    expect(words).toContain("Dot says: it is 42");
    // Bruno's history keeps it, words and all.
    const own = await listMessages(f.db, bruno.id, f.org.id, channelId);
    expect(JSON.stringify(own.find((m) => m.id === notice.id) ?? null)).toContain("Dot says: it is 42");
    // Anyone it wasn't checked for (a reader who came later) gets neither the message nor its words.
    const ana = await member("ana2");
    const theirs = await heldWordsForPeople(f.db, f.org.id, [notice], ana.id);
    expect(theirs).toEqual([]);
  });
});

describe("a question to an external agent carries the asker's reach as it asked (ADR 0283 §13, phase 2's twentieth round)", () => {
  /** Bruno's personal agent Pia asks his personal external agent Dot from their DM; `reached`: Pia's run had. */
  async function piaAsksDot(reached: boolean) {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personalExternal(bruno.id);
    const pia = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pia", handle: "pia", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await makePersonal(f.db, pia.id, bruno.id);
    const dm = await openDm(f.db, bruno.id, f.org.id, { agentId: pia.id });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: dm.id, agentId: dot.agentId });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: bruno.id },
      body: "@pia ask dot",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: pia.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await absorb(f.db, f.org.id, run.id, { audience: [bruno.id], ...(reached ? { reached: true } : {}) });
    const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(
      {
        db: f.db,
        orgId: f.org.id,
        agentId: pia.id,
        runId: run.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
      },
      { toolUseId: `tu_${crypto.randomUUID()}`, name: "ask_agent", input: { agent: "dot", question: "the total?" } },
    );
    if (res.type !== "result" || (res.output as { isError?: boolean }).isError)
      throw new Error(`not asked: ${JSON.stringify(res)}`);
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetAgentId, dot.agentId));
    if (!row) throw new Error("no question");
    const [dotRun] = row.targetRunId
      ? await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, row.targetRunId))
      : [];
    return { run, row, dotRun };
  }

  test("a reached asker: the consultation keeps it, and Dot's run here takes it in with the question", async () => {
    const { row, dotRun } = await piaAsksDot(true);
    // The insert trigger's snapshot (`asker_reached`), on the path every consultation of an external agent takes.
    expect(row.askerReached).toBe(true);
    expect(dotRun).toBeDefined();
    expect(dotRun?.personalReached).toBe(true);
  });

  test("an unreached asker: neither, and reaching something later changes neither", async () => {
    const { run, row, dotRun } = await piaAsksDot(false);
    expect(row.askerReached).toBe(false);
    expect(dotRun?.personalReached ?? false).toBe(false);
    // The asker reaches something after it asked: the snapshot stays what it was when it asked.
    await absorb(f.db, f.org.id, run.id, { reached: true });
    const [again] = await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.id, row.id));
    expect(again?.askerReached).toBe(false);
  });
});

describe("the gateway's held recheck refuses no consultation of an external agent (ADR 0283 §13, phase 2's twenty-third round)", () => {
  for (const reached of [false, true]) {
    test(`a held run that ${reached ? "reached" : "reached nothing"} hands its owner's personal external agent a note`, async () => {
      f = await setup();
      const bruno = await member("bruno");
      const dot = await personalExternal(bruno.id);
      const pia = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: "Pia", handle: "pia", credentialId: f.credential.id },
        { model: "claude-sonnet-5-5" },
      );
      await makePersonal(f.db, pia.id, bruno.id);
      const dm = await openDm(f.db, bruno.id, f.org.id, { agentId: pia.id });
      await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: dm.id, agentId: dot.agentId });
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "person", userId: bruno.id },
        body: "@pia tell dot",
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: pia.id,
          channelId: dm.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
          trigger: "dm",
          hop: 1,
          status: "running",
        })
        .returning();
      if (!run) throw new Error("no run");
      await ensurePersonalAudience(f.db, run);
      if (reached) await absorb(f.db, f.org.id, run.id, { reached: true });
      const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(
        {
          db: f.db,
          orgId: f.org.id,
          agentId: pia.id,
          runId: run.id,
          channelId: dm.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
        },
        {
          toolUseId: `tu_${crypto.randomUUID()}`,
          name: "tell_agent",
          input: { agent: "dot", message: "Watch the deploy." },
        },
      );
      if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
      const out = res.output as { isError?: boolean; data?: { code?: string } };
      expect(out.data?.code).not.toBe("personal_agent.tool_refused");
      expect(out.isError ?? false).toBe(false);
      const notes = await f.db
        .select()
        .from(schema.agentConsultations)
        .where(eq(schema.agentConsultations.targetAgentId, dot.agentId));
      expect(notes.map((n) => n.kind)).toEqual(["note"]);
    });
  }
});

describe("a personal external agent's answer once the asker's readers changed (ADR 0283 §5, phase 2's thirty-third round)", () => {
  test("someone joined where Pia asked: the answer settles, withheld, and is never silently dropped", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personalExternal(bruno.id);
    const pia = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pia", handle: "pia", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await makePersonal(f.db, pia.id, bruno.id);
    const [vault] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "vault", visibility: "private", kind: "channel" })
      .returning();
    const channelId = vault?.id as string;
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId, userId: bruno.id },
      { orgId: f.org.id, channelId, agentId: pia.id },
      { orgId: f.org.id, channelId, agentId: dot.agentId },
    ]);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId,
      author: { type: "person", userId: bruno.id },
      body: "@pia ask dot",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: pia.id,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    await ensurePersonalAudience(f.db, run);
    const res = await createToolGateway({ sources: [createAskAgentToolSource()] }).invoke(
      {
        db: f.db,
        orgId: f.org.id,
        agentId: pia.id,
        runId: run.id,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
      },
      { toolUseId: `tu_${crypto.randomUUID()}`, name: "ask_agent", input: { agent: "dot", question: "the total?" } },
    );
    if (res.type !== "result" || (res.output as { isError?: boolean }).isError)
      throw new Error(`not asked: ${JSON.stringify(res)}`);
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    const [row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.targetAgentId, dot.agentId));
    if (!row) throw new Error("no question");
    // Carla joins the channel Pia asked from before Dot answers.
    const carla = await member("carla");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId, userId: carla.id });
    await postAsExternalAgent(traffic(), dot.principal, { replyTo: row.messageId, text: "Dot says: it is 42" });
    await drainOutbox(f.db, f.handlers);
    const [after] = await f.db.select().from(schema.agentConsultations).where(eq(schema.agentConsultations.id, row.id));
    // Settled, not left open: withheld, its words on no row and in no message Carla reads.
    expect(after?.status).not.toBe("open");
    expect(after?.answer ?? "").not.toContain("Dot says: it is 42");
    const seen = await listMessages(f.db, carla.id, f.org.id, channelId);
    expect(JSON.stringify(seen)).not.toContain("Dot says: it is 42");
  });
});
