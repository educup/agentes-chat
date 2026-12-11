import { type Executor, type SQL, sql } from "@agenteschat/db";
import { type ConsultationOrigin, mergeOrigins } from "../consultation-origins";
import { forgetStoredAudiences } from "./reach";

/*
 * A run's provenance (ADR 0283 §13): what it absorbed from the words it read, kept on its row and carried wherever
 * those words go. Two properties: `audience` (the people its words may reach, narrowed: ∩, stored as
 * `agent_runs.personal_audience`), and `origins` (the conversations its words may come from, kept: ∪, stored as
 * `agent_runs.absorbed_origins`; an external agent is consulted only while it may read all of them). Every path that hands a run words absorbs through these functions, in the
 * transaction that hands them:
 * - `absorb`: a provenance the caller holds (what `admitHeld` let a run read, a personal agent's own audience);
 * - `absorbMessages`: what messages carry (`run_provenance_of`), for a message delivered or adopted;
 * - `absorbRuns`: what other runs carry (`run_provenance_of_run`), for what they produced read, or a run going on
 *   from one (`absorbRun`).
 * They run the database's `run_absorb`, which the `agent_runs` taint trigger uses too, and write once
 * (`run_absorb_into`). A later property is a key of `Provenance`, its column, and its rule in `run_absorb`,
 * `run_provenance_of`, `run_provenance_of_run`, `run_provenance_combine` and `run_absorb_into` (migration 0428;
 * `origins` in 0429): no path changes.
 */

/** What a run absorbs. Each key optional: one that's absent changes nothing. */
export interface Provenance {
  /** The people its words may reach: the run keeps only those in both. */
  audience?: readonly string[] | null;
  /**
   * It reached something private from outside the conversation it works in (ADR 0283 §13, fourteenth round): every
   * refusal applies to a run that absorbs this (`agent_runs.personal_reached`).
   */
  reached?: boolean;
  /** The conversations its words may come from: the run keeps them all (ADR 0283 §13). */
  origins?: readonly ConsultationOrigin[] | null;
}

/** Two provenances as one reader absorbing both would keep them (audience ∩, origins ∪). */
export function combineProvenance(a: Provenance, b: Provenance): Provenance {
  const reached = a.reached || b.reached ? { reached: true } : {};
  const origins = a.origins?.length || b.origins?.length ? { origins: mergeOrigins(a.origins, b.origins) } : {};
  if (!a.audience) return { ...b, ...reached, ...origins };
  if (!b.audience) return { ...a, ...reached, ...origins };
  const set = new Set(b.audience);
  return { ...a, ...b, audience: a.audience.filter((id) => set.has(id)), ...reached, ...origins };
}

/**
 * Whether the run row `r` keeps a provenance besides its audience, so a run reading what it produced absorbs it even
 * when it holds no words to anyone (`admitHeld`, in the statement that reads producers): the sources it absorbed from
 * other conversations (`absorbed_origins`, ADR 0283 §13).
 */
export const runCarriesMoreSql = (r: SQL): SQL => sql`(${r}.absorbed_origins is not null)`;

/**
 * Whether the message row `m` carries other conversations' sources (`meta.consultation`, `meta.origins`, a notice's `meta.noticeOrigins`), so a run
 * reading it absorbs it even when it holds no words to anyone (`admitHeldMessages`, in the statement that reads it).
 */
export const messageCarriesMoreSql = (m: SQL): SQL =>
  sql`(${m}.meta ? 'consultation' or ${m}.meta ? 'origins' or ${m}.meta ? 'noticeOrigins'
    or (${m}.meta->'notice'->'refs') ? 'consultationId' or (${m}.meta->'notice'->'refs') ? 'heldFrom'
    or ${m}.meta ? 'choiceReply' or ${m}.meta ? 'blockReply' or ${m}.meta ? 'sayNow' or ${m}.meta ? 'producerRunIds')`;

/** Whether `p` changes nothing. */
export const emptyProvenance = (p: Provenance) => !p.audience && !p.reached && !p.origins?.length;

const json = (p: Provenance) =>
  JSON.stringify({
    ...(p.audience ? { audience: p.audience } : {}),
    ...(p.reached ? { reached: true } : {}),
    ...(p.origins?.length ? { origins: mergeOrigins(p.origins) } : {}),
  });

/** Absorbs `p` into the run `runId` (`run_absorb_into`). */
export async function absorb(db: Executor, orgId: string, runId: string, p: Provenance) {
  forgetStoredAudiences(db);
  if (emptyProvenance(p)) return;
  await db.execute(sql`select run_absorb_into(r.id, ${json(p)}::jsonb) from agent_runs r
    where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`);
}

/** Absorbs what each of these messages carries into the run `runId` (`run_absorb_messages`). */
export async function absorbMessages(db: Executor, orgId: string, runId: string, messageIds: readonly string[]) {
  forgetStoredAudiences(db);
  const ids = [...new Set(messageIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length === 0) return;
  await db.execute(sql`select run_absorb_messages(r.id, ${`{${ids.join(",")}}`}::uuid[]) from agent_runs r
    where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`);
}

/**
 * The run `runId` takes in what these runs carry (`run_absorb_runs`): it read what they produced (a tool call, a
 * transcript), or it goes on from one of them.
 */
export async function absorbRuns(db: Executor, orgId: string, runId: string, fromRunIds: readonly string[]) {
  forgetStoredAudiences(db);
  const ids = [...new Set(fromRunIds)].filter((id) => id !== runId && /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length === 0) return;
  await db.execute(sql`select run_absorb_runs(r.id, ${`{${ids.join(",")}}`}::uuid[]) from agent_runs r
    where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`);
}

/** The run `toRunId` goes on from `fromRunId` (its transcript carried over): it absorbs what that run carries. */
export const absorbRun = (db: Executor, orgId: string, fromRunId: string, toRunId: string) =>
  absorbRuns(db, orgId, toRunId, [fromRunId]);
