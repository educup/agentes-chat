import type { PubSub, RateLimiter } from "@agenteschat/adapters";
import { retryInSeconds } from "@agenteschat/adapters";
import { and, asc, type Database, desc, eq, gt, inArray, isNull, lt, ne, type SQL, schema, sql } from "@agenteschat/db";
import { confidentialThreadSql } from "../confidential";
import { lockAudience } from "../consultation-origins";
import { EXTERNAL_ANSWER_JOB, pendingConsultationFor } from "../consultations";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { publishMessageCreated } from "../events";
import { appAuthorOf } from "../integrations/author";
import { wakeForRuns } from "../machine-wake";
import { insertMessageWithRuns, messageView } from "../messages";
import { enqueue } from "../outbox";
import { visibleMessageSql } from "../personal-agents/activity";
import { admitHeld } from "../personal-agents/admit";
import { standingRefusal } from "../standing";
import type { ExternalAgentPrincipal } from "./principal";
import { consultationMessageReadableSql, externalReadsSql } from "./reach";

const { agents, channelMembers, channels, externalAgentPosts, externalAgentWakes, messages, users } = schema;

/** What an external agent posts and how often (ADR 0281), on top of `/mcp`'s own limits. */
export const EXTERNAL_RATE = {
  postsMinute: { limit: 30, windowMs: 60_000 },
  postsDay: { limit: 2_000, windowMs: 86_400_000 },
} as const;

export const EXTERNAL_TEXT_MAX = 16_000;
const IDEMPOTENCY_MS = 86_400_000;
const HIDDEN_TEXT = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ExternalTrafficDeps {
  db: Database;
  pubsub: PubSub;
  rateLimiter: RateLimiter;
  wakeWorkers?: () => void;
}

/** Nothing is read or posted while the workspace is paused, suspended or being deleted, or the agent is held. */
export async function assertExternalMayWork(db: Database, p: ExternalAgentPrincipal) {
  const refusal = await standingRefusal(db, p.orgId, p.agentId);
  if (refusal) throw refusal;
}

/** A message as the agent reads it: who wrote it, its words fenced as someone else's, where it is. */
export interface AgentReadMessage {
  id: string;
  conversation_id: string;
  thread_root_id: string | null;
  author: { type: "person" | "agent" | "app"; id: string | null; name: string; is_you: boolean };
  untrusted_text: string;
  created_at: string;
  reply_count?: number;
}

/**
 * What it may not read: a deleted message, a notice for an agent, a confidential thread's words. A thread is
 * confidential by its row (`confidential_threads`, on the root the message is under now), the one record that says so
 * at once: a message's own `meta.confidential` comes with its seal, which a message written while the mark committed
 * or moved into the thread since gets only at the daily pass (`sealStragglers`). The flag is checked too.
 */
const readableAlways = sql`${messages.deletedAt} is null and ${messages.meta} -> 'notice' is null
  and ${visibleMessageSql(null)}
  and coalesce(${messages.meta} ->> 'confidential', '') <> 'true'
  and not ${confidentialThreadSql(sql`${messages.orgId}`, sql`coalesce(${messages.threadId}, ${messages.id})`)}`;

/**
 * What it may read, for this agent: `readableAlways`, and a question or a note another agent sent it only while the
 * conversation it came from still allows it (ADR 0283 §13, `consultationMessageReadableSql`).
 */
const externalReadable = (agentId: string) =>
  and(
    readableAlways,
    consultationMessageReadableSql(sql`${agentId}::uuid`, {
      orgId: sql`${messages.orgId}`,
      meta: sql`${messages.meta}`,
    }),
  ) as SQL;

/** A conversation it reads (`externalReadsSql`: today, one it is a member of), not archived; 404 otherwise. */
async function memberChannel(db: Database, p: ExternalAgentPrincipal, channelId: string) {
  if (!UUID.test(channelId)) throw new NotFoundError("Conversation not found", "external_agent.channel");
  const [row] = await db
    .select({ id: channels.id, kind: channels.kind, name: channels.name })
    .from(channels)
    .where(
      and(
        eq(channels.orgId, p.orgId),
        eq(channels.id, channelId),
        isNull(channels.archivedAt),
        externalReadsSql(sql`${p.agentId}::uuid`, sql`${channels.id}`),
      ),
    );
  if (!row) throw new NotFoundError("Conversation not found", "external_agent.channel");
  return row;
}

type Stored = Pick<
  typeof messages.$inferSelect,
  | "id"
  | "channelId"
  | "threadId"
  | "authorType"
  | "authorUserId"
  | "authorAgentId"
  | "body"
  | "meta"
  | "createdAt"
  | "audience"
  | "agentRunId"
>;

async function toRead(db: Database, p: ExternalAgentPrincipal, list: Stored[]): Promise<AgentReadMessage[]> {
  const agentIds = [...new Set(list.flatMap((m) => (m.authorAgentId ? [m.authorAgentId] : [])))];
  const userIds = [...new Set(list.flatMap((m) => (m.authorUserId ? [m.authorUserId] : [])))];
  const [agentRows, userRows] = await Promise.all([
    agentIds.length
      ? db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds))
      : [],
    userIds.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [],
  ]);
  const agentName = new Map(agentRows.map((r) => [r.id, r.name]));
  const userName = new Map(userRows.map((r) => [r.id, r.name]));
  // An external agent keeps no audience (ADR 0283 §13): held words reach it as the message's place and author only. A
  // message is held by the audience stored with it, as a run reads it (`readAsRun`): a held run's unheld question to a
  // workspace agent (phase 2's fifteenth round) is read whole.
  const admitted = await admitHeld(
    db,
    p.orgId,
    null,
    list.map((m) => ({ id: m.id, messageId: m.id, audience: m.audience, producerRunId: m.agentRunId })),
  );
  return list.map((m) => {
    const app = appAuthorOf(m.meta);
    const type = m.authorType;
    const id = type === "app" ? (app?.id ?? null) : type === "person" ? m.authorUserId : m.authorAgentId;
    const name =
      type === "app"
        ? (app?.name ?? "")
        : type === "person"
          ? (userName.get(m.authorUserId ?? "") ?? "")
          : (agentName.get(m.authorAgentId ?? "") ?? "");
    return {
      id: m.id,
      conversation_id: m.channelId,
      thread_root_id: m.threadId,
      author: { type, id, name, is_you: type === "agent" && m.authorAgentId === p.agentId },
      untrusted_text: admitted.has(m.id) ? m.body : "",
      created_at: m.createdAt.toISOString(),
    };
  });
}

/** The conversations it is a member of: channels by name, DMs by the person's name. */
export async function externalChannels(db: Database, p: ExternalAgentPrincipal) {
  const rows = await db
    .select({ id: channels.id, kind: channels.kind, name: channels.name, topic: channels.topic })
    .from(channels)
    .where(
      and(
        eq(channels.orgId, p.orgId),
        isNull(channels.archivedAt),
        externalReadsSql(sql`${p.agentId}::uuid`, sql`${channels.id}`),
      ),
    )
    .orderBy(asc(channels.kind), asc(channels.name))
    .limit(200);
  const dms = rows.filter((r) => r.kind === "dm").map((r) => r.id);
  const people = dms.length
    ? await db
        .select({ channelId: channelMembers.channelId, name: users.name })
        .from(channelMembers)
        .innerJoin(users, eq(users.id, channelMembers.userId))
        .where(inArray(channelMembers.channelId, dms))
    : [];
  const with_ = new Map<string, string[]>();
  for (const r of people) with_.set(r.channelId, [...(with_.get(r.channelId) ?? []), r.name]);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.kind === "dm" ? null : r.name,
    topic: r.kind === "dm" ? "" : r.topic,
    ...(r.kind === "dm" ? { with: with_.get(r.id) ?? [] } : {}),
  }));
}

/**
 * A message with what it needs to be answered: its thread (the first message and the latest replies, oldest first),
 * and for a message in a conversation's main timeline the messages just before it.
 */
export async function readExternalThread(
  db: Database,
  p: ExternalAgentPrincipal,
  input: { messageId: string; limit?: number },
) {
  if (!UUID.test(input.messageId)) throw new NotFoundError("Message not found", "external_agent.message");
  const [message] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.orgId, p.orgId), eq(messages.id, input.messageId), externalReadable(p.agentId)));
  if (!message) throw new NotFoundError("Message not found", "external_agent.message");
  const channel = await memberChannel(db, p, message.channelId);
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const rootId = message.threadId ?? message.id;
  const [root] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.orgId, p.orgId),
        eq(messages.id, rootId),
        eq(messages.channelId, channel.id),
        externalReadable(p.agentId),
      ),
    );
  const replies = (
    await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, p.orgId),
          eq(messages.channelId, channel.id),
          eq(messages.threadId, rootId),
          externalReadable(p.agentId),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(limit)
  ).reverse();
  const before = message.threadId
    ? []
    : (
        await db
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.orgId, p.orgId),
              eq(messages.channelId, channel.id),
              isNull(messages.threadId),
              lt(messages.id, message.id),
              externalReadable(p.agentId),
            ),
          )
          .orderBy(desc(messages.id))
          .limit(10)
      ).reverse();
  const [read] = await toRead(db, p, [message]);
  return {
    conversation: { id: channel.id, kind: channel.kind, name: channel.kind === "dm" ? null : channel.name },
    message: read,
    thread_root: root ? (await toRead(db, p, [root]))[0] : null,
    replies: await toRead(db, p, replies),
    earlier_in_conversation: await toRead(db, p, before),
  };
}

/** The latest messages of a conversation's main timeline, oldest first, each with its thread's reply count. */
export async function readExternalConversation(
  db: Database,
  p: ExternalAgentPrincipal,
  input: { channelId: string; before?: string | null; limit?: number },
) {
  const channel = await memberChannel(db, p, input.channelId);
  if (input.before && !UUID.test(input.before)) throw new ValidationError("before must be a message id", "cursor");
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const rows = (
    await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, p.orgId),
          eq(messages.channelId, channel.id),
          isNull(messages.threadId),
          input.before ? lt(messages.id, input.before) : undefined,
          externalReadable(p.agentId),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(limit)
  ).reverse();
  const ids = rows.map((r) => r.id);
  const counts = ids.length
    ? await db
        .select({ threadId: messages.threadId, count: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(eq(messages.orgId, p.orgId), inArray(messages.threadId, ids), externalReadable(p.agentId)))
        .groupBy(messages.threadId)
    : [];
  const count = new Map(counts.map((c) => [c.threadId, c.count]));
  const list = await toRead(db, p, rows);
  return {
    conversation: { id: channel.id, kind: channel.kind, name: channel.kind === "dm" ? null : channel.name },
    messages: list.map((m) => ({ ...m, reply_count: count.get(m.id) ?? 0 })),
    next_before: rows.length === limit ? (rows[0]?.id ?? null) : null,
  };
}

export interface ExternalPostInput {
  actions?: { label: string; url: string }[];
  /** Where to post; taken from `replyTo` when that is given. */
  channelId?: string | null;
  /** A top-level message of that conversation: the post goes in its thread. */
  threadId?: string | null;
  /** The message it answers: the post goes where that one is (its thread; under it in a channel). */
  replyTo?: string | null;
  text: string;
  /** The same key from the same agent within a day posts once. */
  idempotencyKey?: string | null;
}

async function consumePost(limiter: RateLimiter, agentId: string) {
  for (const [what, rule] of [
    ["pm", EXTERNAL_RATE.postsMinute],
    ["pd", EXTERNAL_RATE.postsDay],
  ] as const) {
    const r = await limiter.consume(`external:${what}:${agentId}`, rule);
    if (!r.allowed)
      throw new TooManyError("Too many messages from this agent", "rate_limited", {
        retryAfter: retryInSeconds(r.resetAt),
      });
  }
}

/**
 * Posts as the external agent (ADR 0281) in a conversation it is a member of. An answer to a message that woke it
 * carries that wake's hop and stretch, so a chain of agents stays within its limits (ADR 0089); anything else starts
 * at hop 1. Its mentions wake other agents as any agent's do.
 */
export async function postAsExternalAgent(
  deps: ExternalTrafficDeps,
  p: ExternalAgentPrincipal,
  input: ExternalPostInput,
  beforePost?: (db: Database) => Promise<void>,
) {
  if (!p.scopes.includes("write"))
    throw new ForbiddenError("This connection may only read", "external_agent.read_only");
  const text = input.text.replace(HIDDEN_TEXT, "").trim();
  if (!text) throw new ValidationError("The message is empty", "message.empty");
  if (text.length > EXTERNAL_TEXT_MAX)
    throw new ValidationError(`At most ${EXTERNAL_TEXT_MAX} characters`, "message.too_long", {
      max: EXTERNAL_TEXT_MAX,
    });
  let channelId = input.channelId ?? null;
  let threadId = input.threadId ?? null;
  let wake: { hop: number; stretchId: string | null } | null = null;
  if (input.replyTo) {
    if (!UUID.test(input.replyTo)) throw new NotFoundError("Message not found", "external_agent.message");
    const [target] = await deps.db
      .select({ id: messages.id, channelId: messages.channelId, threadId: messages.threadId })
      .from(messages)
      .where(and(eq(messages.orgId, p.orgId), eq(messages.id, input.replyTo), externalReadable(p.agentId)));
    if (!target) throw new NotFoundError("Message not found", "external_agent.message");
    const channel = await memberChannel(deps.db, p, target.channelId);
    channelId = target.channelId;
    // In a DM a top-level message is answered in the conversation itself, in a channel under it.
    threadId = target.threadId ?? (channel.kind === "dm" ? null : target.id);
    const [woke] = await deps.db
      .select({ hop: externalAgentWakes.hop, stretchId: externalAgentWakes.stretchId })
      .from(externalAgentWakes)
      .where(and(eq(externalAgentWakes.agentId, p.agentId), eq(externalAgentWakes.messageId, target.id)));
    wake = woke ?? null;
  }
  if (!channelId) throw new ValidationError("Name the conversation or the message you answer", "external_agent.where");
  await memberChannel(deps.db, p, channelId);
  if (threadId && !input.replyTo) {
    const [root] = UUID.test(threadId)
      ? await deps.db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.orgId, p.orgId),
              eq(messages.channelId, channelId),
              eq(messages.id, threadId),
              isNull(messages.threadId),
              externalReadable(p.agentId),
            ),
          )
      : [];
    if (!root) throw new NotFoundError("Message not found", "external_agent.message");
  }
  // The question or note of another agent this post answers, by the one rule (`pendingConsultationFor`): exactly the one
  // `reply_to_message` names, or the only one still open in this agents' DM. A plain post carries its wake (ADR 0283
  // §13), as a reply to it would.
  const answering = await pendingConsultationFor(deps.db, {
    orgId: p.orgId,
    agentId: p.agentId,
    channelId,
    replyTo: input.replyTo ?? null,
  });
  if (!wake && answering) {
    const [woke] = await deps.db
      .select({ hop: externalAgentWakes.hop, stretchId: externalAgentWakes.stretchId })
      .from(externalAgentWakes)
      .where(and(eq(externalAgentWakes.agentId, p.agentId), eq(externalAgentWakes.messageId, answering.messageId)));
    wake = woke ?? null;
  }
  const key = input.idempotencyKey?.trim().slice(0, 64) || null;
  const target = targetOf({ channelId, threadId });
  // Asked again with a key already used: its message, without spending a post (`duplicateOf` checks it).
  if (key) {
    const already = await claimOf(deps.db, p, key);
    if (already) return duplicateOf(deps.db, p, already, { channelId, threadId });
  }
  await consumePost(deps.rateLimiter, p.agentId);
  const conversationId = channelId;
  const posted = await deps.db.transaction(async (tx) => {
    // The question it answers is held from here to the commit, as the expiry sweep holds it (ADR 0283 §13): a post that
    // is being written is never expired under it, and one written after an expiry is late. The workspace's audience
    // lock comes first (ADR 0283 §5), the order the sweep and every close keep: never a row, then the audience.
    if (answering) await lockAudience(tx, p.orgId);
    if (beforePost) await beforePost(tx as Database);
    if (answering)
      await tx
        .select({ id: schema.agentConsultations.id })
        .from(schema.agentConsultations)
        .where(eq(schema.agentConsultations.id, answering.id))
        .for("update");
    if (key) {
      // The key is claimed with the message, in one transaction: a call racing this one waits on the claim and, once
      // this commits, finds it taken and answers with this message. A claim past a day is taken again.
      const [claimed] = await tx
        .insert(externalAgentPosts)
        .values({ orgId: p.orgId, agentId: p.agentId, key, target })
        .onConflictDoUpdate({
          target: [externalAgentPosts.agentId, externalAgentPosts.key],
          set: { messageId: null, target, createdAt: sql`now()` },
          where: lt(externalAgentPosts.createdAt, new Date(Date.now() - IDEMPOTENCY_MS)),
        })
        .returning({ key: externalAgentPosts.key });
      if (!claimed) return null;
    }
    const out = await insertMessageWithRuns(
      tx,
      {
        orgId: p.orgId,
        channelId: conversationId,
        threadId,
        author: {
          type: "agent",
          agentId: p.agentId,
          runId: null,
          hop: wake?.hop ?? 1,
          stretchId: wake?.stretchId ?? null,
        },
        body: text,
        meta: {
          external: { ...(key ? { key } : {}) },
          ...(input.replyTo && input.actions?.length ? { actions: input.actions } : {}),
          // An answer to a question names the run here that handed it over (ADR 0283 §13, R19): a personal external
          // agent's answer that goes on marks that run reached (`takeExternalReach`), and whoever reads this post
          // carries it then (`run_provenance_of`).
          ...(answering?.targetRunId ? { producerRunIds: [answering.targetRunId] } : {}),
        },
      },
      { startRuns: true },
    );
    if (key)
      await tx
        .update(externalAgentPosts)
        .set({ messageId: out.message.id })
        .where(and(eq(externalAgentPosts.agentId, p.agentId), eq(externalAgentPosts.key, key)));
    // Its settlement as an answer commits with the post (ADR 0283 §13): a worker closes the question or note, once.
    if (answering)
      await enqueue(tx, {
        orgId: p.orgId,
        kind: EXTERNAL_ANSWER_JOB,
        payload: { consultationId: answering.id, messageId: out.message.id },
        dedupeKey: `${EXTERNAL_ANSWER_JOB}:${out.message.id}`,
      });
    return out;
  });
  if (!posted) {
    const winner = key ? await claimOf(deps.db, p, key) : null;
    if (!winner) throw new ConflictError("This idempotency_key is being used", "external_agent.idempotency");
    return duplicateOf(deps.db, p, winner, { channelId, threadId });
  }
  const { message, runs } = posted;
  void wakeForRuns(
    deps.db,
    p.orgId,
    runs.map((r) => r.agentId),
  );
  await publishMessageCreated(deps.pubsub, messageView(message));
  deps.wakeWorkers?.();
  return { message: (await toRead(deps.db, p, [message]))[0] as AgentReadMessage, duplicate: false };
}

/** This key's claim within the last day, once its message is written; null otherwise. */
async function claimOf(db: Database, p: ExternalAgentPrincipal, key: string) {
  const [claim] = await db
    .select({ messageId: externalAgentPosts.messageId, target: externalAgentPosts.target })
    .from(externalAgentPosts)
    .where(
      and(
        eq(externalAgentPosts.orgId, p.orgId),
        eq(externalAgentPosts.agentId, p.agentId),
        eq(externalAgentPosts.key, key),
        gt(externalAgentPosts.createdAt, new Date(Date.now() - IDEMPOTENCY_MS)),
      ),
    );
  return claim?.messageId ? { messageId: claim.messageId, target: claim.target } : null;
}

/** Where a post goes, as its key's claim keeps it (`external_agent_posts.target`). */
const targetOf = (where: { channelId: string; threadId: string | null }) =>
  `${where.channelId}/${where.threadId ?? ""}`;

/**
 * The answer to a key used again: its post, only for the same conversation and thread (409 otherwise), and only while
 * the post is still there and the agent may still read it, as `read_thread` reads (a member of its conversation, not
 * archived, the message not deleted nor in a confidential thread): one query reads where the post is now and who may
 * read it, so a post a moderator moved into a thread since is never handed back for the timeline it was asked for, and
 * a key never hands back a post from a conversation it has left, nor one asked for elsewhere.
 */
async function duplicateOf(
  db: Database,
  p: ExternalAgentPrincipal,
  claim: { messageId: string; target: string },
  where: { channelId: string; threadId: string | null },
) {
  if (claim.target !== targetOf(where))
    throw new ConflictError(
      "This idempotency_key was used for another conversation or thread",
      "external_agent.idempotency_target",
    );
  const [message] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.orgId, p.orgId),
        eq(messages.id, claim.messageId),
        eq(messages.channelId, where.channelId),
        where.threadId ? eq(messages.threadId, where.threadId) : isNull(messages.threadId),
        externalReadable(p.agentId),
        sql`exists (select 1 from ${channels} c where c.id = ${messages.channelId}
            and c.org_id = ${p.orgId}::uuid and c.archived_at is null)`,
        externalReadsSql(sql`${p.agentId}::uuid`, sql`${messages.channelId}`),
      ),
    );
  if (!message) throw new NotFoundError("Message not found", "external_agent.message");
  return { message: (await toRead(db, p, [message]))[0] as AgentReadMessage, duplicate: true };
}

/** Messages it wrote lately (for `get_identity`'s "last posted"). */
export async function lastPostedAt(db: Database, p: ExternalAgentPrincipal) {
  const [row] = await db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.orgId, p.orgId), eq(messages.authorAgentId, p.agentId), ne(messages.body, "")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row?.at.toISOString() ?? null;
}
