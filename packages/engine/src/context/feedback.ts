import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, eq, inArray, rowsOf, schema, sql } from "@agenteschat/db";
import { getAgentCached } from "../agents";
import { requireChannelAccess } from "../channels";
import { threadIsConfidential } from "../confidential";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishChannelEvent } from "../events";
import type { Judge } from "../judge";
import { getMessage, groupReactions, reactionRowsOf, reactionsSeenBy } from "../messages";
import { notifyReaction } from "../notification-producers";
import { enqueue } from "../outbox";
import { requirePersonalCardRead } from "../personal-agents/activity";
import { audienceOfAnchors, lockAudience } from "../personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../personal-agents/tool-policy";
import { queueChatReaction } from "../routine-chat";
import { queueSurfaceReaction } from "../surfaces/reactions";
import type { Approval } from "../tools/gateway";
import {
  type ConsolidateResult,
  changesPermissions,
  consolidateItem,
  looksLikeSecret,
  type MemoryJudging,
} from "./items";
import { recordOutcome } from "./outcomes";
import { proposeFromItem } from "./proposals";

const { messageReactions, contextUsage, contextItems, messages } = schema;

const excerpt = (t: string, n = 120) => (t.length > n ? `${t.slice(0, n - 1)}…` : t).replace(/\s+/g, " ");

/**
 * A refused approval teaches the agent (with the reason) and is recorded as
 * an outcome. Verified: a person decided. Called after the decision commits.
 */
export async function learnFromRefusal(
  deps: { db: Database; pubsub?: PubSub; judge?: Judge; memory?: MemoryJudging },
  approval: Approval,
): Promise<ConsolidateResult | null> {
  if (approval.status !== "refused") return null;
  // Nothing of a confidential thread becomes memory (ADR 0190): the card's title and the reason given quote it.
  if (await threadIsConfidential(deps.db, approval.orgId, approval.threadRootId)) return null;
  // A personal agent's card is its owner's alone (ADR 0283 §13, nineteenth round): its title and the reason given are
  // kept nowhere else. The refusal is still an outcome, by its tool alone; it teaches no memory.
  const { isPersonalAgentId } = await import("../personal-agents/reach");
  const ownerOnly = await isPersonalAgentId(deps.db, approval.orgId, approval.agentId);
  const outcome = await recordOutcome(deps.db, {
    orgId: approval.orgId,
    kind: "approval_refused",
    agentId: approval.agentId,
    runId: approval.runId,
    subject: `${approval.tool}`,
    summary: ownerOnly
      ? `${approval.tool} refused`
      : `${approval.title}${approval.reason ? ` · ${approval.reason}` : ""}`,
    source: "approval",
    channelId: approval.channelId,
    threadRootId: approval.threadRootId,
  });
  if (ownerOnly) return null;
  const reason = approval.reason?.trim();
  const source = { db: deps.db, agentId: approval.agentId, runId: approval.runId ?? undefined };
  if (reason && (looksLikeSecret(reason) || (await changesPermissions(deps.judge, approval.orgId, reason, source))))
    return null;
  const at = new Date().toISOString();
  const res = await consolidateItem(
    deps.db,
    {
      orgId: approval.orgId,
      kind: "lesson",
      scopeType: "agent",
      scopeId: approval.agentId,
      agentId: approval.agentId,
      subject: `refused ${approval.tool} ${reason ?? ""}`,
      content: reason
        ? `"${excerpt(approval.title)}" was refused: ${excerpt(reason, 300)}`
        : `"${excerpt(approval.title)}" was refused by a person.`,
      sourceIds: [approval.id, outcome.id],
      channelIds: [approval.channelId],
      trust: "high",
      evidence: [
        { type: "human", ref: approval.id, at },
        { type: "outcome", ref: outcome.id, at },
      ],
      confidence: 0.9,
    },
    { ...(deps.memory ?? { judge: deps.judge }), source },
  );
  await proposeFromItem(deps, res.item);
  return res;
}

/**
 * A person corrects an agent's reply ("edits to an agent's output"): stored
 * as a verified lesson for that agent, with the reply and the correction as
 * sources.
 */
export async function correctAgentMessage(
  deps: { db: Database; pubsub?: PubSub; judge?: Judge; memory?: MemoryJudging },
  userId: string,
  orgId: string,
  messageId: string,
  correction: string,
): Promise<ConsolidateResult> {
  const message = await getMessage(deps.db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(deps.db, userId, orgId, message.channelId);
  if (message.authorType !== "agent" || !message.authorAgentId)
    throw new ValidationError("Only agent replies can be corrected");
  const agent = await getAgentCached(deps.db, orgId, message.authorAgentId);
  if (agent?.scope === "personal" && agent.ownerUserId !== userId) throw new NotFoundError("Message not found");
  const text = correction.trim();
  if (!text) throw new ValidationError("The correction is empty");
  const res = await consolidateItem(
    deps.db,
    {
      orgId,
      kind: "lesson",
      scopeType: "agent",
      scopeId: message.authorAgentId,
      agentId: message.authorAgentId,
      subject: `correction ${excerpt(text, 80)}`,
      content: `A person corrected "${excerpt(message.body)}": ${excerpt(text, 500)}`,
      sourceIds: [message.id],
      channelIds: [message.channelId],
      trust: "high",
      evidence: [{ type: "human", ref: `${message.id}:${userId}`, at: new Date().toISOString() }],
      confidence: 0.85,
      createdByKind: "person",
      createdById: userId,
    },
    deps.memory ?? { judge: deps.judge },
  );
  await proposeFromItem(deps, res.item);
  return res;
}

/** `+1`, `-1` or one emoji (no spaces, short). */
export const isValidReaction = (reaction: string) =>
  reaction === "+1" ||
  reaction === "-1" ||
  (/\p{Extended_Pictographic}/u.test(reaction) && !/\s/.test(reaction) && reaction.length <= 16);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * An agent's reaction (ADR 0283, eighteenth round): `+1`, `-1`, or exactly one emoji, one grapheme that is a pictograph
 * or a flag. Nothing else an agent writes reaches a message as a reaction.
 */
export const isOneEmojiReaction = (reaction: string) => {
  if (reaction === "+1" || reaction === "-1") return true;
  const parts = [...graphemes.segment(reaction)];
  if (parts.length !== 1) return false;
  // The whole grapheme is one emoji sequence (nineteenth round): a pictograph with its presentation selector, skin tone
  // or tag sequence, pictographs joined by ZWJ, a keycap, a flag. Nothing else rides along (no combining marks).
  return EMOJI_SEQUENCE.test(reaction);
};

const PICTO = String.raw`(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})(?:\uFE0F|\p{Emoji_Modifier})?`;
/** The subdivision flags Unicode recommends (England, Scotland, Wales): the only tag sequences taken (twentieth round). */
const SUBDIVISION_FLAG = String.raw`\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}`;
const EMOJI_SEQUENCE = new RegExp(
  String.raw`^(?:[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|${SUBDIVISION_FLAG}|${PICTO}(?:\u200D${PICTO})*)$`,
  "u",
);

/** How an agent's emoji is stored: 👍/👎 as `+1`/`-1`, like the app does for people. */
export const normalizeReaction = (emoji: string) => {
  const e = emoji.trim().replace(/\uFE0F/g, "");
  return e === "👍" ? "+1" : e === "👎" ? "-1" : emoji.trim();
};

/** Adds a reaction. 👍/👎 on an agent's reply adjust the relevance of the context it used, via a job. */
export async function addReaction(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  reaction: string,
  pubsub?: PubSub,
) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  await requirePersonalCardRead(db, orgId, message, userId);
  if (!isValidReaction(reaction)) throw new ValidationError("reaction must be +1, -1 or an emoji");
  const added = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(messageReactions)
      .values({ orgId, messageId, userId, reaction })
      .onConflictDoNothing()
      .returning({ id: messageReactions.id });
    if (inserted.length > 0 && message.authorType === "agent" && (reaction === "+1" || reaction === "-1")) {
      await enqueue(tx, { orgId, kind: "context.feedback", payload: { messageId, reaction } });
    }
    // A channel's reaction routines (ADR 0284) match it in their job.
    if (inserted[0]) {
      await queueChatReaction(tx, { orgId, channelId: message.channelId, messageId, reactionId: inserted[0].id });
    }
    return inserted.length > 0;
  });
  await publishReactions(db, pubsub, orgId, message.channelId, messageId);
  const reactions = await listReactions(db, orgId, messageId, userId);
  // The author of a person's message hears it; never of their own reaction.
  if (added && message.authorType === "person" && message.authorUserId !== userId) {
    await notifyReaction({ db, pubsub }, { orgId, messageId, userId }).catch(() => {});
  }
  return reactions;
}

export async function removeReaction(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  reaction: string,
  pubsub?: PubSub,
) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  await requirePersonalCardRead(db, orgId, message, userId);
  await db
    .delete(messageReactions)
    .where(
      and(
        eq(messageReactions.orgId, orgId),
        eq(messageReactions.messageId, messageId),
        eq(messageReactions.userId, userId),
        eq(messageReactions.reaction, reaction),
      ),
    );
  await publishReactions(db, pubsub, orgId, message.channelId, messageId);
  return listReactions(db, orgId, messageId, userId);
}

/** Reactions visible to a person only while they can read the message's channel. */
export async function listMessageReactions(db: Database, userId: string, orgId: string, messageId: string) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  await requirePersonalCardRead(db, orgId, message, userId);
  return listReactions(db, orgId, messageId, userId);
}

/** Reactions on a message, in the order they were first given, with who reacted (people and agents). */
export async function listReactions(db: Database, orgId: string, messageId: string, viewerId: string | null = null) {
  return groupReactions(reactionsSeenBy(await reactionRowsOf(db, orgId, [messageId]), viewerId));
}

/**
 * Tells a message's channel its reactions now (ADR 0283, twentieth round): every one, with the ones a reached run gave
 * listed apart with the readers they were checked for (`withheld`), so each viewer's frame leaves out those it may not
 * see (`channelActivityForViewers`).
 */
async function publishReactions(
  db: Database,
  pubsub: PubSub | undefined,
  orgId: string,
  channelId: string,
  messageId: string,
) {
  const rows = await reactionRowsOf(db, orgId, [messageId]);
  const withheld = rows.flatMap((r) =>
    r.audience ? [{ reaction: r.reaction, agentId: r.agentId, audience: r.audience }] : [],
  );
  await publishChannelEvent(pubsub, {
    type: "message.reactions",
    channelId,
    messageId,
    reactions: groupReactions(rows),
    ...(withheld.length > 0 ? { withheld } : {}),
  });
}

/**
 * A reaction by an agent (the `react` tool): an acknowledgement instead of a
 * reply. Never feedback: only people's 👍/👎 teach an agent (`context.feedback`).
 */
export async function addAgentReaction(
  db: Database,
  input: { orgId: string; agentId: string; messageId: string; reaction: string },
  pubsub?: PubSub,
  /** `runId`: the run that reacted (its hop and its chain decide whether a reaction routine may hear it, ADR 0284). */
  options: { notify?: boolean; runId?: string } = {},
) {
  const message = await getMessage(db, input.orgId, input.messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  if (!isOneEmojiReaction(input.reaction)) throw new ValidationError("reaction must be one emoji");
  let checked: string[] | null = null;
  const added = await db.transaction(async (tx) => {
    // A run that reached something private reacts only where everyone who reads the message is in its audience
    // (ADR 0283, eighteenth and nineteenth rounds): the audience lock first, then the run's row under a share lock (the
    // change that marks it reached or narrows it updates that row), both read in the transaction that writes it.
    if (options.runId && /^[0-9a-f-]{36}$/i.test(options.runId)) {
      await lockAudience(tx, input.orgId);
      const [run] = rowsOf<{ reached: boolean | string; audience: string[] | null }>(
        await tx.execute(sql`select personal_reached as reached, personal_audience as audience from agent_runs
          where org_id = ${input.orgId}::uuid and id = ${options.runId}::uuid for share`),
      );
      if (run?.reached === true || run?.reached === "t") {
        const bound = run.audience ?? [];
        const readers = await audienceOfAnchors(tx, input.orgId, [message.channelId]);
        if (!readers.every((id) => bound.includes(id))) throw new ForbiddenError(BOUNDED_TOOL_REFUSAL);
        // Twentieth round: who it was checked for, kept with it: only they see it, whoever reads the message later.
        checked = readers;
      }
    }
    const [inserted] = await tx
      .insert(messageReactions)
      .values({
        orgId: input.orgId,
        messageId: input.messageId,
        agentId: input.agentId,
        reaction: input.reaction,
        runId: options.runId,
        viaRouter: !options.runId,
        audience: checked,
      })
      .onConflictDoNothing()
      .returning({ id: messageReactions.id });
    if (!inserted) return false;
    await queueChatReaction(tx, {
      orgId: input.orgId,
      channelId: message.channelId,
      messageId: input.messageId,
      reactionId: inserted.id,
    });
    return true;
  });
  await publishReactions(db, pubsub, input.orgId, message.channelId, input.messageId);
  // What the agent is answered with: the reactions anyone who reads the message sees, and its own.
  // A restricted one only when this very run gave it and everyone it keeps (someone, at least) is among its readers
  // (twenty-first to twenty-third rounds): another run's, of this agent or another, is not its to relay.
  const { storedAudience } = await import("../personal-agents/reach");
  const mine = options.runId ? await storedAudience(db, input.orgId, options.runId) : null;
  const reactions = groupReactions(
    (await reactionRowsOf(db, input.orgId, [input.messageId])).filter(
      (r) =>
        !r.audience ||
        (r.agentId === input.agentId &&
          !!options.runId &&
          r.runId === options.runId &&
          !!mine?.length &&
          mine.every((id) => r.audience?.includes(id))),
    ),
  );
  // The person's own message from the outside chat: they see the reaction there, and hear of it nowhere else.
  // Cosmetic, so it never fails the reaction.
  const toSurface = added && (await queueSurfaceReaction(db, input.orgId, message).catch(() => false));
  // A person's message: its author hears the agent reacted.
  if (added && message.authorType === "person" && options.notify !== false && !toSurface) {
    await notifyReaction(
      { db, pubsub },
      { orgId: input.orgId, messageId: input.messageId, agentId: input.agentId },
    ).catch(() => {});
  }
  return { message, reactions };
}

/**
 * Job `context.feedback`: a 👍 raises (a 👎 lowers) the relevance of the
 * context items the run behind that reply used. The reaction also shows up
 * in the next reflection of the thread as human feedback.
 */
export async function applyReactionFeedback(
  db: Database,
  input: { orgId: string; messageId: string; reaction: string },
) {
  const [m] = await db
    .select({ runId: messages.agentRunId })
    .from(messages)
    .where(and(eq(messages.orgId, input.orgId), eq(messages.id, input.messageId)));
  if (!m?.runId) return 0;
  const used = await db
    .select({ itemId: contextUsage.itemId })
    .from(contextUsage)
    .where(eq(contextUsage.runId, m.runId));
  if (used.length === 0) return 0;
  const delta = input.reaction === "+1" ? 0.1 : -0.15;
  await db
    .update(contextItems)
    .set({ relevance: sql`least(1, greatest(0, ${contextItems.relevance} + ${delta}))`, updatedAt: new Date() })
    .where(
      and(
        eq(contextItems.orgId, input.orgId),
        inArray(
          contextItems.id,
          used.map((u) => u.itemId),
        ),
      ),
    );
  return used.length;
}

/**
 * Logs which items a run's context included (reactions' feedback reads it). Only `used` count as a use and raise
 * relevance: what matched the request or was opened with `expand` (ADR 0167). The rest, sent whatever the request
 * (the fixed core, rules), only stays fresh, so it doesn't decay away while every run reads it.
 */
export async function recordContextUse(
  db: Database,
  orgId: string,
  runId: string,
  itemIds: string[],
  used: string[] = itemIds,
) {
  if (itemIds.length === 0) return;
  await db
    .insert(contextUsage)
    .values(itemIds.map((itemId) => ({ orgId, runId, itemId })))
    .onConflictDoNothing();
  const counted = itemIds.filter((id) => used.includes(id));
  const sent = itemIds.filter((id) => !used.includes(id));
  if (counted.length > 0)
    await db
      .update(contextItems)
      .set({
        useCount: sql`${contextItems.useCount} + 1`,
        // Each use moves it less the more it already has, so the most used items stop climbing (ADR 0120).
        relevance: sql`${contextItems.relevance} + 0.05 * (1 - ${contextItems.relevance})`,
        lastUsedAt: new Date(),
      })
      .where(and(eq(contextItems.orgId, orgId), inArray(contextItems.id, counted)));
  if (sent.length > 0)
    await db
      .update(contextItems)
      .set({ lastUsedAt: new Date() })
      .where(and(eq(contextItems.orgId, orgId), inArray(contextItems.id, sent)));
}
