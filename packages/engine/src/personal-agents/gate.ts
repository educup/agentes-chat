import { type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { fileReadersSql } from "./files";
import { PersonalAudienceChangedError } from "./posting";
import { anchorReadersSql, audienceOfAnchors, lockAudience, storedAudience } from "./reach";

/*
 * The one place every write of words held to an audience passes (ADR 0283 §5, §13). A run is held when it kept an
 * audience (`agent_runs.personal_audience`: a personal agent's, taken before it read its context, or any run that took
 * in held words); a relayed answer carries its own (`messages.audience`). Whatever such a run writes, or a relay
 * delivers, goes only where every reader is in that audience.
 *
 * The engine checks first, for a typed refusal and to store who a message was checked for (`gateMessage`). The
 * database then verifies every held row itself, per write, under the shared audience lock: the `personal_audience_gate`
 * trigger reads the destination's readers through `personal_channel_readers` and `personal_file_readers`, the same SQL
 * as `anchorReadersSql` and `fileReadersSql` rendered into migration 0428 (`channelReadersFunctionSql`,
 * `fileReadersFunctionSql`; a test keeps them the same). A row edited for a held run that the row itself doesn't name
 * (a routine's report rewritten in place) names that run for the statement (`asEditingRun`).
 */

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
 * may read `channelId` must be in the bound. What comes back is stored with the message (`messages.audience`): who its
 * words are for, the readers checked where people read it, or the bound itself in an agents' DM, which no person reads,
 * so a run that reads it there keeps exactly that. Refused with `PersonalAudienceChangedError`; the gate trigger
 * verifies the row again as it is written.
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

/**
 * The workspace's audience lock, exclusive, in a workspace with personal agents (thirty-third round): the first statement
 * of a transaction that updates a message (whose gate takes the lock shared when it is held) and then delivers to a run
 * (which takes it exclusively when that run is held), so the lock is never upgraded halfway.
 */
export async function audienceIfPersonal(tx: Executor, orgId: string) {
  const [row] = rowsOf<{ yes: boolean | string }>(
    await tx.execute(
      sql`select exists (select 1 from agents where org_id = ${orgId}::uuid and scope = 'personal') as yes`,
    ),
  );
  if (row?.yes === true || row?.yes === "t") await lockAudience(tx, orgId);
}

/**
 * The workspace's audience lock, shared, as the triggers on widening writes take it (`personal_audience_lock`): the first
 * statement of a transaction that locks a run's row and then writes a row whose trigger takes it (a consultation's
 * `target_run_id`), so the shared lock never comes after a row lock (R9, twenty-ninth round).
 */
export async function audienceShared(tx: Executor, orgId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${`audience:${orgId}`}, 0))`);
}

/**
 * Runs `write` with `runId` named as the run whose words it writes (`agentes.editing_run`), for a row that doesn't name
 * that run itself (a routine's report rewritten in place): the gate trigger then holds the row to that run's audience
 * too. The audience lock first (`audienceFirst`). Call it inside the transaction that writes.
 */
export async function asEditingRun<T>(tx: Executor, runId: string, write: () => Promise<T>): Promise<T> {
  await audienceFirst(tx, runId);
  await tx.execute(sql`select set_config('agentes.editing_run', ${runId}, true)`);
  // Transaction-local: a failed write ends the transaction and the setting with it; one that succeeds clears it here.
  const out = await write();
  await tx.execute(sql`select set_config('agentes.editing_run', '', true)`);
  return out;
}

/** The body of `personal_channel_readers(p_org, p_channel)`: `anchorReadersSql`, as migration 0428 defines it. */
export const channelReadersFunctionSql = (): SQL =>
  sql`select ar.user_id from ${anchorReadersSql(sql.raw("p_org"), sql.raw("p_channel"))} ar`;

/** The body of `personal_file_readers(p_org, p_artifact)`: `fileReadersSql` over the file's row. */
export const fileReadersFunctionSql = (): SQL =>
  sql`select fx.user_id from artifacts fa cross join lateral ${fileReadersSql(sql.raw("p_org"), {
    channelId: sql.raw("fa.channel_id"),
    share: sql.raw("fa.share"),
    userIds: sql.raw("fa.share_user_ids"),
    roleIds: sql.raw("fa.share_role_ids"),
  })} fx where fa.org_id = p_org and fa.id = p_artifact`;
