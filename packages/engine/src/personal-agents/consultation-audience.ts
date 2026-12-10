import { type Executor, rowsOf, schema, sql } from "@agenteschat/db";

const { agents, agentConsultations, agentRuns, channels, messages } = schema;

/*
 * Two agents keep one DM for every consultation between them (`openAgentDm`), whoever each was for and wherever each
 * chain began. Keyed by person alone (`agentsDmReads`, `forSamePerson`), an exchange made for a chain that began in its
 * owner's DM with a personal agent (its whole reach) would come back in a later chain that began in #general. Where a
 * personal agent is one of the two, every earlier message of that DM is read only where it fits (ADR 0283 §13): every
 * person who reads where the reading run's answer goes (its anchors) also reads every conversation the message's own
 * chain began in (`readByEveryReaderOf`). A message whose chain can't be traced is read nowhere but its own run.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the agents' DM keyed `dmKey` has a personal agent on either side. */
export async function dmHasPersonalAgent(db: Executor, orgId: string, dmKey: string | null) {
  const ids = (dmKey ?? "")
    .split("|")
    .flatMap((p) => (p.startsWith("a:") && UUID.test(p.slice(2)) ? [p.slice(2)] : []));
  if (ids.length === 0) return false;
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select a.id from ${agents} a where a.org_id = ${orgId}::uuid
      and a.id = any(${`{${ids.join(",")}}`}::uuid[]) and a.scope = 'personal'`),
  );
  return rows.length > 0;
}

/**
 * Where what a run says is read (its anchors): its own conversation, or, for a run in an agents' DM, every
 * conversation people read where the chains it answers began (`consultationOrigins`). Empty when none can be traced.
 */
export async function anchorsOfRun(db: Executor, orgId: string, runId: string): Promise<string[]> {
  if (!UUID.test(runId)) return [];
  const [run] = rowsOf<{ channel_id: string; kind: string; dm_key: string | null; report: string | null }>(
    await db.execute(sql`select r.channel_id, c.kind, c.dm_key,
        (select bm.meta->'routineBrief'->'deliverTo'->>'channelId' from ${messages} bm
          where bm.org_id = r.org_id and bm.id = r.trigger_message_id
            and jsonb_typeof(bm.meta->'routineBrief'->'routineId') = 'string'
            and jsonb_typeof(bm.meta->'routineBrief'->'routineRunId') = 'string'
            and not exists (select 1 from confidential_threads ct where ct.org_id = r.org_id
              and ct.root_message_id = r.thread_root_id)) as report
      from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`),
  );
  if (!run) return [];
  // A routine's room (seventeenth round): what it says goes where its report is delivered, its configured destination;
  // the delivery is checked again there as it is written.
  const { isRoutineRoomKey } = await import("../routine-brief");
  if (isRoutineRoomKey(run.dm_key)) return run.report && UUID.test(run.report) ? [run.report] : [];
  const { isAgentOnlyDm } = await import("../dms");
  if (!isAgentOnlyDm({ kind: run.kind, dmKey: run.dm_key })) return [run.channel_id];
  const { consultationOrigins } = await import("../consultations");
  return consultationOrigins(db, orgId, runId);
}

/** The run each message of an agents' DM belongs to: the run that wrote it, or the run that asked it (a question). */
async function runsOfMessages(db: Executor, orgId: string, ids: readonly string[]) {
  const wanted = ids.filter((id) => UUID.test(id));
  if (wanted.length === 0) return new Map<string, string | null>();
  const rows = rowsOf<{ id: string; run_id: string | null }>(
    await db.execute(sql`select m.id, coalesce(m.agent_run_id,
        (select q.asker_run_id from ${agentConsultations} q where q.org_id = m.org_id and q.message_id = m.id
          order by q.created_at limit 1)) as run_id
      from ${messages} m where m.org_id = ${orgId}::uuid and m.id = any(${`{${wanted.join(",")}}`}::uuid[])`),
  );
  return new Map(rows.map((r) => [r.id, r.run_id]));
}

/**
 * The people a run's answer reaches (ADR 0283 §5): its stored audience (`agent_runs.personal_audience`, a personal
 * agent's, taken before its context was read), else who reads where it answers now (`anchorsOfRun`). Empty when
 * nobody can be traced.
 */
export async function readersOfRun(db: Executor, orgId: string, runId: string): Promise<string[]> {
  const { audienceOfAnchors, storedAudience } = await import("./reach");
  return (await storedAudience(db, orgId, runId)) ?? audienceOfAnchors(db, orgId, await anchorsOfRun(db, orgId, runId));
}

/**
 * Whether what `producingRunId` made (a message, a tool call, a file version) may be read by a run whose answer
 * reaches `readers` (ADR 0283 §13): with the audience the producer kept when it read its context, every one of
 * `readers` is in it (what it read was narrowed for them); else every one of them reads every conversation its chain
 * began in, now. Nobody to read it, or a producer that can't be traced: no.
 */
export async function producerFits(
  db: Executor,
  orgId: string,
  producingRunId: string,
  readers: readonly string[],
): Promise<boolean> {
  if (readers.length === 0) return false;
  const { readByEvery, storedAudience } = await import("./reach");
  const kept = await storedAudience(db, orgId, producingRunId);
  if (kept) {
    const was = new Set(kept);
    return readers.every((r) => was.has(r));
  }
  const theirs = await anchorsOfRun(db, orgId, producingRunId);
  if (theirs.length === 0) return false;
  return (await readByEvery(db, orgId, theirs, readers)).length === new Set(theirs).size;
}

/**
 * Of these messages of an agents' DM, the ones the run `readingRunId` may read (`producerFits` on the run each came
 * from, against `readersOfRun` of the reading run). Its own messages always. No reading run: none.
 */
export async function messagesFitRun(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  readingRunId: string | null | undefined,
): Promise<Set<string>> {
  if (!readingRunId) return new Set();
  const byRun = await runsOfMessages(db, orgId, ids);
  const readers = await readersOfRun(db, orgId, readingRunId);
  const fits = new Map<string, Promise<boolean>>();
  const kept = new Set<string>();
  for (const id of ids) {
    const runId = byRun.get(id);
    if (!runId) continue;
    if (runId === readingRunId) {
      kept.add(id);
      continue;
    }
    let ok = fits.get(runId);
    if (!ok) {
      ok = producerFits(db, orgId, runId, readers);
      fits.set(runId, ok);
    }
    if (await ok) kept.add(id);
  }
  return kept;
}

/**
 * Whose eyes a run's wiki reads must fit (ADR 0283 §5, §13), beside the run's conversation: in an agents' DM with a
 * personal agent on either side, the conversations its chains began in (`channelIds`; none traced, an empty list, so
 * nothing limited); for a personal agent's run, the people of its audience (`readers`, taken before its context was
 * read). Empty for any other run, whose conversation decides as before.
 */
export async function wikiAudienceOf(
  db: Executor,
  run: { orgId: string; channelId: string; agentId: string; runId?: string | null },
): Promise<{ channelIds?: string[]; readers?: string[] }> {
  const out: { channelIds?: string[]; readers?: string[] } = {};
  const [here] = rowsOf<{ kind: string; dm_key: string | null }>(
    await db.execute(sql`select c.kind, c.dm_key from ${channels} c
      where c.org_id = ${run.orgId}::uuid and c.id = ${run.channelId}::uuid`),
  );
  const { isAgentOnlyDm } = await import("../dms");
  if (
    here &&
    isAgentOnlyDm({ kind: here.kind, dmKey: here.dm_key }) &&
    (await dmHasPersonalAgent(db, run.orgId, here.dm_key))
  ) {
    out.channelIds = run.runId ? await anchorsOfRun(db, run.orgId, run.runId) : [];
  }
  const [agent] = rowsOf<{ scope: string }>(
    await db.execute(
      sql`select a.scope from ${agents} a where a.org_id = ${run.orgId}::uuid and a.id = ${run.agentId}::uuid`,
    ),
  );
  if (agent?.scope === "personal") {
    const { storedAudience, audienceOfAnchors } = await import("./reach");
    out.readers =
      (run.runId ? await storedAudience(db, run.orgId, run.runId) : null) ??
      (run.runId ? await audienceOfAnchors(db, run.orgId, await anchorsOfRun(db, run.orgId, run.runId)) : []);
  }
  return out;
}
