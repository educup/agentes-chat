import {
  and,
  type Database,
  type Executor,
  eq,
  inArray,
  isNull,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@agenteschat/db";
import { UUID } from "./authority";
import { enqueueBatch } from "./outbox";

const { agentRuns, contextItems, contextProposals, messages, searchDocuments } = schema;
const REDACTION_BATCH = 64;
const MAX_MESSAGE_SOURCES = 2_000;
const MAX_OVERFLOW_CHANNELS = 64;
const TERMINAL = ["done", "failed", "canceled"] as const;

export const overflowHasDeletedMessage = (org: SQL, channels: SQL, created: SQL, finished: SQL) =>
  sql<boolean>`run_context_has_overflow_deletion(${org}, ${channels}, ${created}, ${finished})`;
const runOverflowHasDeletion = overflowHasDeletedMessage(
  sql`${agentRuns.orgId}`,
  sql`${agentRuns.contextOverflowChannels}`,
  sql`${agentRuns.createdAt}`,
  sql`${agentRuns.finishedAt}`,
);

export const runHasDeletedMessage = sql<boolean>`(run_context_has_deleted_message(${agentRuns.orgId}, ${agentRuns.contextMessageIds}) or ${runOverflowHasDeletion})`;

type RunRef = { orgId: string; runId: string };

async function overflowChannels(db: Executor, orgId: string, known: string[], ids: string[]) {
  if (!known.length) return [];
  const rows = await db
    .select({ id: messages.id, channelId: messages.channelId })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), inArray(messages.id, ids)));
  const channels = [...new Set([...known, ...rows.map((row) => row.channelId)])];
  // A missing source or unusually wide run makes the safe fallback the workspace.
  return new Set(rows.map((row) => row.id)).size < ids.length || channels.length > MAX_OVERFLOW_CHANNELS
    ? []
    : channels;
}

/**
 * Append only novel IDs, serializing the cap and concurrent writers on the run row. One statement locks the row and,
 * while the run stays under the cap, appends what is new (the hot path of every run). A run reaching the cap continues
 * from the row that statement read and locked.
 */
export async function recordRunMessageSources(db: Executor, run: RunRef, ids: readonly string[]) {
  if (!UUID.test(run.runId)) return;
  const incoming = [...new Set(ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
  if (!incoming.length) return;
  const key = and(eq(agentRuns.orgId, run.orgId), eq(agentRuns.id, run.runId));
  await db.transaction(async (tx) => {
    const [row] = rowsOf<{
      exact: string[] | null;
      overflow: string[] | null;
      channel_id: string;
      status: string;
      redacted: unknown;
      appended: number;
      updated_redacted: unknown;
    }>(
      await tx.execute(sql`
        with cur as (
          select context_message_ids as exact, context_overflow_channels as overflow, channel_id, status,
            context_redacted_at as redacted
          from ${agentRuns} where org_id = ${run.orgId}::uuid and id = ${run.runId}::uuid for no key update
        ), novel as (
          select coalesce(array(
            select u.id from unnest(${`{${incoming.join(",")}}`}::uuid[]) with ordinality as u(id, n)
            where cur.exact is null or not (u.id = any(cur.exact)) order by u.n
          ), '{}'::uuid[]) as ids from cur
        ), appended as (
          update ${agentRuns} r set context_message_ids = r.context_message_ids || novel.ids
          from cur, novel
          where r.org_id = ${run.orgId}::uuid and r.id = ${run.runId}::uuid and cur.exact is not null
            and cur.redacted is null and (cur.overflow is null or cardinality(cur.overflow) > 0)
            and cardinality(novel.ids) > 0 and cardinality(cur.exact) + cardinality(novel.ids) <= ${MAX_MESSAGE_SOURCES}
          returning r.context_redacted_at
        )
        select cur.exact, cur.overflow, cur.channel_id, cur.status, cur.redacted,
          (select count(*) from appended)::int as appended,
          (select context_redacted_at from appended) as updated_redacted
        from cur`),
    );
    if (!row) return;
    const terminal = TERMINAL.some((status) => status === row.status);
    if (row.appended > 0) {
      if (!terminal) return;
      const redacted = !row.updated_redacted && row.overflow !== null ? await redactOverflowedRun(tx, run.runId) : null;
      if (row.updated_redacted || redacted) await pruneRedactedRunMemory(tx, run.orgId, [run.runId]);
      return;
    }
    if (!row.exact || row.redacted || row.overflow?.length === 0) return;
    const known = new Set(row.exact);
    const novel = incoming.filter((id) => !known.has(id));
    if (!novel.length) return;
    const remaining = Math.max(0, MAX_MESSAGE_SOURCES - known.size);
    const append = novel.slice(0, remaining);
    const omitted = novel.slice(remaining);
    const overflow = omitted.length
      ? await overflowChannels(
          tx,
          run.orgId,
          row.overflow ?? [row.channel_id],
          row.overflow ? omitted : [...known, ...novel],
        )
      : row.overflow;
    if (!append.length && overflow?.length === row.overflow?.length) return;
    const [updated] = await tx
      .update(agentRuns)
      .set({
        ...(append.length
          ? { contextMessageIds: sql`${agentRuns.contextMessageIds} || ${`{${append.join(",")}}`}::uuid[]` }
          : {}),
        contextOverflowChannels: overflow,
      })
      .where(key)
      .returning({ redactedAt: agentRuns.contextRedactedAt });
    if (terminal) {
      const redacted = !updated?.redactedAt && overflow !== null ? await redactOverflowedRun(tx, run.runId) : null;
      if (updated?.redactedAt || redacted) await pruneRedactedRunMemory(tx, run.orgId, [run.runId]);
    }
  });
}

type SourceBatch = { ids: Set<string>; done: Promise<void> };
const pendingToolSources = new WeakMap<Executor, Map<string, SourceBatch>>();

/** Concurrent tool results share a write, while every caller waits for its provenance before seeing the result. */
export function recordToolMessageSources(db: Executor, run: RunRef, ids: string[]) {
  const pending = pendingToolSources.get(db) ?? new Map<string, SourceBatch>();
  pendingToolSources.set(db, pending);
  const key = `${run.orgId}:${run.runId}`;
  let batch = pending.get(key);
  if (!batch) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const sources = new Set<string>();
    batch = { ids: sources, done: promise };
    pending.set(key, batch);
    setTimeout(() => {
      pending.delete(key);
      void recordRunMessageSources(db, run, [...sources]).then(resolve, reject);
    }, 5);
  }
  for (const id of ids) batch.ids.add(id);
  return batch.done;
}

/** Recheck with a fresh snapshot after the terminal write, in case deletion committed during the transition. */
export async function redactOverflowedRun(db: Executor, runId: string) {
  const [run] = await db
    .update(agentRuns)
    .set({ contextRedactedAt: new Date() })
    .where(
      and(
        eq(agentRuns.id, runId),
        isNull(agentRuns.contextRedactedAt),
        inArray(agentRuns.status, TERMINAL),
        runOverflowHasDeletion,
      ),
    )
    .returning();
  return run ?? null;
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
export async function redactEndedMessageRuns(
  db: Database,
  orgId: string,
  message: { id: string; channelId: string; createdAt: Date; deletedAt: Date },
) {
  for (;;) {
    const count = await db.transaction(async (tx) => {
      const matches = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, orgId),
            isNull(agentRuns.contextRedactedAt),
            inArray(agentRuns.status, TERMINAL),
            or(
              sql`${agentRuns.contextMessageIds} @> array[${message.id}::uuid]`,
              sql`${agentRuns.contextOverflowChannels} is not null
                and (cardinality(${agentRuns.contextOverflowChannels}) = 0
                  or ${agentRuns.contextOverflowChannels} @> array[${message.channelId}::uuid])
                and ${agentRuns.createdAt} <= ${message.deletedAt.toISOString()}::timestamptz
                and ${message.createdAt.toISOString()}::timestamptz <= coalesce(${agentRuns.finishedAt}, now())`,
            ),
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

/** Sources copied into a chat row's model-facing body. */
export function messageBodySources(message: { id: string; meta?: Record<string, unknown> | null }) {
  const { quotes, threadStart } = message.meta ?? {};
  return [
    message.id,
    (threadStart as { autoTitleSourceId?: string } | undefined)?.autoTitleSourceId,
    ...(Array.isArray(quotes) ? quotes.map((q) => q?.source?.messageId) : []),
  ].filter((id): id is string => typeof id === "string");
}

/** The assembled prompt also carries the reply preview as a separate line. */
export function messagePromptSources(message: Parameters<typeof messageBodySources>[0]) {
  const sources = messageBodySources(message);
  const reply = (message.meta?.replyTo as { messageId?: string } | undefined)?.messageId;
  if (typeof reply === "string") sources.push(reply);
  return sources;
}
