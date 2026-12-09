import { type Executor, rowsOf, schema, sql } from "@agenteschat/db";
import { readByEveryReaderOf } from "./reach";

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
  const [run] = rowsOf<{ channel_id: string; kind: string; dm_key: string | null }>(
    await db.execute(sql`select r.channel_id, c.kind, c.dm_key from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`),
  );
  if (!run) return [];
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
 * Of these messages of an agents' DM, the ones that may be read where `anchors` are read: those whose own chain's
 * conversations every reader of every anchor also reads. `ownRunId`: the reading run, whose own messages always fit.
 * No anchors: only its own.
 */
export async function messagesFitAnchors(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  anchors: readonly string[],
  ownRunId?: string | null,
): Promise<Set<string>> {
  const byRun = await runsOfMessages(db, orgId, ids);
  const origins = new Map<string, Promise<boolean>>();
  const fits = (runId: string) => {
    let found = origins.get(runId);
    if (!found) {
      found = (async () => {
        if (runId === ownRunId) return true;
        if (anchors.length === 0) return false;
        const theirs = await anchorsOfRun(db, orgId, runId);
        if (theirs.length === 0) return false;
        return (await readByEveryReaderOf(db, orgId, theirs, anchors)).length === new Set(theirs).size;
      })();
      origins.set(runId, found);
    }
    return found;
  };
  const kept = new Set<string>();
  for (const id of ids) {
    const runId = byRun.get(id);
    if (runId && (await fits(runId))) kept.add(id);
  }
  return kept;
}

/**
 * Where a run's wiki reads must fit (ADR 0283 §13): in an agents' DM with a personal agent on either side, the
 * conversations its chains began in (none traced: an empty list, so nothing limited); anywhere else undefined, and the
 * run's conversation decides as before.
 */
export async function wikiAnchorsOf(
  db: Executor,
  run: { orgId: string; channelId: string; runId?: string | null },
): Promise<string[] | undefined> {
  const [here] = rowsOf<{ kind: string; dm_key: string | null }>(
    await db.execute(sql`select c.kind, c.dm_key from ${channels} c
      where c.org_id = ${run.orgId}::uuid and c.id = ${run.channelId}::uuid`),
  );
  if (!here) return undefined;
  const { isAgentOnlyDm } = await import("../dms");
  if (!isAgentOnlyDm({ kind: here.kind, dmKey: here.dm_key })) return undefined;
  if (!(await dmHasPersonalAgent(db, run.orgId, here.dm_key))) return undefined;
  return run.runId ? anchorsOfRun(db, run.orgId, run.runId) : [];
}
