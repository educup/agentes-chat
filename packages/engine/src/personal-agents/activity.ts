import { and, type Database, eq, inArray, schema, sql } from "@agenteschat/db";
import { getAgentCached } from "../agents";
import { personalDmSql } from "../dms";
import { NotFoundError } from "../errors";
import type { ChannelEvent } from "../events";
import type { ReactionCount } from "../messages";
import { getMessage, type Message, type MessageView, messageView } from "../messages";
import { heldFileAudiences } from "./admit";
import { heldMetaOf, heldWordsForPeople, runOfHeld } from "./held-text";
import { deliveredAudience } from "./reach";

const { agents, agentRuns, channels, messages } = schema;

/** A private card is work in progress, even when the eventual reply is shared with the conversation. */
export const PERSONAL_INTERNAL_CARDS = [
  "approvalId",
  "approval",
  "questionId",
  "question",
  "secretRequest",
  "secretRequestId",
  "browserHandoff",
  "machineTask",
  "machineTaskResumed",
  "notice",
  "actionCard",
  "deviceWait",
  "calendarProposal",
  "feedbackOffer",
  "codeSuggestion",
] as const;

export const personalInternalCard = (meta: Record<string, unknown>) =>
  PERSONAL_INTERNAL_CARDS.some((key) => meta[key] != null);

export function visibleMessageSql(viewerId: string | null) {
  return sql`(not (${messages.meta} ?| array[${sql.join(
    PERSONAL_INTERNAL_CARDS.map((key) => sql`${key}::text`),
    sql`, `,
  )}])
    or not exists (select 1 from ${agents} pa where pa.org_id = ${messages.orgId}
      and pa.id = ${messages.authorAgentId} and pa.scope = 'personal'
      and (${viewerId === null} or pa.owner_user_id is distinct from ${viewerId})))`;
}

/** Public replies remain in shared conversations; operator diagnostics have no personal owner identity. */
export function operatorMessageVisibleSql() {
  return sql`${visibleMessageSql(null)} and not exists (
    select 1 from ${channels} where ${channels.id} = ${messages.channelId}
      and ${channels.orgId} = ${messages.orgId} and ${personalDmSql})`;
}

export async function personalAgentOwners(db: Database, orgId: string, ids?: readonly string[]) {
  if (ids?.length === 0) return new Map<string, string | null>();
  const rows = await db
    .select({ id: agents.id, owner: agents.ownerUserId })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.scope, "personal"),
        ids ? inArray(agents.id, [...new Set(ids)]) : undefined,
      ),
    );
  return new Map(rows.map((a) => [a.id, a.owner]));
}

export const privateAgentFor = (owners: ReadonlyMap<string, string | null>, agentId: string, viewerId: string | null) =>
  owners.has(agentId) && (viewerId === null || owners.get(agentId) !== viewerId);

/** Access to a message's ordinary channel is insufficient for a personal agent's private card. */
export async function requirePersonalCardRead(db: Database, orgId: string, message: Message, viewerId: string) {
  if (!message.authorAgentId || !personalInternalCard(message.meta)) return;
  const owners = await personalAgentOwners(db, orgId, [message.authorAgentId]);
  if (privateAgentFor(owners, message.authorAgentId, viewerId)) throw new NotFoundError("Message not found");
}

const REPLY_META = new Set([
  "artifacts",
  "media",
  "mediaAfter",
  "replyTo",
  "quotes",
  "textCites",
  "voice",
  "confidential",
]);

/** A personal agent's posted reply is a chat message. Its run and everything attached to its work stay with its owner. */
export function sharedPersonalReply(message: MessageView): MessageView {
  const { actions, usage, longWork, handedWorks, memories, receipts, before, ...reply } = message;
  return {
    ...reply,
    agentRunId: null,
    meta: Object.fromEntries(Object.entries(message.meta).filter(([key]) => REPLY_META.has(key))),
    ...(before ? { before: before.filter((m) => !personalInternalCard(m.meta)).map(sharedPersonalReply) } : {}),
  };
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const idsOf = (...values: unknown[]) => values.flatMap((v) => (typeof v === "string" && uuid.test(v) ? [v] : []));
const RUN_REFERENCE_KEYS = ["steeredRunIds", "stoppedRunIds"] as const;
const runIdsIn = (meta: Record<string, unknown>, key: (typeof RUN_REFERENCE_KEYS)[number]) =>
  Array.isArray(meta[key]) ? idsOf(...meta[key]) : [];

export async function personalRunOwners(db: Database, orgId: string, metas: Record<string, unknown>[]) {
  const ids = [...new Set(metas.flatMap((meta) => RUN_REFERENCE_KEYS.flatMap((key) => runIdsIn(meta, key))))];
  if (!ids.length) return new Map<string, string | null>();
  const rows = await db
    .select({ id: agentRuns.id, owner: agents.ownerUserId })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId)))
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, ids), eq(agents.scope, "personal")));
  return new Map(rows.map((run) => [run.id, run.owner]));
}

export function projectMessageRunReferences(
  message: MessageView,
  owners: ReadonlyMap<string, string | null>,
  viewerId: string | null,
): MessageView {
  if (!owners.size) return message;
  const meta = { ...message.meta };
  for (const key of RUN_REFERENCE_KEYS) {
    const ids = runIdsIn(meta, key);
    const visible = ids.filter((id) => !privateAgentFor(owners, id, viewerId));
    if (visible.length === ids.length) continue;
    if (visible.length) meta[key] = visible;
    else delete meta[key];
  }
  return { ...message, meta };
}

const recordOf = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const PRIVATE_CARD_EVENTS = new Set([
  "calendar.proposal.updated",
  "agent.proposal.updated",
  "action_card.updated",
  "card.delegate",
  "device_wait.updated",
  "feedback_offer.updated",
  "message.pinned",
  "message.reactions",
  "message.unpinned",
  "code.suggestion",
]);

/** A personal agent's private card is absent from other viewers' conversation previews. */
export async function privateCardAudience(db: Database, orgId: string, agentId: string, messageId: string) {
  const owners = await personalAgentOwners(db, orgId, [agentId]);
  if (!owners.has(agentId)) return undefined;
  const message = await getMessage(db, orgId, messageId);
  return message && personalInternalCard(message.meta) ? (owners.get(agentId) ?? null) : undefined;
}

/**
 * What a live event of a run's work says in the run's own words (a tool's detail, a command, a code line, what it
 * said on the way, a step's text): for a run held to an audience (ADR 0283 §13), only that audience's people get them.
 */
/** The personal agents' owners each event's projection read: reused, never read twice. */
const ownersOfEvent = new WeakMap<object, Map<string, string | null>>();

const RUN_WORDS = [
  "detail",
  "command",
  "code",
  "said",
  "text",
  "output",
  "progress",
  "intent",
  "summary",
  "input",
  // A failure's words (a provider's or a command line's): outside the audience, its typed code alone.
  "error",
  "errorParams",
  "message",
  "reason",
];

/** Prepare one channel event for all sockets on the replica. The actual recipient is checked at delivery. */
export async function channelActivityForViewers(db: Database, orgId: string, event: ChannelEvent) {
  const frame = recordOf(event);
  const projected = await projectActivity(db, orgId, event);
  // A file's card (`artifact.created`, `artifact.updated`) a reached personal run wrote into (ADR 0283 §13, fifteenth
  // round): its title and facts go live only to who is in every such run's audience, whoever subscribes to where it is.
  // The events that name a file by id alone (`artifact.deleted`, `live.presence`) too (sixteenth round, M4).
  const fileId = event.type.startsWith("artifact.")
    ? (recordOf(frame.artifact).id ?? frame.artifactId)
    : event.type === "live.presence"
      ? frame.artifactId
      : undefined;
  const audiences = typeof fileId === "string" ? await heldFileAudiences(db, fileId) : [];
  const fileProject =
    audiences.length === 0
      ? projected
      : (viewerId: string) => (audiences.every((a) => a.includes(viewerId)) ? projected(viewerId) : null);
  // A reached run's reactions are counted only for the readers each was checked for (twentieth round): every other
  // viewer is told the list without them, and no viewer is told who they were checked for.
  const withheld =
    event.type === "message.reactions" && Array.isArray(frame.withheld)
      ? (frame.withheld as { reaction: string; agentId: string | null; audience: string[] }[])
      : null;
  const project = withheld
    ? (viewerId: string) => {
        const shown = fileProject(viewerId);
        if (!shown) return shown;
        const hidden = withheld.filter((w) => !w.audience.includes(viewerId));
        const reactions = ((shown as { reactions?: ReactionCount[] }).reactions ?? []).flatMap((r) => {
          const gone = hidden.filter((w) => w.reaction === r.reaction);
          if (gone.length === 0) return [r];
          const agentIds = [...r.agentIds];
          for (const w of gone) {
            const at = w.agentId ? agentIds.indexOf(w.agentId) : -1;
            if (at >= 0) agentIds.splice(at, 1);
          }
          const count = r.count - gone.length;
          return count > 0 ? [{ ...r, count, agentIds }] : [];
        });
        const { withheld: _, ...rest } = shown as Record<string, unknown>;
        return { ...rest, reactions } as typeof shown;
      }
    : fileProject;
  const runId = frame.runId;
  // A message's words are its own audience's (`message.created`); a handled message's outcome is its run's.
  if (
    (event.type.startsWith("message.") && event.type !== "message.handled") ||
    typeof runId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(runId)
  )
    return project;
  // Only a personal agent's run is held (twelfth round): a workspace agent's event needs no look at its run. Whether
  // its agent is personal comes from the owners its projection read.
  const owners = ownersOfEvent.get(event);
  const personal =
    typeof frame.agentId !== "string"
      ? true
      : owners
        ? owners.has(frame.agentId)
        : (await getAgentCached(db, orgId, frame.agentId))?.scope === "personal";
  if (!personal) return project;
  const [run] = await db
    .select({ audience: agentRuns.personalAudience, reached: agentRuns.personalReached })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  // An unreached run's words go live as a workspace agent's (twenty-seventh round, R4): to who reads the channel.
  if (!run?.audience || run.reached === false) return project;
  const audience = new Set(run.audience);
  // Each projection's redacted frame is built once, for every viewer outside the audience that gets it.
  const redacted = new WeakMap<object, unknown>();
  return (viewerId: string) => {
    const shown = project(viewerId);
    if (!shown || audience.has(viewerId)) return shown;
    let out = redacted.get(shown);
    if (!out) {
      out = Object.fromEntries(Object.entries(shown).filter(([key]) => !RUN_WORDS.includes(key)));
      redacted.set(shown, out);
    }
    return out as typeof shown;
  };
}

/** Whether run `runId` is a personal agent's that reached nothing private (`personal_reached` false); no run: false. */
async function unreachedRun(db: Database, orgId: string, runId: string | null | undefined) {
  if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) return false;
  const [run] = await db
    .select({ reached: agentRuns.personalReached })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  return run?.reached === false;
}

async function projectActivity(db: Database, orgId: string, event: ChannelEvent) {
  const frame = recordOf(event);
  const nested = ["approval", "question", "secretRequest", "handoff", "task", "work"].map((k) => recordOf(frame[k]));
  const direct = idsOf(frame.agentId, frame.consultedAgentId, frame.stillOutAgentId, ...nested.map((v) => v.agentId));

  if (event.type === "message.created") {
    // Words held to an audience (a personal agent's reply, a relayed answer or notice, `say_now`) go live only to the
    // people the message was checked for (`messages.audience`, ADR 0283 §5), whoever wrote it.
    const audience = await deliveredAudience(db, orgId, event.messageId);
    const stored = event.message ?? (event.agentRunId ? await getMessage(db, orgId, event.messageId) : null);
    // An unreached run's message goes live to who reads the channel now, as a workspace agent's does (twenty-seventh
    // round, R4); its words, held out of band, are filled for them as for the people it was checked for.
    const runOfMessage =
      event.agentRunId ??
      (stored
        ? runOfHeld({
            agentRunId: "agentRunId" in stored ? (stored.agentRunId as string | null) : null,
            meta: (stored as { meta: Record<string, unknown> | null }).meta,
          })
        : null);
    const open = audience !== null && (await unreachedRun(db, orgId, runOfMessage));
    const shown = stored && ("author" in stored ? stored : messageView(stored));
    if (!shown) return (viewerId: string) => (audience && !open && !audience.has(viewerId) ? null : event);
    // Its held words, for the people it was checked for: they read its conversation (`heldWordsForPeople`).
    const [filled] = audience ? await heldWordsForPeople(db, orgId, [{ ...shown, audience: [...audience] }]) : [shown];
    const view = filled ? { ...shown, body: filled.body, meta: filled.meta } : shown;
    const live = audience && event.message ? { ...event, message: view } : event;
    const authorId = view.author.type === "agent" ? view.author.id : null;
    const [owners, runOwners] = await Promise.all([
      personalAgentOwners(db, orgId, authorId ? [authorId] : []),
      personalRunOwners(db, orgId, event.message ? [view.meta] : []),
    ]);
    return (viewerId: string) => {
      if (audience && !open && !audience.has(viewerId)) return null;
      if (!authorId || !privateAgentFor(owners, authorId, viewerId)) {
        if (!live.message || !runOwners.size) return live;
        return { ...live, message: projectMessageRunReferences(view, runOwners, viewerId) };
      }
      if (personalInternalCard(view.meta)) return null;
      return live.message ? { ...live, message: sharedPersonalReply(view) } : { ...live, agentRunId: null };
    };
  }

  if (event.type === "message.routed") {
    const owners = await personalAgentOwners(db, orgId, [
      ...event.seenBy,
      ...event.pickedBy,
      ...(event.blocked ?? []),
      ...(event.referenced ?? []),
      ...(event.runs ?? []).map((run) => run.agentId),
    ]);
    return (viewerId: string) => {
      if (!owners.size) return event;
      const visible = (id: string) => !privateAgentFor(owners, id, viewerId);
      return {
        ...event,
        seenBy: event.seenBy.filter(visible),
        pickedBy: event.pickedBy.filter(visible),
        blocked: event.blocked?.filter(visible),
        referenced: event.referenced?.filter(visible),
        runs: event.runs?.filter((run) => visible(run.agentId)),
      };
    };
  }

  if (event.type === "message.actions" || event.type === "message.memories") {
    const ownerIds = (event.type === "message.actions" ? event.actions : event.memories).map((item) => item.agentId);
    const owners = await personalAgentOwners(db, orgId, ownerIds);
    return (viewerId: string) => {
      if (!owners.size) return event;
      const visible = (item: { agentId: string }) => !privateAgentFor(owners, item.agentId, viewerId);
      return event.type === "message.actions"
        ? { ...event, actions: event.actions.filter(visible) }
        : { ...event, memories: event.memories.filter(visible) };
    };
  }

  if (frame.runId && !direct.length) {
    const [run] = await db
      .select({ agentId: agentRuns.agentId })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, idsOf(frame.runId))));
    if (run) direct.push(run.agentId);
  }
  /** The readers a card's message was stored for (held to its run's audience): its updates go to them alone. */
  let cardAudience: readonly string[] | null = null;
  if (PRIVATE_CARD_EVENTS.has(event.type) && typeof frame.messageId === "string") {
    const message = await getMessage(db, orgId, frame.messageId);
    if (message?.authorAgentId && personalInternalCard(message.meta)) direct.push(message.authorAgentId);
    // A message held to an audience (twenty-third round): its audience decides. Its agent's owner alone sees it only
    // when it is one of the agent's own cards (twenty-fourth round), read from the meta held out of band: every message
    // of a personal agent's run carries an audience, and its reactions or pins go to everyone in it.
    if (message?.audience) {
      const held = await heldMetaOf(db, orgId, message.id);
      if (message.authorAgentId && held && personalInternalCard(held)) direct.push(message.authorAgentId);
      // A message an unreached run wrote (twenty-fifth round, R4): it goes to who reads the channel now, as a workspace
      // agent's does, someone who joined since included. A reached run's, or one with no run, keeps the readers it was
      // stored for.
      if (!(await unreachedRun(db, orgId, runOfHeld(message)))) cardAudience = message.audience;
    }
  }
  const owners = await personalAgentOwners(db, orgId, direct);
  // Kept for this event: whether its agent is personal, read once with the owners (`channelActivityForViewers`).
  ownersOfEvent.set(event, owners);
  return (viewerId: string) =>
    (cardAudience && !cardAudience.includes(viewerId)) || direct.some((id) => privateAgentFor(owners, id, viewerId))
      ? null
      : event;
}
