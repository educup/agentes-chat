import { type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { anchorsOfRun } from "./consultation-audience";
import { heldWordsForRun, runOfHeld } from "./held-text";
import { absorb, absorbMessages, absorbRuns, messageCarriesMoreSql, runCarriesMoreSql } from "./provenance";
import { audienceOfAnchors, knownReader, markReached, ownPlace, storedAudience } from "./reach";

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
  /**
   * A message that carries other conversations' sources (`meta.consultation`, `meta.origins`; ADR 0283 §13): read, it
   * is absorbed even when it holds no words to an audience.
   */
  carriesOrigins?: boolean;
  /**
   * A consultation's question, by its asking run (twentieth round): taken in for its audience alone; what it carries of
   * reach is the consultation's snapshot (`asker_reached`, marked through `questionOf`), never the asker's reach now.
   */
  question?: boolean;
}

const both = (a: readonly string[] | null, b: readonly string[] | null): string[] | null => {
  if (!a) return b ? [...b] : null;
  if (!b) return [...a];
  const set = new Set(b);
  return a.filter((id) => set.has(id));
};

/** What `decideHeld` decided for a reader: the ids it may read, and how to take in the ones it is actually given. */
export interface HeldDecision {
  admitted: Set<string>;
  /**
   * Absorbs what these admitted sources carry (their audience, their reach) into the reader, and marks it reached for
   * them unless `mark: false` (R5, sixteenth round: only what reaches the model). Ids not admitted are ignored.
   */
  takeIn(ids: Iterable<string>, options?: { mark?: boolean }): Promise<void>;
}

/**
 * Of `sources`, the ids `readerRunId` may read (ADR 0283 §13), decided with no side effect: nothing is absorbed nor
 * marked until the caller takes in what it returns (`takeIn`). `readerRunId` null: a reader that keeps no audience,
 * which gets none of the held ones.
 */
export async function decideHeld(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  sources: readonly HeldSource[],
): Promise<HeldDecision> {
  const admitted = new Set<string>();
  const nothing: HeldDecision = { admitted, takeIn: async () => {} };
  // Only what isn't a message is held by its producer's kept audience: a message carries its own.
  const producers = [
    ...new Set(
      sources.flatMap((s) =>
        !s.messageId && s.producerRunId && s.producerRunId !== readerRunId ? [s.producerRunId] : [],
      ),
    ),
  ];
  const kept = new Map<string, string[]>();
  // Producers that kept other conversations' sources (ADR 0283 §13): read, they are absorbed too. The same statement.
  const sourced = new Set<string>();
  if (producers.length > 0) {
    const more = runCarriesMoreSql(sql.raw("r"));
    const rows = rowsOf<{ id: string; audience: string[] | null; sourced: boolean | string }>(
      await db.execute(sql`select r.id, r.personal_audience as audience, ${more} as sourced
        from ${schema.agentRuns} r
        where r.org_id = ${orgId}::uuid and r.id = any(${`{${producers.join(",")}}`}::uuid[])
          and (r.personal_audience is not null or ${more})`),
    );
    for (const r of rows) {
      if (r.audience) kept.set(r.id, r.audience);
      if (r.sourced === true || r.sourced === "t") sourced.add(r.id);
    }
  }
  const held: { id: string; audience: string[] }[] = [];
  for (const s of sources) {
    const own = s.producerRunId && s.producerRunId === readerRunId;
    // A message is held by the audience stored with it (its writer's bound at write time, `personal_audience_gate`),
    // the rule `run_provenance_of` absorbs by; what a run produced otherwise, by the audience that run keeps.
    const audience = own
      ? null
      : s.messageId
        ? s.audience
          ? [...s.audience]
          : null
        : both(s.audience ? [...s.audience] : null, (s.producerRunId && kept.get(s.producerRunId)) || null);
    if (audience) held.push({ id: s.id, audience });
    else admitted.add(s.id);
  }
  if (!readerRunId) return nothing;
  // Only a personal agent's run is held (ADR 0283 §13, twelfth round): a workspace agent's reads no held word.
  if (held.length > 0 && !(await holdsAudience(db, orgId, readerRunId))) return nothing;
  if (held.length > 0) {
    // Against the audience the run keeps (twentieth round): every word it writes goes only to people in it, so held
    // words are read only when all of them may read them, someone who left a place since included. Before it took one,
    // who reads where its answer goes.
    const readers =
      (await storedAudience(db, orgId, readerRunId)) ??
      (await audienceOfAnchors(db, orgId, await anchorsOfRun(db, orgId, readerRunId)));
    // A run that keeps nobody (an empty audience, twenty-third round) reads no held word: `every` over none would
    // admit them all.
    for (const h of held) {
      const allowed = new Set(h.audience);
      if (readers.length > 0 && readers.every((id) => allowed.has(id))) admitted.add(h.id);
    }
  }
  // What it reads, it absorbs: every source it takes in that carries a provenance (held words, or other conversations'
  // sources: ADR 0283 §13), its message and its producing run, in the reader's transaction. Its own words are its own;
  // a source that carries nothing costs nothing.
  const heldAudience = new Map(held.map((h) => [h.id, h.audience]));
  const carrying = new Set([
    ...held.map((h) => h.id),
    ...sources.flatMap((s) =>
      s.carriesOrigins || (!s.messageId && s.producerRunId && sourced.has(s.producerRunId)) ? [s.id] : [],
    ),
  ]);
  return {
    admitted,
    async takeIn(ids, options = {}) {
      const wanted = new Set([...ids].filter((id) => admitted.has(id)));
      const got = sources.filter((s) => wanted.has(s.id) && s.producerRunId !== readerRunId);
      if (got.length === 0) return;
      // Everything it gets from elsewhere, held or not (fourteenth round): a source naming neither its message nor its
      // run can't be placed, and counts as reached.
      if (options.mark !== false)
        await markReached(db, orgId, readerRunId, {
          refs: got.flatMap((s) => [s.messageId, s.messageId ? null : s.producerRunId]),
          unknown: got.some((s) => !s.messageId && !s.producerRunId),
        });
      const read = got.filter((s) => carrying.has(s.id));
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
        read.flatMap((s) => (s.producerRunId && !s.messageId && !s.question ? [s.producerRunId] : [])),
      );
      // A question, and words held to an audience no message nor run carries (a connector's call, a mail, a task, a
      // rule: twentieth round), hold the run to that audience as they are taken in.
      for (const s of read) {
        if (s.messageId || (s.producerRunId && !s.question)) continue;
        const audience = heldAudience.get(s.id);
        if (audience) await absorb(db, orgId, readerRunId, { audience });
      }
    },
  };
}

/**
 * Of `sources`, the ids `readerRunId` may read (ADR 0283 §13), holding it to the audience of every held one it gets.
 * `readerRunId` null: a reader that keeps no audience, which gets none of the held ones. Call it in the transaction
 * that reads, before the text is used. Every admitted source is taken in (absorbed, and marked unless `mark: false`):
 * a reader that returns fewer than it admits decides with `decideHeld` and takes in what it returns.
 */
export async function admitHeld(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  sources: readonly HeldSource[],
  options: { mark?: boolean } = {},
): Promise<Set<string>> {
  const decision = await decideHeld(db, orgId, readerRunId, sources);
  await decision.takeIn(decision.admitted, options);
  return decision.admitted;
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
  const rows = rowsOf<{ id: string; audience: string[] | null; run_id: string | null; sourced: boolean | string }>(
    await db.execute(sql`select m.id, m.audience, m.agent_run_id as run_id,
        ${messageCarriesMoreSql(sql.raw("m"))} as sourced from ${schema.messages} m
      where m.org_id = ${orgId}::uuid and m.id = any(${`{${wanted.join(",")}}`}::uuid[])`),
  );
  const admitted = await admitHeld(
    db,
    orgId,
    readerRunId,
    rows.map((r) => ({
      id: r.id,
      messageId: r.id,
      audience: r.audience,
      producerRunId: r.run_id,
      carriesOrigins: r.sourced === true || r.sourced === "t",
    })),
  );
  return admitted;
}

/** Words withheld from a reader (`admitHeld`): what stands in their place. */
export const WITHHELD_TEXT = "(Written for fewer people than read where you answer: left out.)";

/** Whether run `runId` is a personal agent's: the only runs that may hold an audience (ADR 0283 §13). */
async function holdsAudience(db: Executor, orgId: string, runId: string) {
  const [row] = rowsOf<{ personal: boolean | string }>(
    await db.execute(sql`select exists (select 1 from ${schema.agentRuns} r join ${schema.agents} a
        on a.org_id = r.org_id and a.id = r.agent_id
      where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid and a.scope = 'personal') as personal`),
  );
  return row?.personal === true || row?.personal === "t";
}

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
  options: { mark?: boolean } = {},
): Promise<Set<string>> {
  const decision = await decideHeldItems(db, orgId, readerRunId, items);
  await decision.takeIn(decision.admitted, options);
  return decision.admitted;
}

/**
 * `admitHeldItems` decided with no side effect (R5, sixteenth round): the items the reader may read, and how to take in
 * the ones it is actually given (their sources absorbed, the run marked for them unless `mark: false`).
 */
export async function decideHeldItems(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  items: readonly HeldItem[],
): Promise<HeldDecision> {
  const admitted = new Set<string>();
  if (items.length === 0) return { admitted, takeIn: async () => {} };
  const named = items.filter((i) => !unverifiable(i));
  const sources = [...new Set(named.flatMap((i) => i.sourceIds))].filter((s) => /^[0-9a-f-]{36}$/i.test(s));
  // One read for what its sources are: a message (by its own audience), a run (by the audience it kept), or neither.
  const rows = sources.length
    ? rowsOf<{ id: string; kind: string; audience: string[] | null; run_id: string | null }>(
        await db.execute(sql`select m.id, 'message' as kind, m.audience, m.agent_run_id as run_id
            from ${schema.messages} m where m.org_id = ${orgId}::uuid and m.id = any(${`{${sources.join(",")}}`}::uuid[])
          union all select r.id, 'run' as kind, r.personal_audience as audience, r.id as run_id
            from ${schema.agentRuns} r where r.org_id = ${orgId}::uuid and r.id = any(${`{${sources.join(",")}}`}::uuid[])
              and r.personal_audience is not null`),
      )
    : [];
  // Decided alone: a source is absorbed only when an item made of it is taken in, and the run is marked by the items.
  const sourceDecision = await decideHeld(
    db,
    orgId,
    readerRunId,
    rows.map((r) =>
      r.kind === "message"
        ? { id: r.id, messageId: r.id, audience: r.audience, producerRunId: r.run_id }
        : { id: r.id, producerRunId: r.id },
    ),
  );
  const ok = sourceDecision.admitted;
  const known = new Set(rows.map((r) => r.id));
  // Any other source (an outcome, a file, a run held to nothing) carries no held words.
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
  // What it took in, by where each item came from (fourteenth round): an item naming no source nor place can't be
  // placed, and counts as reached.
  // Fifteenth round: every source it names resolves to a record, or the run counts as reached (`run_reach`); the
  // places it names are read at their top level.
  return {
    admitted,
    async takeIn(ids, options = {}) {
      const wanted = new Set([...ids].filter((id) => admitted.has(id)));
      const taken = items.filter((i) => wanted.has(i.id));
      if (taken.length === 0) return;
      await sourceDecision.takeIn(
        taken.flatMap((i) => i.sourceIds),
        { mark: false },
      );
      if (options.mark !== false) await markItemsRead(db, orgId, readerRunId, taken);
    },
  };
}

/** Marks run `readerRunId` reached for these memory items, shown to it: every source and place they name. */
export async function markItemsRead(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  taken: readonly HeldItem[],
) {
  if (taken.length === 0) return;
  await markReached(db, orgId, readerRunId, {
    refs: taken.flatMap((i) => i.sourceIds),
    channels: taken.flatMap((i) => i.channelIds),
    unknown: taken.some((i) => i.sourceIds.length === 0 && i.channelIds.length === 0),
  });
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
  or exists (select 1 from agent_runs hi_s where hi_s.org_id = ${ci}.org_id and hi_s.id = any(${ci}.source_ids)
      and hi_s.personal_audience is not null)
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

/** A message as a run reads it (`readAsRun`): the columns that decide whether its words are held, and for whom. */
interface RunReadable {
  id: string;
  /** Where it was written: what a personal run reads from outside its own conversation marks it (`markReached`). */
  channelId: string;
  /** Its thread's root; null at the channel's top level. Not loaded: it is placed by its own row. */
  threadId?: string | null;
  body: string;
  meta: Record<string, unknown>;
  audience?: readonly string[] | null;
  agentRunId?: string | null;
  /** Where it was written from (`messages.origin`): a bridge's forward can't be placed. */
  origin?: string | null;
}

/**
 * These messages as run `runId` reads them (ADR 0283 §13), the one way a run gets held words: its own words, what was
 * delivered to it (its trigger, its inbox: it absorbed them as they came), and what `admitHeld` admits (absorbing it)
 * come with their words; any other held message keeps its empty body and blanked meta, or `withheld` stands in. In the
 * reader's transaction.
 */
export async function readAsRun<T extends RunReadable>(
  db: Executor,
  orgId: string,
  runId: string,
  rows: T[],
  /**
   * `unseen`: rows the caller renders without their words (another agent's notice, a neutral line or none): read for
   * the run but never marking it (eighteenth round, R5).
   */
  options: {
    withheld?: (m: T) => T;
    unseen?: (m: T) => boolean;
    /**
     * The caller admits and marks what its messages quote on its own (`quotedSourcesAsRun`), stripping an excerpt it
     * may not show: a message is placed here by where it was written, never by what it quotes (eighteenth round).
     */
    quotesApart?: boolean;
  } = {},
): Promise<T[]> {
  // What it reads from another conversation that not everyone reads (fourteenth and fifteenth rounds): every refusal
  // applies after. A message plainly of its own conversation costs nothing; any other is placed by its own row (its
  // thread, a consultation it relays, a forward from outside).
  // Marked only for what it gets with its words (seventeenth round, R5): a held message withheld from it (an empty
  // stand-in, its author and time alone) marks nothing.
  const facts = knownReader(runId);
  const mark = (shown: readonly T[]) => {
    const read = shown
      .filter((m) => !options.unseen?.(m))
      .filter(
        (m) =>
          m.id !== facts?.triggerMessageId &&
          (m.threadId === undefined ||
            carriesElsewhere(m) ||
            !ownPlace(facts, { channelId: m.channelId, threadRootId: m.threadId })),
      );
    // With its quotes admitted apart, a message that names nothing else elsewhere is placed by where it was written.
    const byPlace = (m: T) =>
      options.quotesApart === true && m.threadId !== undefined && !carriesElsewhere(m, { quotes: false });
    return markReached(db, orgId, runId, {
      refs: read.filter((m) => !byPlace(m)).map((m) => m.id),
      places: read.filter(byPlace).map((m) => ({ channelId: m.channelId, threadRootId: m.threadId ?? null })),
    });
  };
  const held = rows.filter((m) => m.audience);
  if (held.length === 0) {
    await mark(rows);
    return rows;
  }
  const [run] = rowsOf<{ trigger: string; pending: string[]; after: string[]; personal: boolean | string }>(
    await db.execute(sql`select r.trigger_message_id as trigger, r.pending_message_ids as pending,
        r.after_message_ids as after, exists (select 1 from ${schema.agents} a where a.org_id = r.org_id
          and a.id = r.agent_id and a.scope = 'personal') as personal
        from ${schema.agentRuns} r where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`),
  );
  // A workspace agent's run (ADR 0283 §13, twelfth round) reads no held word, delivered to it or not; nothing marks it.
  if (!run || !(run.personal === true || run.personal === "t"))
    return rows.map((m) => (m.audience && options.withheld ? options.withheld(m) : m));
  const delivered = new Set([run.trigger, ...run.pending, ...run.after]);
  // An unseen row is never admitted (nor absorbed): it reaches the model without its words anyway.
  const decide = held.filter((m) => m.agentRunId !== runId && !delivered.has(m.id) && !options.unseen?.(m));
  // What was delivered to it it reads, absorbing what it carries as loaded now: a message extended with held words
  // after it was queued narrows the run as it is read, not only as it was delivered.
  await absorbMessages(
    db,
    orgId,
    runId,
    held.filter((m) => m.agentRunId !== runId && delivered.has(m.id)).map((m) => m.id),
  );
  const admitted = await admitHeld(
    db,
    orgId,
    runId,
    decide.map((m) => ({ id: m.id, messageId: m.id, audience: m.audience, producerRunId: m.agentRunId })),
    { mark: false },
  );
  const open = held.filter((m) => m.agentRunId === runId || delivered.has(m.id) || admitted.has(m.id)).map((m) => m.id);
  const filled = await heldWordsForRun(db, orgId, rows, open);
  const opened = new Set(open);
  await mark(rows.filter((m) => !m.audience || opened.has(m.id)));
  return filled.map((m) => (m.audience && !opened.has(m.id) && options.withheld ? options.withheld(m) : m));
}

/**
 * Whether a message's meta names another conversation or the outside (a consultation it relays, origins, a forward, a
 * quote): placed by its own row (`run_reach`).
 */
const carriesElsewhere = (
  m: { meta: Record<string, unknown> | null | undefined; origin?: string | null },
  options: { quotes?: boolean } = {},
) => {
  const meta = m.meta;
  if (!meta) return false;
  const refs = (meta.notice as { refs?: Record<string, unknown> } | undefined)?.refs;
  return (
    "consultation" in meta ||
    "origins" in meta ||
    (options.quotes !== false && ("replyTo" in meta || "quotes" in meta)) ||
    Boolean(refs && "consultationId" in refs) ||
    // A forward from a chat outside our apps; a reply the web informed is placed like any other (sixteenth round).
    (meta.readOutside === true && (m.origin === undefined || m.origin === "surface"))
  );
};

/** One message by id as run `runId` reads it (`readAsRun`), or null. */
export async function runMessage(db: Executor, orgId: string, runId: string, messageId: string) {
  const { getMessage } = await import("../messages");
  const m = await getMessage(db, orgId, messageId);
  if (!m) return null;
  const [read] = await readAsRun(db, orgId, runId, [m]);
  return read ?? null;
}

/** `rows` with the held words of those `admitHeld` admitted (`admitted`) put back: the rest keep their empty body. */
export const fillAdmitted = <T extends { id: string; body: string; meta: Record<string, unknown> | null }>(
  db: Executor,
  orgId: string,
  admitted: ReadonlySet<string>,
  rows: T[],
) =>
  heldWordsForRun(
    db,
    orgId,
    rows,
    rows.filter((r) => admitted.has(r.id)).map((r) => r.id),
  );

// ── Files (ADR 0283 §13, fifteenth round: one producer predicate for ranking and admission) ─────────────────────────

/**
 * `admitFile` for the head of a live file as it was read (ADR 0283 §13, fifteenth round): the producers of exactly what
 * the reader renders (its versions, the changes up to `seq`, the compacted ones), admitted after the read, so a change
 * written between the access check and the read is decided too. Marks the run for the file when it may read it.
 */
export async function admitLiveHead(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  artifactId: string,
  seq: number,
) {
  const producers = rowsOf<{ run_id: string }>(
    await db.execute(sql`select v.run_id from artifact_versions v where v.artifact_id = ${artifactId}::uuid
        and v.run_id is not null
      union select u.run_id from live_doc_updates u where u.artifact_id = ${artifactId}::uuid and u.run_id is not null
        and u.seq <= ${seq}
      union select unnest(d.folded_run_ids) from live_docs d where d.artifact_id = ${artifactId}::uuid
      union select a.run_id from live_assets a where a.artifact_id = ${artifactId}::uuid and a.run_id is not null`),
  ).map((r) => r.run_id);
  // Only a producer that reached something holds a file (`fileHeldFromSql`, R4): an unreached one's change is a
  // workspace agent's.
  const others = [...new Set(producers)].filter((id) => id !== readerRunId);
  const reached =
    others.length === 0
      ? []
      : rowsOf<{ id: string }>(
          await db.execute(sql`select r.id from agent_runs r where r.personal_reached
            and r.id = any(${`{${others.join(",")}}`}::uuid[])`),
        ).map((r) => r.id);
  const decision = await decideHeld(
    db,
    orgId,
    readerRunId,
    reached.map((id) => ({ id, producerRunId: id })),
  );
  const ok = reached.every((id) => decision.admitted.has(id));
  // A refused head takes nothing in (R5): only a head it reads absorbs its producers and marks it.
  if (!ok) return false;
  await decision.takeIn(reached, { mark: false });
  await markReached(db, orgId, readerRunId, { artifacts: [artifactId] });
  return true;
}

/**
 * The runs that produced file `artifactId` (its id as SQL): its versions, its live document's changes, the ones a
 * compaction folded or a copy carried (`live_docs.folded_run_ids`), and the runs that stored its pictures, fonts and
 * screens (`live_assets`).
 */
export const fileProducersSql = (artifactId: SQL) => sql`(select fp_v.run_id from artifact_versions fp_v
    where fp_v.artifact_id = ${artifactId} and fp_v.run_id is not null
  union select fp_u.run_id from live_doc_updates fp_u where fp_u.artifact_id = ${artifactId} and fp_u.run_id is not null
  union select unnest(fp_d.folded_run_ids) from live_docs fp_d where fp_d.artifact_id = ${artifactId}
  union select fp_a.run_id from live_assets fp_a where fp_a.artifact_id = ${artifactId} and fp_a.run_id is not null)`;

/**
 * The one rule for a file a held run wrote into (ADR 0283 §13): a producing run (`fileProducersSql`, other than
 * `selfRunId`, whose words are its own) that reached something private (`personal_reached`) holds the file to the
 * audience it kept (none kept holds no one); an unreached run's file is a workspace agent's (R4). True when such a
 * producer's audience leaves out one of the readers: `readers` a list of people, null for a reader that keeps no
 * audience (no run, a workspace agent's: every held file), or `{ user }` one person as SQL (a column), or
 * `{ among }` a subquery of `user_id` (everyone who reads a place). An empty list (a run that keeps nobody) is held from
 * every held file too (twenty-third round): `'{}' <@` anything would admit them all.
 */
export const fileHeldFromSql = (
  artifactId: SQL,
  readers: readonly string[] | null | { user: SQL } | { among: SQL },
  selfRunId: string | null = null,
) => {
  const outside =
    readers === null || (Array.isArray(readers) && readers.length === 0)
      ? sql``
      : "user" in readers
        ? sql`and not (${readers.user} = any(coalesce(fh_r.personal_audience, '{}'::text[])))`
        : "among" in readers
          ? sql`and exists (select 1 from ${readers.among} fh_x
              where not (fh_x.user_id = any(coalesce(fh_r.personal_audience, '{}'::text[]))))`
          : sql`and not (${`{${readers.join(",")}}`}::text[] <@ coalesce(fh_r.personal_audience, '{}'::text[]))`;
  return sql`exists (select 1 from agent_runs fh_r where fh_r.personal_reached
    and fh_r.id in ${fileProducersSql(artifactId)}
    ${selfRunId ? sql`and fh_r.id <> ${selfRunId}::uuid` : sql``} ${outside})`;
};

/**
 * Whom a held file must hold for run `readerRunId` to read it: the audience the run keeps (twenty-second round, as
 * `decideHeld` admits words), someone who left a place since included; before it took one, who reads where its answer
 * goes. Null for a reader that keeps no audience (no run, a workspace agent's run).
 */
export async function fileReadersOfRun(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
): Promise<string[] | null> {
  if (!readerRunId || !(await holdsAudience(db, orgId, readerRunId))) return null;
  return (
    (await storedAudience(db, orgId, readerRunId)) ??
    audienceOfAnchors(db, orgId, await anchorsOfRun(db, orgId, readerRunId))
  );
}

/** Whether person `userId` is outside the audience of a reached run that produced file `artifactId`. */
export async function fileHeldFromPerson(db: Executor, userId: string, artifactId: string) {
  const [row] = rowsOf<{ held: boolean | string }>(
    await db.execute(sql`select ${fileHeldFromSql(sql`${artifactId}::uuid`, [userId])} as held`),
  );
  return row?.held === true || row?.held === "t";
}

/** Whether a reached run produced file `artifactId`: its bytes go nowhere that keeps no audience. */
export async function fileHasHeldProducer(db: Executor, artifactId: string) {
  return (await reachedProducersOf(db, [artifactId])).length > 0;
}

/**
 * The reached runs that produced these files (`fileHeldFromSql`'s producers): what a copy or a derivative of them
 * carries (R2), as `live_docs.folded_run_ids` of the copy.
 */
export async function reachedProducersOf(db: Executor, artifactIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(artifactIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length === 0) return [];
  return rowsOf<{ id: string }>(
    await db.execute(sql`select distinct r.id from agent_runs r, unnest(${`{${ids.join(",")}}`}::uuid[]) f(id)
      where r.personal_reached and r.id in ${fileProducersSql(sql`f.id`)} order by r.id`),
  ).map((r) => r.id);
}

/**
 * Of `artifactIds`, the ones run `readerRunId` may read (`fileHeldFromSql`), with no side effect: what a check before
 * authorization finishes asks (F11). `admitFiles` is the door that also absorbs and marks.
 */
export async function filesAdmissible(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  artifactIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(artifactIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length === 0) return new Set();
  const readers = await fileReadersOfRun(db, orgId, readerRunId);
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select f.id from unnest(${`{${ids.join(",")}}`}::uuid[]) f(id)
      where not ${fileHeldFromSql(sql`f.id`, readers, readerRunId)}`),
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * The one door to files for every agent's run, personal or shared (ADR 0283 §13, R1): of `artifactIds`, the ones run
 * `readerRunId` may read, title and excerpt included, by the same predicate listings rank with (`fileHeldFromSql`).
 * Call it after the reader's own authorization: what it returns, the run absorbs (the reached producers' audience and
 * reach, and what producers carrying other conversations' sources hold) and is marked reached by (`markReached`, the
 * file by where it lives). Nothing it withholds marks the run.
 */
export async function admitFiles(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  artifactIds: readonly string[],
  options: { mark?: boolean } = {},
): Promise<Set<string>> {
  const seen = await filesAdmissible(db, orgId, readerRunId, artifactIds);
  if (!readerRunId || seen.size === 0) return seen;
  const list = `{${[...seen].join(",")}}`;
  const more = runCarriesMoreSql(sql.raw("r"));
  const carrying = rowsOf<{ id: string }>(
    await db.execute(sql`select distinct r.id from agent_runs r, unnest(${list}::uuid[]) f(id)
      where r.id in ${fileProducersSql(sql`f.id`)} and r.id <> ${readerRunId}::uuid
        and (r.personal_reached or ${more})`),
  ).map((r) => r.id);
  await absorbRuns(db, orgId, readerRunId, carrying);
  // A listing that returns fewer than it admits marks what it returns (`admitAndMark`, `{ mark: false }` here).
  if (options.mark !== false) await markReached(db, orgId, readerRunId, { artifacts: [...seen] });
  return seen;
}

/** The audiences of the reached runs that produced file `artifactId`, one per run (none kept: empty): who may see it. */
export async function heldFileAudiences(db: Executor, artifactId: string): Promise<string[][]> {
  if (!/^[0-9a-f-]{36}$/i.test(artifactId)) return [];
  return rowsOf<{ audience: string[] }>(
    await db.execute(sql`select coalesce(r.personal_audience, '{}'::text[]) as audience from agent_runs r
      where r.personal_reached and r.id in ${fileProducersSql(sql`${artifactId}::uuid`)}`),
  ).map((r) => r.audience);
}

/** `admitFiles` for one file. */
export async function admitFile(db: Executor, orgId: string, readerRunId: string | null, artifactId: string) {
  return (await admitFiles(db, orgId, readerRunId, [artifactId])).has(artifactId);
}

/**
 * A record a model-facing reader is about to return (ADR 0283 §13, fifteenth round, R1): its held words as `admitHeld`
 * decides on them, where it lives, and what it was made from.
 */
export interface ReadRecord {
  /** The caller's key for it, unique among the records of one call. */
  id: string;
  /** The message it is, or came from. */
  messageId?: string | null;
  /** The audience stored with it. */
  audience?: readonly string[] | null;
  /** The run that produced it: its kept audience holds it too. */
  producerRunId?: string | null;
  /** It carries other conversations' sources (a relay, origins). */
  carriesOrigins?: boolean;
  /** Where it lives: a channel, and its thread's root (null or absent: the channel's top level). */
  channelId?: string | null;
  threadRootId?: string | null;
  /** Records it was made from or names: messages, runs, files, approvals, outcomes, consultations. */
  refs?: readonly (string | null | undefined)[];
  /** Files it is (or shows): placed by their place, sharing and producers. */
  artifactIds?: readonly (string | null | undefined)[];
  /** Its reader can't say where it came from: counts as reached. */
  unknown?: boolean;
  /** Every member of the workspace reads it (a task or a page for everyone): it reaches nothing. */
  everyone?: boolean;
  /** A consultation whose question it is (nineteenth round): placed where asked, by its asker's reach then. */
  questionOf?: string | null;
}

/**
 * Marks run `readerRunId` reached for these records, returned to it (R1): each by where it lives and what it names;
 * a record that names nothing at all can't be placed (fail closed). For readers that decide admission elsewhere.
 */
export async function markRead(db: Executor, orgId: string, readerRunId: string | null, read: readonly ReadRecord[]) {
  let records = read;
  records = records.filter((r) => !r.everyone || r.unknown);
  if (!readerRunId || records.length === 0) return;
  await markReached(db, orgId, readerRunId, {
    places: records.flatMap((r) =>
      r.channelId ? [{ channelId: r.channelId, threadRootId: r.threadRootId ?? null }] : [],
    ),
    refs: records.flatMap((r) => [
      r.messageId,
      r.producerRunId === readerRunId ? null : r.producerRunId,
      ...(r.refs ?? []),
    ]),
    artifacts: records.flatMap((r) => r.artifactIds ?? []),
    questions: records.flatMap((r) => (r.questionOf ? [r.questionOf] : [])),
    unknown: records.some(
      (r) =>
        r.unknown === true ||
        (!r.channelId &&
          !r.messageId &&
          !r.producerRunId &&
          !r.refs?.length &&
          !r.artifactIds?.length &&
          !r.questionOf),
    ),
  });
}

/**
 * The one door for a model-facing reader's records (ADR 0283 §13, fifteenth round, R1): of `items`, in order and at
 * most `limit`, those run `readerRunId` may get, admitted by producer and audience (`admitHeld`, absorbing what they
 * carry), and the run marked reached (`markRead`) for exactly those it returns, after admission: a record withheld or
 * cut by the limit marks nothing. `readerRunId` null: a reader that keeps no audience, which gets no held record.
 * Call it in the reader's transaction, on the records it is about to return, after its own access check.
 */
export async function admitAndMark<T>(
  db: Executor,
  orgId: string,
  readerRunId: string | null,
  items: readonly T[],
  recordOf: (item: T) => ReadRecord,
  options: { limit?: number } = {},
): Promise<T[]> {
  if (items.length === 0) return [];
  const records = items.map(recordOf);
  const decision = await decideHeld(db, orgId, readerRunId, records);
  const returned: T[] = [];
  const marked: ReadRecord[] = [];
  records.forEach((r, i) => {
    if (!decision.admitted.has(r.id) || (options.limit !== undefined && returned.length >= options.limit)) return;
    returned.push(items[i] as T);
    marked.push(r);
  });
  // Only what it returns is absorbed and marks the run (R5): a record cut by the limit takes nothing in.
  await decision.takeIn(
    marked.map((r) => r.id),
    { mark: false },
  );
  await markRead(db, orgId, readerRunId, marked);
  return returned;
}

/**
 * A run's own held messages (written by it, or for it: a `say_now` line, a follow-up it set), their words read back for
 * that run alone (thirty-third round, R14): every other row as it is.
 */
export async function ownWordsForRun<
  T extends { id: string; body: string; meta: Record<string, unknown> | null; agentRunId?: string | null },
>(db: Executor, orgId: string, runId: string, rows: T[]): Promise<T[]> {
  const own = rows.filter((r) => runOfHeld(r) === runId).map((r) => r.id);
  return own.length ? heldWordsForRun(db, orgId, rows, own) : rows;
}
