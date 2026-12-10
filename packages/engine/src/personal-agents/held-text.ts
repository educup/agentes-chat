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
 * them.
 */
export const heldWordsForPeople = <T extends Fillable>(db: Executor, orgId: string, rows: T[]) =>
  fill(
    db,
    orgId,
    rows,
    rows.filter((m) => m.audience).map((m) => m.id),
  );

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
