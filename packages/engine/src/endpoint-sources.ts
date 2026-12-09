import { and, type Executor, eq, inArray, rowsOf, schema, sql } from "@agenteschat/db";
import { MissingCredentialError } from "./errors";

/** Sources read to build an organization prompt. Legacy notes carry their source links in the database. */
export interface EndpointSources {
  channelIds?: readonly string[];
  messageIds?: readonly string[];
  runIds?: readonly string[];
  outcomeIds?: readonly string[];
  noteIds?: readonly string[];
}

export class EndpointSourceError extends MissingCredentialError {
  constructor() {
    super("Workspace endpoints require verified sources outside direct conversations");
  }
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ids = (values: readonly string[] = []) => [...new Set(values)];
const { channels, contextItems, contextUsage, messages, agentRuns, outcomes, approvals } = schema;

/** Both model selection and dispatch require every declared source to resolve in this workspace. */
export async function endpointSourcesAllowed(
  db: Executor,
  orgId: string,
  sources: EndpointSources | undefined,
): Promise<boolean> {
  if (!sources) return false;
  let noteIds = ids(sources.noteIds);
  const channelIds = new Set(sources.channelIds);
  const messageIds = new Set(sources.messageIds);
  const runIds = ids(sources.runIds);
  const outcomeIds = ids(sources.outcomeIds);
  if ([...channelIds, ...messageIds, ...runIds, ...outcomeIds, ...noteIds].some((id) => !uuid.test(id))) return false;
  if (runIds.length) {
    const recalled = await db
      .select({ id: contextUsage.itemId })
      .from(contextUsage)
      .where(and(eq(contextUsage.orgId, orgId), inArray(contextUsage.runId, runIds)));
    noteIds = ids([...noteIds, ...recalled.map((row) => row.id)]);
  }

  const references = new Set<string>();
  if (noteIds.length) {
    const notes = await db
      .select({
        channels: contextItems.channelIds,
        sources: contextItems.sourceIds,
        evidence: contextItems.evidence,
        scope: contextItems.scopeType,
        scopeId: contextItems.scopeId,
      })
      .from(contextItems)
      .where(and(eq(contextItems.orgId, orgId), inArray(contextItems.id, noteIds)));
    if (notes.length !== noteIds.length) return false;
    for (const note of notes) {
      const refs = [...note.sources, ...note.evidence.map((item) => item.ref)];
      const channel = note.scope === "channel" ? note.scopeId : null;
      const thread = note.scope === "thread" ? note.scopeId : null;
      if ((!note.channels.length && !refs.length && !channel && !thread) || refs.some((ref) => !uuid.test(ref)))
        return false;
      for (const id of note.channels) channelIds.add(id);
      for (const id of refs) references.add(id);
      if (channel) channelIds.add(channel);
      if (thread) messageIds.add(thread);
    }
  }

  const sourceIds = ids([...messageIds, ...runIds, ...outcomeIds, ...references]);
  if (sourceIds.some((id) => !uuid.test(id)) || [...channelIds].some((id) => !uuid.test(id))) return false;
  if (sourceIds.length) {
    const rows = rowsOf<{ id: string; kind: string; channel_id: string | null; other_channel_id: string | null }>(
      await db.execute(sql`
        select m.id, 'message' as kind, m.channel_id, r.channel_id as other_channel_id
        from ${messages} m
        left join ${agentRuns} r on r.id = m.agent_run_id and r.org_id = m.org_id
        where m.org_id = ${orgId}::uuid and ${inArray(sql`m.id`, sourceIds)}
        union all
        select r.id, 'run', r.channel_id, source_message.channel_id
        from ${agentRuns} r
        left join ${messages} source_message on source_message.id = r.trigger_message_id and source_message.org_id = r.org_id
        where r.org_id = ${orgId}::uuid and ${inArray(sql`r.id`, sourceIds)}
        union all
        select o.id, 'outcome', coalesce(o.channel_id, r.channel_id), r.channel_id
        from ${outcomes} o
        left join ${agentRuns} r on r.id = o.run_id and r.org_id = o.org_id
        where o.org_id = ${orgId}::uuid and ${inArray(sql`o.id`, sourceIds)}
        union all
        select a.id, 'approval', a.channel_id, null::uuid
        from ${approvals} a where a.org_id = ${orgId}::uuid and ${inArray(sql`a.id`, sourceIds)}
      `),
    );
    const matched = new Set<string>();
    for (const row of rows) {
      if (!row.channel_id) return false;
      matched.add(row.id);
      matched.add(`${row.kind}:${row.id}`);
      channelIds.add(row.channel_id);
      if (row.other_channel_id) channelIds.add(row.other_channel_id);
    }
    if (
      [...references].some((id) => !matched.has(id)) ||
      [...messageIds].some((id) => !matched.has(`message:${id}`)) ||
      runIds.some((id) => !matched.has(`run:${id}`)) ||
      outcomeIds.some((id) => !matched.has(`outcome:${id}`))
    )
      return false;
  }

  if (!channelIds.size) return false;
  const resolved = await db
    .select({ kind: channels.kind })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), inArray(channels.id, [...channelIds])));
  return resolved.length === channelIds.size && resolved.every((channel) => channel.kind !== "dm");
}
