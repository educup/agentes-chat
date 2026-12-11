import type { Executor } from "@agenteschat/db";
import { openPersonAgentDm } from "../dms";
import { personalOwnerOf } from "./reach";

/*
 * ADR 0283 §13, thirty-seventh round: where an answer to a held card, or a held poll's result, goes when its own
 * conversation now has someone outside the readers it was checked for. There the gate refuses it (they would read it),
 * and a held card's answer must still reach the personal agent that asked. Its owner's DM with it is the one
 * conversation whose readers are proven: its owner alone, among those readers. Nowhere else.
 */

/**
 * The owner's DM with personal agent `agentId`, when its owner is among `readers` (null: none checked, the run's own
 * audience decides at the gate). Null: no such place (not a personal agent, an owner outside those readers).
 */
export async function heldAnswerPlace(
  db: Executor,
  orgId: string,
  agentId: string,
  readers: readonly string[] | null,
): Promise<{ channelId: string; owner: string } | null> {
  const personal = await personalOwnerOf(db, orgId, agentId);
  const owner = personal?.owner;
  if (!owner || (readers && !readers.includes(owner))) return null;
  const dm = await openPersonAgentDm(db, orgId, owner, agentId);
  return { channelId: dm.id, owner };
}

/** Whether `error` is the gate refusing a held write where more people read now (`personal_agent.audience_changed`). */
export function audienceChanged(error: unknown): boolean {
  for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const text = `${(e as { message?: unknown }).message ?? ""} ${(e as { code?: unknown }).code ?? ""}`;
    if (text.includes("personal_agent.audience_changed") || text.includes("Who reads here changed")) return true;
  }
  return false;
}
