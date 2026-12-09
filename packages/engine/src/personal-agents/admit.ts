import { type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { anchorsOfRun } from "./consultation-audience";
import { absorbMessages, absorbRuns } from "./provenance";
import { audienceOfAnchors } from "./reach";

/*
 * The one place held words enter what an AI reads (ADR 0283 §5, §13), as `gateMessage` is for what it writes. Held
 * words are a message stored with an audience (`messages.audience`), or what a run held to one produced (its messages,
 * tool calls and transcript, by `agent_runs.personal_audience`). Before any of them goes into a run's prompt or a tool's
 * result, `admitHeld` decides in the reader's transaction:
 * - a run reads them only when every person who reads where its answer goes is in their audience; it then absorbs
 *   what they carry (`absorbMessages`, `absorbRuns`: their audience, and whatever later provenance a run keeps), so it
 *   can't carry them anywhere wider. Otherwise they are withheld from it.
 * - a reader that can't keep an audience (a shared judge, triage, an external agent's wake: `reader: null`) never gets
 *   them.
 * A run's own words are its own. Text from no held source passes untouched.
 */

/** Text a reader is about to get, and where it came from. */
export interface HeldSource {
  id: string;
  /** The message it is, or came from: what that message carries is absorbed with it. */
  messageId?: string | null;
  /** The audience stored with it (`messages.audience`). */
  audience?: readonly string[] | null;
  /** The run that produced it (a message's `agent_run_id`, a tool call's run): its kept audience holds it too. */
  producerRunId?: string | null;
}

const both = (a: readonly string[] | null, b: readonly string[] | null): string[] | null => {
  if (!a) return b ? [...b] : null;
  if (!b) return [...a];
  const set = new Set(b);
  return a.filter((id) => set.has(id));
};

/**
 * Of `sources`, the ids `readerRunId` may read (ADR 0283 §13), holding it to the audience of every held one it gets.
 * `readerRunId` null: a reader that keeps no audience, which gets none of the held ones. Call it in the transaction
 * that reads, before the text is used.
 */
export async function admitHeld(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  sources: readonly HeldSource[],
): Promise<Set<string>> {
  const admitted = new Set<string>();
  const producers = [
    ...new Set(sources.flatMap((s) => (s.producerRunId && s.producerRunId !== readerRunId ? [s.producerRunId] : []))),
  ];
  const kept = new Map<string, string[]>();
  if (producers.length > 0) {
    const rows = rowsOf<{ id: string; audience: string[] | null }>(
      await db.execute(sql`select r.id, r.personal_audience as audience from ${schema.agentRuns} r
        where r.org_id = ${orgId}::uuid and r.id = any(${`{${producers.join(",")}}`}::uuid[])
          and r.personal_audience is not null`),
    );
    for (const r of rows) if (r.audience) kept.set(r.id, r.audience);
  }
  const held: { id: string; audience: string[] }[] = [];
  for (const s of sources) {
    const own = s.producerRunId && s.producerRunId === readerRunId;
    const audience = own
      ? null
      : both(s.audience ? [...s.audience] : null, (s.producerRunId && kept.get(s.producerRunId)) || null);
    if (audience) held.push({ id: s.id, audience });
    else admitted.add(s.id);
  }
  if (!readerRunId) return admitted;
  if (held.length > 0) {
    const readers = await audienceOfAnchors(db, orgId, await anchorsOfRun(db, orgId, readerRunId));
    for (const h of held) {
      const allowed = new Set(h.audience);
      if (readers.every((id) => allowed.has(id))) admitted.add(h.id);
    }
  }
  // What it reads, it absorbs: every admitted source's message and producing run, in the reader's transaction. Its own
  // words are its own.
  const read = sources.filter((s) => admitted.has(s.id) && s.producerRunId !== readerRunId);
  await absorbMessages(
    db,
    orgId,
    readerRunId,
    read.flatMap((s) => (s.messageId ? [s.messageId] : [])),
  );
  await absorbRuns(
    db,
    orgId,
    readerRunId,
    read.flatMap((s) => (s.producerRunId ? [s.producerRunId] : [])),
  );
  return admitted;
}

/** `admitHeld` for messages by id: each by its stored audience and the run that wrote it. */
export async function admitHeldMessages(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  ids: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (wanted.length === 0) return new Set();
  const rows = rowsOf<{ id: string; audience: string[] | null; run_id: string | null }>(
    await db.execute(sql`select m.id, m.audience, m.agent_run_id as run_id from ${schema.messages} m
      where m.org_id = ${orgId}::uuid and m.id = any(${`{${wanted.join(",")}}`}::uuid[])`),
  );
  const admitted = await admitHeld(
    db,
    orgId,
    readerRunId,
    rows.map((r) => ({ id: r.id, messageId: r.id, audience: r.audience, producerRunId: r.run_id })),
  );
  return admitted;
}

/** Words withheld from a reader (`admitHeld`): what stands in their place. */
export const WITHHELD_TEXT = "(Written for fewer people than read where you answer: left out.)";

/** A memory item as `admitHeldItems` reads it: what it was made of and where. */
export interface HeldItem {
  id: string;
  kind: string;
  sourceIds: readonly string[];
  channelIds: readonly string[];
}

/** Summaries keep only their last 200 source ids, and a period's names none: such a one may hold more than it names. */
const unverifiable = (i: HeldItem) =>
  i.kind === "period_summary" ||
  (i.kind === "thread_summary" && (i.sourceIds.length === 0 || i.sourceIds.length >= 200));

/**
 * Of these memory items, the ids `readerRunId` may read (ADR 0283 §13): one made of held words only when each of them
 * is admitted (`admitHeld`, the run keeping their audience); one that may hold more than it names, only where no held
 * word was ever written in its conversations.
 */
export async function admitHeldItems(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  items: readonly HeldItem[],
): Promise<Set<string>> {
  const admitted = new Set<string>();
  if (items.length === 0) return admitted;
  const named = items.filter((i) => !unverifiable(i));
  const sources = [...new Set(named.flatMap((i) => i.sourceIds))];
  const ok = sources.length ? await admitHeldMessages(db, orgId, readerRunId, sources) : new Set<string>();
  const known = sources.length
    ? new Set(
        rowsOf<{ id: string }>(
          await db.execute(sql`select m.id from ${schema.messages} m where m.org_id = ${orgId}::uuid
            and m.id = any(${`{${sources.filter((s) => /^[0-9a-f-]{36}$/i.test(s)).join(",")}}`}::uuid[])`),
        ).map((r) => r.id),
      )
    : new Set<string>();
  // A source that isn't a message (an outcome, a file) carries no held words.
  for (const i of named) if (i.sourceIds.every((s) => !known.has(s) || ok.has(s))) admitted.add(i.id);
  const vague = items.filter(unverifiable);
  const channels = [...new Set(vague.flatMap((i) => i.channelIds))].filter((c) => /^[0-9a-f-]{36}$/i.test(c));
  const heldIn = channels.length
    ? new Set(
        rowsOf<{ channel_id: string }>(
          await db.execute(sql`select distinct m.channel_id from ${schema.messages} m where m.org_id = ${orgId}::uuid
            and m.channel_id = any(${`{${channels.join(",")}}`}::uuid[]) and m.audience is not null`),
        ).map((r) => r.channel_id),
      )
    : new Set<string>();
  for (const i of vague) if (!i.channelIds.some((c) => heldIn.has(c))) admitted.add(i.id);
  return admitted;
}

/**
 * For a reader that keeps no audience (a prompt part every run shares): the memory item `ci` is made of held words,
 * or may hold some it doesn't name. SQL over `context_items`.
 */
export const heldItemSql = (ci: string) =>
  sql.raw(`(exists (select 1 from messages hi_m
    left join agent_runs hi_r on hi_r.id = hi_m.agent_run_id
    where hi_m.org_id = ${ci}.org_id and hi_m.id = any(${ci}.source_ids)
      and (hi_m.audience is not null or hi_r.personal_audience is not null))
  or ((${ci}.kind = 'period_summary' or (${ci}.kind = 'thread_summary'
      and (cardinality(${ci}.source_ids) = 0 or cardinality(${ci}.source_ids) >= 200)))
    and exists (select 1 from messages hi_v where hi_v.org_id = ${ci}.org_id
      and hi_v.channel_id = any(${ci}.channel_ids) and hi_v.audience is not null)))`);

/**
 * `admitHeld` in SQL for a reader that keeps no audience (a shared judge, triage): the message `m` carries held words,
 * by its stored audience or the run that wrote it. Such a reader filters these out.
 */
export const heldMessageSql = (m: SQL) => sql`(${m}.audience is not null or exists (select 1 from agent_runs hm_r
    where hm_r.id = ${m}.agent_run_id and hm_r.personal_audience is not null))`;
