import { type Executor, rowsOf, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { PersonalAudienceChangedError } from "./posting";
import { audienceOfAnchors, lockAudience, storedAudience } from "./reach";

/*
 * The one place every write of words held to an audience passes (ADR 0283 §5, §13). A run is held when it kept an
 * audience (`agent_runs.personal_audience`: a personal agent's, taken before it read its context, or any run that took
 * in a personal agent's words); a relayed answer carries its own. Whatever such a run writes, or a relay delivers,
 * goes only where every reader is in that audience, checked under the workspace's audience lock in the transaction
 * that writes it. The check leaves a transaction-local mark the `personal_audience_gate` trigger requires, so a write
 * that skipped it fails in the database.
 */

/** Marks this transaction as having checked `key` (`channel:<id>`, `file:<id>`), for the gate trigger. */
export async function markAudienceChecked(tx: Executor, key: string) {
  await tx.execute(sql`select set_config('agentes.audience_checked',
    coalesce(current_setting('agentes.audience_checked', true), '') || ${`|${key}`}, true)`);
}

/** The people of `bound` and `also` both, or whichever is given; null with neither. */
const both = (bound: readonly string[] | null, also: readonly string[] | null | undefined) => {
  if (!bound) return also ? [...also] : null;
  if (!also) return [...bound];
  const set = new Set(also);
  return bound.filter((id) => set.has(id));
};

/**
 * Checks a message about to be written in `channelId` (ADR 0283 §5): written by `runId`, or carrying words held to
 * `audience` (a relayed answer). Null for a message held to nothing. Else, under the audience lock, every person who
 * may read `channelId` must be in the bound, and the transaction is marked for the gate trigger. What comes back is
 * stored with the message (`messages.audience`): who its words are for, the readers checked where people read it, or
 * the bound itself in an agents' DM, which no person reads, so a run that reads it there keeps exactly that. Refused
 * with `PersonalAudienceChangedError`.
 */
export async function gateMessage(
  tx: Executor,
  input: { orgId: string; channelId: string; runId?: string | null; audience?: readonly string[] | null },
): Promise<string[] | null> {
  const kept = input.runId ? await storedAudience(tx, input.orgId, input.runId) : null;
  const bound = both(kept, input.audience);
  if (!bound) return null;
  await lockAudience(tx, input.orgId);
  const [here] = await tx
    .select({ kind: schema.channels.kind, dmKey: schema.channels.dmKey })
    .from(schema.channels)
    .where(sql`${schema.channels.orgId} = ${input.orgId}::uuid and ${schema.channels.id} = ${input.channelId}::uuid`);
  const agentsOnly = Boolean(here && isAgentOnlyDm(here));
  const readers = here && !agentsOnly ? await audienceOfAnchors(tx, input.orgId, [input.channelId]) : [];
  const allowed = new Set(bound);
  if (!readers.every((id) => allowed.has(id))) throw new PersonalAudienceChangedError();
  await markAudienceChecked(tx, `channel:${input.channelId}`);
  return agentsOnly ? bound : readers;
}

/** Whether `tx` is a transaction already (a nested call keeps its locks until the outer one ends). */
export const inTransaction = (tx: Executor) => "rollback" in (tx as object);

/**
 * Takes the audience lock when what `runId` writes is held to an audience (ADR 0283 §5): the first statement of a
 * transaction that locks rows and then writes the run's words, so the gate's own lock never comes after a row lock.
 */
export async function audienceFirst(tx: Executor, runId: string) {
  const [row] = rowsOf<{ org_id: string; held: boolean | string }>(
    await tx.execute(
      sql`select org_id, personal_audience is not null as held from agent_runs where id = ${runId}::uuid`,
    ),
  );
  if (row && (row.held === true || row.held === "t")) await lockAudience(tx, row.org_id);
}
