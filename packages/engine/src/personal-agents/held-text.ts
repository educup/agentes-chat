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
  const id =
    said?.runId ?? (notice?.kind === "follow_up" && !notice.refs?.wake ? notice.refs?.runId : undefined) ?? null;
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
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
  const byRun = rows.flatMap((m) => {
    const run = runOfHeld(m);
    return run ? [{ id: m.id, run }] : [];
  });
  if (byRun.length === 0) return new Set();
  const runs = [...new Set(byRun.map((x) => x.run))];
  const unreached = new Set(
    rowsOf<{ id: string }>(
      await db.execute(sql`select r.id from agent_runs r where r.org_id = ${orgId}::uuid
        and r.id = any(${`{${runs.join(",")}}`}::uuid[]) and r.personal_audience is not null and not r.personal_reached`),
    ).map((r) => r.id),
  );
  const candidates = byRun.filter((x) => unreached.has(x.run)).map((x) => x.id);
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

/**
 * A held card's state, kept for the readers it was checked for alone (thirty-third round): set under `key` in its held
 * meta, for a card whose conversation now has readers outside its stored audience, where rewriting the row would be
 * refused (`personal_audience_gate`). Only those readers' views fill it (`heldWordsForPeople`); the row keeps what it
 * had. False: no held words for it.
 */
export async function setHeldCardMeta(db: Executor, orgId: string, messageId: string, key: string, value: unknown) {
  const rows = rowsOf<{ message_id: string }>(
    await db.execute(sql`update message_held_text
      set meta = jsonb_set(coalesce(meta, '{}'::jsonb), ${`{${key}}`}::text[], ${JSON.stringify(value)}::jsonb),
        updated_at = now()
      where org_id = ${orgId}::uuid and message_id = ${messageId}::uuid
      returning message_id`),
  );
  return rows.length > 0;
}

/**
 * Whether a held message's conversation now has a reader outside the audience it was checked for (someone joined):
 * then its row can't be rewritten (`personal_audience_gate`, which reads readers the same way), and what changes on it
 * is for those it was checked for alone. An agents' DM has no person reading it. Not held: false.
 */
export async function heldCardOutgrown(db: Executor, orgId: string, messageId: string) {
  const [row] = rowsOf<{ wider: boolean | string }>(
    await db.execute(sql`select exists (
        select 1 from messages m join channels c on c.id = m.channel_id and c.org_id = m.org_id
        where m.org_id = ${orgId}::uuid and m.id = ${messageId}::uuid and m.audience is not null
          and not (c.kind = 'dm' and c.dm_key is not null and position('u:' in c.dm_key) = 0)
          and exists (select 1 from personal_channel_readers(m.org_id, m.channel_id) r where not (r = any(m.audience)))
      ) as wider`),
  );
  return row?.wider === true || row?.wider === "t";
}
