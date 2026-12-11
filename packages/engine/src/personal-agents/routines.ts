import { and, type Executor, eq, isNull, rowsOf, schema, sql } from "@agenteschat/db";
import { ValidationError } from "../errors";
import { ownerDmKey, ownerReadsChannel } from "./reach";

const { agents, channels, confidentialThreads, connectorConnections, mailAccounts, routines } = schema;

/*
 * Routines on personal agents (ADR 0283 §14, phase 7). Only its owner manages a personal agent's routines
 * (`managesRoutinesOf`, `requireRoutineEditor`); what this module adds is where such a routine may report, which
 * sources it may wait on, and how many its owner may keep on.
 *
 * - Where it reports: its owner's DM with it, or a conversation its owner reads as themselves and may post in
 *   (`personCanPost`), never a DM between people and never a confidential thread. Checked when the routine is saved
 *   (`personalReportRefusal` → `checkTarget`) and, fresh, when it fires and at every delivery: a place its owner can no
 *   longer post in moves the report to its owner's DM (`movedFromChannelId` on the brief and the report).
 * - Shared sources (the workspace's Telegram bot, its webhooks and GitHub, a connection nobody owns): only while its
 *   owner manages connections (`manage_connectors`); mail only from its owner's own mailbox; a person's own connection
 *   only theirs (`connectorNotYours`, as for any routine). The firing reads the same rule again
 *   (`routineEventAsRun`'s `sourceAudience`).
 * - At most `PERSONAL_LIMITS.routines` active routines across one person's personal agents.
 */

/** A personal agent as these rules read it. */
export interface PersonalRoutineAgent {
  id: string;
  scope: "workspace" | "personal";
  ownerUserId: string | null;
}

export const isPersonalRoutineAgent = (
  a: PersonalRoutineAgent | null | undefined,
): a is PersonalRoutineAgent & { ownerUserId: string } => a?.scope === "personal" && Boolean(a.ownerUserId);

/**
 * Why a personal agent's routine may not report in `channelId` (and `threadId`) now (ADR 0283 §14), or null:
 * - `place`: a DM between people (or with another agent), a routine's room, or a confidential thread;
 * - `owner`: its owner doesn't read it as themselves (only as an administrator, or not at all) or may not post there.
 * Its owner's DM with it is always a place; whether they may still post there is the `owner` check too.
 */
export async function personalReportRefusal(
  db: Executor,
  orgId: string,
  agent: { id: string; ownerUserId: string },
  place: { channelId: string; threadId?: string | null },
): Promise<"place" | "owner" | null> {
  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.id, place.channelId)));
  if (!channel) return "place";
  const ownDm = channel.dmKey === ownerDmKey(agent.ownerUserId, agent.id);
  // Any other DM: people's, another agent's, a routine's room (`dm_key` set on each).
  if (!ownDm && (channel.kind === "dm" || channel.dmKey)) return "place";
  if (place.threadId) {
    const [sealed] = await db
      .select({ id: confidentialThreads.rootMessageId })
      .from(confidentialThreads)
      .where(and(eq(confidentialThreads.orgId, orgId), eq(confidentialThreads.rootMessageId, place.threadId)));
    if (sealed) return "place";
  }
  if (!ownDm && !(await ownerReadsChannel(db, orgId, agent.ownerUserId, place.channelId))) return "owner";
  const { personCanPost } = await import("../routine-state");
  return (await personCanPost(db, orgId, agent.ownerUserId, place.channelId)) ? null : "owner";
}

/** The refusal a routine's editor reads for `personalReportRefusal` at save time. */
export function personalReportError(why: "place" | "owner") {
  return why === "owner"
    ? new ValidationError(
        "Who created the routine must be in that conversation and able to post there",
        "routine.creator_cannot_post",
      )
    : new ValidationError(
        "A personal agent's routine reports in its owner's DM with it or in a channel they may post in: never in a DM between people or a confidential thread",
        "personal_agent.routine_target",
      );
}

/**
 * Its owner's DM with the personal agent, opened when it isn't yet (where a routine's report goes when its own place
 * is no longer one, ADR 0283 §14).
 */
export async function personalReportDm(db: Executor, orgId: string, agent: { id: string; ownerUserId: string }) {
  const [dm] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.dmKey, ownerDmKey(agent.ownerUserId, agent.id))));
  if (dm) return dm.id;
  const { openPersonAgentDm } = await import("../dms");
  return (await openPersonAgentDm(db, orgId, agent.ownerUserId, agent.id)).id;
}

/**
 * Where a personal agent's routine reports now (ADR 0283 §14): its configured place while its owner may still post
 * there, else its owner's DM with it, saying which place it moved from. Null for any other agent's routine.
 */
export async function placePersonalReport(
  db: Executor,
  orgId: string,
  agent: PersonalRoutineAgent | null | undefined,
  place: { channelId: string; threadId: string | null },
): Promise<{ channelId: string; threadId: string | null; movedFromChannelId?: string } | null> {
  if (!isPersonalRoutineAgent(agent)) return null;
  const refused = await personalReportRefusal(db, orgId, agent, place);
  if (!refused) return place;
  const dm = await personalReportDm(db, orgId, agent);
  return dm === place.channelId && !place.threadId
    ? place
    : { channelId: dm, threadId: null, movedFromChannelId: place.channelId };
}

/** Events whose source is the workspace's: its Telegram bot, its GitHub and Sentry webhooks, its deploys. */
const SHARED_EVENTS = new Set([
  "telegram.message",
  "sentry.issue_created",
  "deploy.succeeded",
  "github.pr_opened",
  "github.pr_updated",
  "github.pr_comment",
  "github.pr_closed",
]);

/** What a routine waits on, as the shared-source check reads it. */
export interface RoutineSource {
  /** The stored event (`routines.event`), or null for a schedule. */
  event: string | null;
  /** A connector's event: the connection it comes through. */
  connectionId?: string | null;
  /** New mail: the mailbox it watches. */
  mailboxId?: string | null;
}

export const sharedSourceError = () =>
  new ValidationError(
    "A personal agent's routine waits on what the workspace shares (its Telegram bot, GitHub, webhooks, a team mailbox or connection) only when its owner manages connections",
    "personal_agent.shared_source",
  );

/**
 * Why a personal agent's routine may not wait on `source` (ADR 0283 §14), or null. Only its owner makes and changes
 * it, so `owner` is who must manage the shared source (`manage_connectors`) or own the mailbox. A person's own
 * connection of someone else is refused by `connectorNotYours`, as for any routine.
 */
export async function personalSourceRefusal(
  db: Executor,
  orgId: string,
  owner: string,
  source: RoutineSource,
): Promise<ValidationError | null> {
  const manages = async () => {
    const { can, getMembership } = await import("../organizations");
    const membership = await getMembership(db, owner, orgId, { fresh: true });
    return Boolean(membership && can(membership, "manage_connectors"));
  };
  if (source.mailboxId) {
    const [mailbox] = await db
      .select({ createdBy: mailAccounts.createdByUserId })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.orgId, orgId), eq(mailAccounts.id, source.mailboxId), isNull(mailAccounts.revokedAt)));
    return mailbox && mailbox.createdBy === owner ? null : sharedSourceError();
  }
  if (source.connectionId) {
    const [connection] = await db
      .select({ owner: connectorConnections.ownerUserId })
      .from(connectorConnections)
      .where(and(eq(connectorConnections.orgId, orgId), eq(connectorConnections.id, source.connectionId)));
    if (!connection) return sharedSourceError();
    if (connection.owner) return connection.owner === owner ? null : sharedSourceError();
    return (await manages()) ? null : sharedSourceError();
  }
  if (source.event && SHARED_EVENTS.has(source.event)) return (await manages()) ? null : sharedSourceError();
  return null;
}

/**
 * How many routines that start runs are on across `owner`'s personal agents (ADR 0283 §14), `exceptId` aside: the
 * same count as an agent's own cap (`checkRoutineCap`), over all of them.
 */
export async function activePersonalRoutines(db: Executor, orgId: string, owner: string, exceptId?: string) {
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`select count(*)::int as n from ${routines} r join ${agents} a on a.id = r.agent_id
      where r.org_id = ${orgId}::uuid and a.org_id = r.org_id and a.scope = 'personal' and a.owner_user_id = ${owner}
        and r.active and r.deleted_at is null and r.trigger_type <> 'once'
        and coalesce(r.target->>'reminder', 'false') <> 'true' and coalesce(r.target->>'type', '') <> 'widget'
        ${exceptId ? sql`and r.id <> ${exceptId}::uuid` : sql``}`),
  );
  return Number(row?.n ?? 0);
}
