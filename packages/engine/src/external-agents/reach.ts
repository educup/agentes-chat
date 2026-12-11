import { and, type SQL, schema, sql } from "@agenteschat/db";
import { confidentialThreadSql } from "../confidential";

import { visibleMessageSql } from "../personal-agents/activity";

const { messages, channelMembers } = schema;

/**
 * The one rule for which conversations an external agent reads and posts in (ADR 0281 §2, §4; ADR 0283 §5): its wakes
 * (`readableWakes`), `/mcp`'s reads and posts (`memberChannel`, `externalChannels`, a key's duplicate) and the thread
 * wake all ask it, in the same statement as the content they read.
 *
 * Today it is membership (`channel_members.agent_id`) for every external agent, a personal one included: its DM with
 * its owner and the agents' DMs of consultations made for its owner (`openAgentDm`) are memberships. The seam for
 * ADR 0283 phase 2: for `scope = 'personal'` this becomes `personalReachSql(agent, channel)` (its owner's reach,
 * narrowed by its settings, confidential threads out), and every caller follows without change.
 *
 * `agentId` and `channelId` are SQL expressions (a column or a typed parameter).
 */
export const externalReadsSql = (agentId: SQL, channelId: SQL): SQL<boolean> =>
  sql<boolean>`exists (select 1 from ${channelMembers} xr
    where xr.channel_id = ${channelId} and xr.agent_id = ${agentId})`;

/**
 * Whether the conversation a question or a note to an external agent came from (ADR 0283 §13) still lets it read:
 * resolved now, in the same statement as the content, never from what was stored when it was asked. The source is a
 * conversation (`channelId`) and, when there is one, the message the asking chain started from (`messageId`): it must
 * still be there, in that conversation, not deleted and outside a confidential thread by its current root (a message
 * moved into a confidential thread since is out). False with no conversation.
 */
export const originReadableSql = (agentId: SQL, origin: { orgId: SQL; channelId: SQL; messageId: SQL }): SQL<boolean> =>
  sql<boolean>`(${origin.channelId} is not null
    and exists (select 1 from ${schema.channels} oc where oc.id = ${origin.channelId} and oc.org_id = ${origin.orgId}
      and oc.archived_at is null)
    and ${externalReadsSql(agentId, origin.channelId)}
    and (${origin.messageId} is null or exists (select 1 from ${schema.messages} om
      where om.org_id = ${origin.orgId} and om.id = ${origin.messageId} and om.channel_id = ${origin.channelId}
        and om.deleted_at is null and coalesce(om.meta ->> 'confidential', '') <> 'true'
        and not ${confidentialThreadSql(origin.orgId, sql`coalesce(om.thread_id, om.id)`)})))`;

/**
 * A message the agent reads only while every conversation it may carry words from allows it (ADR 0283 §13): each copy
 * another agent made for it (`meta.consultation`, a question, a note or a mention's note) carries all its sources
 * (`meta.consultation.origins`), and an answer delivered as a notice carries its answering run's (`meta.noticeOrigins`); it
 * is readable only while `originReadableSql` holds for every one. One marked as a consultation without sources is
 * never read (fail closed). Any other message: true.
 */
export const consultationMessageReadableSql = (agentId: SQL, message: { orgId: SQL; meta: SQL }): SQL<boolean> => {
  const allReadable = (origins: SQL) => sql`not exists (select 1 from jsonb_array_elements(${origins}) xo
      where not ${originReadableSql(agentId, {
        orgId: message.orgId,
        channelId: sql`nullif(xo ->> 'channelId', '')::uuid`,
        messageId: sql`nullif(xo ->> 'messageId', '')::uuid`,
      })})`;
  return sql<boolean>`((not (${message.meta} ? 'consultation') or (
      jsonb_typeof(${message.meta} -> 'consultation' -> 'origins') = 'array'
      and jsonb_array_length(${message.meta} -> 'consultation' -> 'origins') > 0
      and ${allReadable(sql`${message.meta} -> 'consultation' -> 'origins'`)}))
    and (not (${message.meta} ? 'noticeOrigins') or (jsonb_typeof(${message.meta} -> 'noticeOrigins') = 'array'
      and ${allReadable(sql`${message.meta} -> 'noticeOrigins'`)})))`;
};

/**
 * What it may not read: a deleted message, a notice for an agent, a confidential thread's words. A thread is
 * confidential by its row (`confidential_threads`, on the root the message is under now), the one record that says so
 * at once: a message's own `meta.confidential` comes with its seal, which a message written while the mark committed
 * or moved into the thread since gets only at the daily pass (`sealStragglers`). The flag is checked too.
 */
const readableAlways = (
  requester: string | null,
) => sql`${messages.deletedAt} is null and ${messages.meta} -> 'notice' is null
  and ${visibleMessageSql(requester)}
  and coalesce(${messages.meta} ->> 'confidential', '') <> 'true'
  and not ${confidentialThreadSql(sql`${messages.orgId}`, sql`coalesce(${messages.threadId}, ${messages.id})`)}`;

/**
 * What it may read, for this agent: `readableAlways`, and a question or a note another agent sent it only while the
 * conversation it came from still allows it (ADR 0283 §13, `consultationMessageReadableSql`).
 */
export const externalReadable = (agentId: string, requester: string | null = null) =>
  and(
    readableAlways(requester),
    requester === null
      ? undefined
      : sql`${messages.authorAgentId} = ${agentId}::uuid and ${messages.meta}->'approval'->>'requester_id' = ${requester}`,
    consultationMessageReadableSql(sql`${agentId}::uuid`, {
      orgId: sql`${messages.orgId}`,
      meta: sql`${messages.meta}`,
    }),
  ) as SQL;
