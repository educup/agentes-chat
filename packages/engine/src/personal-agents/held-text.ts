import { type Executor, rowsOf, sql } from "@agenteschat/db";

/*
 * The only module that reads `message_held_text` (ADR 0283 §5, §13): the words of a message held to an audience, kept
 * out of `messages` so every reader gets an empty body and blanked meta by default. Two kinds of reader may have them:
 * - people who read the message's conversation (`heldWordsForPeople`, from the people serializers: `listMessages`,
 *   the live event): a delivered message follows the conversation's history for people;
 * - a run, through `personal-agents/admit.ts` only (`heldWordsForRun`): what `admitHeld` let it read, what was
 *   delivered to it, and its own words.
 * `personal-audience-readers.test.ts` keeps it so.
 */

/** A message as these readers fill it: its id, body and meta, and whether its words are held. */
interface Fillable {
  id: string;
  body: string;
  meta: Record<string, unknown> | null;
  audience?: readonly string[] | null;
  agentRunId?: string | null;
}

async function load(db: Executor, orgId: string, ids: readonly string[]) {
  const wanted = [...new Set(ids)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (wanted.length === 0) return new Map<string, { body: string; meta: Record<string, unknown> }>();
  const rows = rowsOf<{ message_id: string; body: string; meta: Record<string, unknown> | string }>(
    await db.execute(sql`select h.message_id, h.body, h.meta from message_held_text h
      where h.org_id = ${orgId}::uuid and h.message_id = any(${`{${wanted.join(",")}}`}::uuid[])`),
  );
  return new Map(
    rows.map((r) => [r.message_id, { body: r.body, meta: typeof r.meta === "string" ? JSON.parse(r.meta) : r.meta }]),
  );
}

/** `rows` with the held words of `ids` put back (the rest as they are). */
async function fill<T extends Fillable>(db: Executor, orgId: string, rows: T[], ids: readonly string[]): Promise<T[]> {
  const held = await load(db, orgId, ids);
  if (held.size === 0) return rows;
  return rows.map((m) => {
    const words = held.get(m.id);
    return words ? { ...m, body: words.body, meta: words.meta } : m;
  });
}

/**
 * For people who read these messages' conversation (the caller checked): their held words, as the conversation shows
 * them. With `viewerId`, only to someone the message was checked for (its stored audience), or for an unreached run's
 * message, as a workspace agent's (R4); every other held message is left out of what they get (thirty-first round: a
 * later joiner reads nothing a reached run absorbed). Without one, the caller filters by the audience itself (a live
 * frame).
 */
/**
 * The run whose own words a message is (thirty-fifth round, R17): the one that wrote it, a `say_now` line's run, or the
 * run that set a follow-up line. A notice written for a run (an answer relayed to it, a result) is other words held for
 * it, never its own: null.
 */
export function runOfHeld(m: { agentRunId?: string | null; meta: Record<string, unknown> | null }): string | null {
  if (m.agentRunId) return m.agentRunId;
  const notice = m.meta?.notice as { kind?: unknown; refs?: { runId?: unknown; wake?: unknown } } | undefined;
  const said = m.meta?.sayNow as { runId?: unknown } | undefined;
  // A message naming exactly one run whose words it is (`producerRunIds`: a routine's report, forty-fifth round, R4 parity
  // with a workspace agent's report); several runs' words are no one run's own.
  const producers = Array.isArray(m.meta?.producerRunIds) ? (m.meta?.producerRunIds as unknown[]) : [];
  const id =
    said?.runId ??
    (notice?.kind === "follow_up" && !notice.refs?.wake ? notice.refs?.runId : undefined) ??
    (producers.length === 1 ? producers[0] : undefined) ??
    null;
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** Every run a message names as producing its words (`producerRunIds`), well-formed ids only. */
function producersOfHeld(m: { meta: Record<string, unknown> | null }): string[] {
  const ids = Array.isArray(m.meta?.producerRunIds) ? (m.meta?.producerRunIds as unknown[]) : [];
  // One malformed id and none counts (forty-ninth round): it stays held.
  const good = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
  return ids.every(good) ? [...new Set(ids)] : [];
}

/**
 * Of these held messages, those a person who reads their conversation now reads as a workspace agent's (R4): a
 * personal agent's run's own words (`runOfHeld`) while that run keeps an audience and reached nothing, and the message
 * itself carries no reach (`run_provenance_of`: words it relays from elsewhere). Every other held message is for
 * who it was checked for alone (thirty-fifth round, R17; phase 4's carried-reach check adopted).
 */
export async function openToChannel(
  db: Executor,
  orgId: string,
  rows: readonly { id: string; agentRunId?: string | null; meta: Record<string, unknown> | null }[],
): Promise<Set<string>> {
  // Its own run, or every run of a day post several of one agent's runs wrote (`producerRunIds`, forty-seventh round).
  const byRun = rows.flatMap((m) => {
    const run = runOfHeld(m);
    const many = run ? [run] : producersOfHeld(m);
    return many.length > 0 ? [{ id: m.id, runs: many }] : [];
  });
  if (byRun.length === 0) return new Set();
  const runs = [...new Set(byRun.flatMap((x) => x.runs))];
  const unreached = new Map(
    rowsOf<{ id: string; agent_id: string }>(
      await db.execute(sql`select r.id, r.agent_id from agent_runs r where r.org_id = ${orgId}::uuid
        and r.id = any(${`{${runs.join(",")}}`}::uuid[]) and r.personal_audience is not null and not r.personal_reached`),
    ).map((r) => [r.id, r.agent_id] as const),
  );
  // Open only when every run behind it is unreached, and all are one agent's.
  const candidates = byRun
    .filter((x) => x.runs.every((r) => unreached.has(r)) && new Set(x.runs.map((r) => unreached.get(r))).size === 1)
    .map((x) => x.id);
  if (candidates.length === 0) return new Set();
  const carries = new Set(
    rowsOf<{ id: string }>(
      await db.execute(sql`select m.id from messages m where m.org_id = ${orgId}::uuid
        and m.id = any(${`{${candidates.join(",")}}`}::uuid[]) and (run_provenance_of(m)->>'reached')::boolean is true`),
    ).map((r) => r.id),
  );
  return new Set(candidates.filter((id) => !carries.has(id)));
}

export async function heldWordsForPeople<T extends Fillable>(
  db: Executor,
  orgId: string,
  rows: T[],
  viewerId: string | null = null,
): Promise<T[]> {
  const held = rows.filter((m) => m.audience);
  if (viewerId === null)
    return fill(
      db,
      orgId,
      rows,
      held.map((m) => m.id),
    );
  const open = await openToChannel(
    db,
    orgId,
    held.filter((m) => !m.audience?.includes(viewerId)),
  );
  const theirs = (m: T) => !m.audience || m.audience.includes(viewerId) || open.has(m.id);
  const shown = rows.filter(theirs);
  return fill(
    db,
    orgId,
    shown,
    shown.filter((m) => m.audience).map((m) => m.id),
  );
}

/** For a run, only through `admit.ts`: the held words of `ids`, which the caller decided it may read. */
export const heldWordsForRun = <T extends Fillable>(db: Executor, orgId: string, rows: T[], ids: readonly string[]) =>
  fill(db, orgId, rows, ids);

/**
 * A card a tool wrote for its own run (a device wait's, `device-waits.ts`): the held value of its meta under `key`, read
 * only to update that card, and by its run's own wait (ADR 0283, twenty-second round). The update goes through the row
 * (`jsonb_set` on `messages.meta`), which the gate keeps out of band again.
 */
/** The meta a held message keeps out of band, as it was written; null when none is held for it. */
export async function heldMetaOf(db: Executor, orgId: string, messageId: string) {
  return (await load(db, orgId, [messageId])).get(messageId)?.meta ?? null;
}

export async function ownCardMeta(db: Executor, orgId: string, messageId: string, key: string) {
  const held = await load(db, orgId, [messageId]);
  return held.get(messageId)?.meta?.[key];
}
