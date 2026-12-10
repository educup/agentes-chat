import type { Executor } from "@agenteschat/db";
import { absorb } from "./provenance";
import { markReached, storedAudience } from "./reach";

/**
 * A connected app's or a mailbox's answer taken in by the run before anything is made from it (ADR 0283 R3, twenty-first
 * round): a Drive file saved from it, its audio transcribed. As the gateway takes in every answer of an app (`run`),
 * only earlier: its owner's (`owner`) holds the run to them and reaches it; with no owner it reaches the run, readers
 * unknown. Whatever is then written is written by a run already holding that audience (a held file, kept apart).
 * False: the run's audience can't receive it (its owner isn't in it, or no owner is known), so nothing is made of it.
 */
export async function admitAppResult(
  db: Executor,
  ctx: { orgId: string; runId?: string | null },
  owner: string | null,
): Promise<boolean> {
  if (!ctx.runId) return true;
  if (owner) await absorb(db, ctx.orgId, ctx.runId, { audience: [owner], reached: true });
  else await markReached(db, ctx.orgId, ctx.runId, { unknown: true });
  const kept = await storedAudience(db, ctx.orgId, ctx.runId);
  return kept === null || (owner !== null && kept.includes(owner));
}

/** What the model is told when an app's answer can't be kept where its run answers (`admitAppResult`). */
export const APP_RESULT_WITHHELD =
  "This answer can't be kept or opened here: the people who read where you answer aren't all ones who may read it. Nothing was saved.";
