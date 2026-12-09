import { and, type Database, type Executor, eq, inArray, isNull, schema, sql } from "@agenteschat/db";
import { UUID } from "./authority";
import { enqueueBatch } from "./outbox";

const { agentRuns, contextItems, contextProposals, messages, searchDocuments } = schema;
const REDACTION_BATCH = 64;

export const runHasDeletedMessage = sql<boolean>`run_context_has_deleted_message(${agentRuns.orgId}, ${agentRuns.contextMessageIds})`;

/** A run's compact set of received message IDs, regardless of the conversation they came from. */
export async function recordRunMessageSources(
  db: Executor,
  run: { orgId: string; runId: string },
  ids: readonly string[],
) {
  if (!UUID.test(run.runId)) return;
  const sources = [...new Set(ids.filter((id) => UUID.test(id)))];
  if (!sources.length) return;
  const incoming = sql`${`{${sources.join(",")}}`}::uuid[]`;
  const [updated] = await db
    .update(agentRuns)
    .set({
      contextMessageIds: sql`array(select distinct id from unnest(${agentRuns.contextMessageIds} || ${incoming}) as id)`,
    })
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.id, run.runId),
        sql`not (${agentRuns.contextMessageIds} @> ${incoming})`,
      ),
    )
    .returning({ redactedAt: agentRuns.contextRedactedAt });
  if (updated?.redactedAt) await pruneRedactedRunMemory(db, run.orgId, [run.runId]);
}

/** Serialize on the items before checking every source again under a fresh snapshot. */
export async function pruneRedactedRunMemory(db: Executor, orgId: string, runIds: string[]) {
  if (!runIds.length) return;
  await db.transaction(async (tx) => {
    const selected = await tx
      .select({ id: contextItems.id })
      .from(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          sql`exists (
        select 1 from jsonb_array_elements(${contextItems.evidence}) e
        where e->>'ref' = any(${`{${runIds.join(",")}}`}::text[])
      )`,
        ),
      )
      .orderBy(contextItems.id)
      .for("update");
    if (!selected.length) return;
    const gone = await tx
      .delete(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          inArray(
            contextItems.id,
            selected.map((item) => item.id),
          ),
          sql`not exists (
        select 1 from (
          select case when e->>'ref' ~* ${UUID.source} then (e->>'ref')::uuid end as id
          from jsonb_array_elements(${contextItems.evidence}) e
          union select s from unnest(${contextItems.sourceIds}) s
        ) refs
        where exists (select 1 from ${messages} m
          where m.org_id = ${orgId}::uuid and m.id = refs.id and m.deleted_at is null)
          or exists (select 1 from ${agentRuns} r
          where r.org_id = ${orgId}::uuid and r.id = refs.id and r.context_redacted_at is null)
          or exists (select 1 from ${schema.outcomes} o where o.org_id = ${orgId}::uuid and o.id = refs.id)
          or exists (select 1 from ${schema.approvals} a where a.org_id = ${orgId}::uuid and a.id = refs.id)
      )`,
        ),
      )
      .returning({ id: contextItems.id });
    const ids = gone.map((item) => item.id);
    if (!ids.length) return;
    await tx
      .update(contextProposals)
      .set({ status: "stale", proposedText: "", diff: "", rationale: "" })
      .where(
        and(
          eq(contextProposals.orgId, orgId),
          eq(contextProposals.status, "pending"),
          sql`${contextProposals.itemIds} && ${`{${ids.join(",")}}`}::uuid[]`,
        ),
      );
    await tx
      .delete(searchDocuments)
      .where(
        and(
          eq(searchDocuments.orgId, orgId),
          eq(searchDocuments.kind, "context_item"),
          inArray(searchDocuments.sourceId, ids),
        ),
      );
    await enqueueBatch(
      tx,
      ids.map((sourceId) => ({ kind: "search.index", orgId, payload: { kind: "context_item", sourceId } })),
    );
  });
}

/** Ended runs are independent of active work. The terminal transition handles matches that are still active. */
export async function redactEndedMessageRuns(db: Database, orgId: string, messageId: string) {
  for (;;) {
    const count = await db.transaction(async (tx) => {
      const matches = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, orgId),
            isNull(agentRuns.contextRedactedAt),
            inArray(agentRuns.status, ["done", "failed", "canceled"]),
            sql`${agentRuns.contextMessageIds} @> array[${messageId}::uuid]`,
          ),
        )
        .orderBy(agentRuns.id)
        .limit(REDACTION_BATCH)
        .for("no key update");
      if (!matches.length) return 0;
      const ids = matches.map((run) => run.id);
      await tx
        .update(agentRuns)
        .set({ contextRedactedAt: new Date() })
        .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, ids)));
      await pruneRedactedRunMemory(tx, orgId, ids);
      return matches.length;
    });
    if (count < REDACTION_BATCH) return;
  }
}

/** Sources actually copied into a chat row's model-facing text. */
export function messagePromptSources(message: { id: string; meta?: Record<string, unknown> | null }) {
  const { replyTo, quotes, threadStart } = message.meta ?? {};
  return [
    message.id,
    (replyTo as { messageId?: string } | undefined)?.messageId,
    (threadStart as { autoTitleSourceId?: string } | undefined)?.autoTitleSourceId,
    ...(Array.isArray(quotes) ? quotes.map((q) => q?.source?.messageId) : []),
  ].filter((id): id is string => typeof id === "string");
}
