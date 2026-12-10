import { type Database, type Executor, schema, sql } from "@agenteschat/db";

/*
 * ADR 0283 §13, thirty-fifth round (R16): the ONE way an interactive card's state changes on its message. A card a
 * reached personal run wrote is held to the readers it was checked for; when someone joined its conversation since, its
 * row can't take new words (`personal_audience_gate`), but its state still changes: the gate lets an update through
 * whose whole meta is allowlisted (`held_meta_redacted`), and merges it into the held words (core, thirty-fifth round).
 * `setCardState` writes the card's whole value first; only when the gate refuses that (the conversation outgrew the
 * card) does it write the allowlisted part alone, so the free text the card already holds stays and nothing new is
 * shown to anyone. Both in a savepoint of the caller's transaction, atomic with the action the state records.
 * The live projection of these cards' events is `channelActivityForViewers` (activity.ts, `CARD_EVENTS`).
 */

/** Card kinds whose state lives in their message's meta under this key, written only through `setCardState`. */
export const CARD_STATE_KEYS = ["deviceWait", "browserHandoff"] as const;
export type CardStateKey = (typeof CARD_STATE_KEYS)[number];

/** Whether `error` is the gate refusing a held message's new words (`personal_agent.audience_changed`). */
function gateRefused(error: unknown): boolean {
  for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const text = `${(e as { message?: unknown }).message ?? ""} ${(e as { code?: unknown }).code ?? ""}`;
    if (text.includes("personal_agent.audience_changed")) return true;
  }
  return false;
}

/**
 * Sets `meta[key]` of card `messageId` to `value`. A held card whose conversation now has someone outside its
 * readers keeps `value`'s allowlisted part only (its state), merged into its held words; the rest of the row is left
 * as it was. Returns which it did: "whole", "state", or null when there is no such message.
 */
export async function setCardState(
  db: Executor,
  at: { orgId: string; messageId: string },
  key: CardStateKey,
  value: Record<string, unknown>,
): Promise<"whole" | "state" | null> {
  const json = JSON.stringify(value);
  const where = sql`${schema.messages.orgId} = ${at.orgId}::uuid and ${schema.messages.id} = ${at.messageId}::uuid`;
  try {
    const whole = await (db as Database).transaction(async (sp) =>
      sp.execute(sql`update ${schema.messages}
        set meta = jsonb_set(coalesce(${schema.messages.meta}, '{}'::jsonb), ${`{${key}}`}::text[], ${json}::jsonb)
        where ${where} returning ${schema.messages.id}`),
    );
    return rowCount(whole) > 0 ? "whole" : null;
  } catch (error) {
    if (!gateRefused(error)) throw error;
  }
  const state = await db.execute(sql`update ${schema.messages}
    set meta = coalesce(${schema.messages.meta}, '{}'::jsonb)
      || coalesce(held_meta_redacted(jsonb_build_object(${key}::text, ${json}::jsonb)), '{}'::jsonb)
    where ${where} and ${schema.messages.audience} is not null returning ${schema.messages.id}`);
  return rowCount(state) > 0 ? "state" : null;
}

function rowCount(result: unknown) {
  const r = result as { rows?: unknown[]; length?: number };
  return Array.isArray(r) ? r.length : (r.rows?.length ?? 0);
}
