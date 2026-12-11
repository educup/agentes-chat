import { type Executor, schema, sql } from "@agenteschat/db";

/*
 * ADR 0283 §13, thirty-fifth round (R16): the ONE way an interactive card's state changes on its message. A card a
 * reached personal run wrote is held to the readers it was checked for; an update that leaves its place and body as they
 * were needs no reader check (`personal_audience_gate`, thirty-fifth round), so whatever its new meta carries is held to
 * that bound too, out of band, even after someone joined its conversation: nobody new reads it. In the caller's
 * transaction, atomic with the action the state records. The live projection of these cards' events is
 * `channelActivityForViewers` (activity.ts, `CARD_EVENTS`).
 */

/** Card kinds whose state lives in their message's meta under this key, written only through `setCardState`. */
export const CARD_STATE_KEYS = ["deviceWait", "browserHandoff"] as const;
export type CardStateKey = (typeof CARD_STATE_KEYS)[number];

/**
 * Sets `meta[key]` of card `messageId` to `value`; a held card keeps `value`'s words held to the readers it was checked
 * for (the gate). Returns "whole", or null when there is no such message.
 */
export async function setCardState(
  db: Executor,
  at: { orgId: string; messageId: string },
  key: CardStateKey,
  value: Record<string, unknown>,
): Promise<"whole" | null> {
  const json = JSON.stringify(value);
  const where = sql`${schema.messages.orgId} = ${at.orgId}::uuid and ${schema.messages.id} = ${at.messageId}::uuid`;
  const whole = await db.execute(sql`update ${schema.messages}
    set meta = jsonb_set(coalesce(${schema.messages.meta}, '{}'::jsonb), ${`{${key}}`}::text[], ${json}::jsonb)
    where ${where} returning ${schema.messages.id}`);
  return rowCount(whole) > 0 ? "whole" : null;
}

function rowCount(result: unknown) {
  const r = result as { rows?: unknown[]; length?: number };
  return Array.isArray(r) ? r.length : (r.rows?.length ?? 0);
}
