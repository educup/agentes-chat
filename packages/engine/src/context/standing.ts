import { type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { confidentialThreadSql } from "../confidential";

/*
 * Standing context (ADR 0283 §13, twenty-ninth round, R10): what people outside the conversation it came from read as
 * standing context — the team's items (no agent), the team's context, an agent's instructions, role and settings text,
 * every proposal of them, what learning, promotion and consolidation write there. ONE write gate
 * (`standingWriteGate`), ONE read predicate (`standingReadableSql`), and an inventory test
 * (`test/standing-context-inventory.test.ts`) that fails when a writer or a reader of these sinks bypasses them.
 *
 * R7: a personal agent's words become standing context only from what is structurally the whole workspace's (a public
 * channel without audience roles, no confidential thread, no held words, no reached run); its own instructions or role
 * also when only its owner reads where they came from. A workspace agent's words keep their rules (R11): who reviews
 * memory, configures or decides the proposal reads them first.
 */

/** A personal agent's run's words for standing context, from a conversation not every member reads. */
export class NotEveryonesWords extends Error {
  constructor() {
    super(
      "Not saved or proposed: where this was said isn't the whole workspace's (a public channel), so it can't become what every member or another agent reads. Offer to keep it in this conversation instead.",
    );
  }
}

/** Where standing text came from: the run writing it, and the records it was made of. */
export interface StandingSources {
  runId?: string | null;
  /** The agent whose item it was (a promotion): a personal agent's is personal provenance. */
  agentId?: string | null;
  sourceIds?: readonly string[];
  channelIds?: readonly string[];
}

/** Where a sink's readers are: everyone (`shared`), or a personal agent's own instructions and role (`own`). */
export type StandingSink = { shared: true } | { own: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = (xs: readonly string[]) => sql`${`{${xs.join(",")}}`}::uuid[]`;

/** A channel every member reads: a public one without audience roles (`run_reach`'s rule). */
export const everyonesChannelSql = (c: string) =>
  sql.raw(`(${c}.kind = 'channel' and ${c}.visibility = 'public' and cardinality(${c}.audience_role_ids) = 0)`);

/** Where text came from, resolved once (R10 a). */
export interface Provenance {
  /** A personal agent's run is among its producers, or a source can't be placed (fail closed). */
  personal: boolean;
  /** Every place is structurally the whole workspace's, none confidential, held or of a reached run. */
  public: boolean;
  /** Its personal producers' runs, to check an owner-only source (`own`). */
  personalRuns: { id: string; agentId: string; owner: string | null }[];
  /** A source or a place it names can't be placed. */
  unplaced: boolean;
}

/**
 * Where `src` came from, resolved centrally: the run writing it, each source as a message (its place, its writing run,
 * the run it started), a run (its anchors), or an outcome (its run and its place); the conversations it names. A
 * source that resolves to none of them can't be placed, and counts as personal and private (fail closed).
 */
export async function provenanceOf(db: Executor, orgId: string, src: StandingSources): Promise<Provenance> {
  const sources = [...new Set(src.sourceIds ?? [])];
  const placeable = sources.filter((s) => UUID.test(s));
  let unplaced = placeable.length < sources.length;
  const places = new Set((src.channelIds ?? []).filter((c) => UUID.test(c)));
  if ((src.channelIds ?? []).some((c) => !UUID.test(c))) unplaced = true;
  const runs = new Set<string>(src.runId && UUID.test(src.runId) ? [src.runId] : []);
  let held = false;
  const threads = new Set<string>();
  if (placeable.length > 0) {
    const found = rowsOf<{
      id: string;
      kind: string;
      channel: string | null;
      thread: string | null;
      run: string | null;
      held: boolean | string;
    }>(
      await db.execute(sql`select m.id, 'message' as kind, m.channel_id as channel, coalesce(m.thread_id, m.id) as thread,
            m.agent_run_id as run, (m.audience is not null) as held
          from ${schema.messages} m where m.org_id = ${orgId}::uuid and m.id = any(${ids(placeable)})
        union all select r.id, 'run', null, null, r.id, false
          from ${schema.agentRuns} r where r.org_id = ${orgId}::uuid and r.id = any(${ids(placeable)})
        union all select o.id, 'outcome', coalesce(o.channel_id, orr.channel_id, om.channel_id),
            coalesce(o.thread_root_id, orr.thread_root_id), o.run_id, false
          from outcomes o left join ${schema.agentRuns} orr on orr.id = o.run_id
            left join ${schema.messages} om on om.org_id = o.org_id and om.id = o.thread_root_id
          where o.org_id = ${orgId}::uuid and o.id = any(${ids(placeable)})
        union all select t.trigger_message_id, 'trigger', null, null, t.id, false
          from ${schema.agentRuns} t where t.org_id = ${orgId}::uuid and t.trigger_message_id = any(${ids(placeable)})`),
    );
    const known = new Set(found.filter((f) => f.kind !== "trigger").map((f) => f.id));
    if (placeable.some((s) => !known.has(s))) unplaced = true;
    for (const f of found) {
      if (f.channel) places.add(f.channel);
      else if (f.kind === "outcome") unplaced = true;
      if (f.thread) threads.add(f.thread);
      if (f.run) runs.add(f.run);
      if (f.held === true || f.held === "t") held = true;
    }
  }
  // Each producing run by where it answers (its anchors), its thread and whether it reached something private.
  const personalRuns: Provenance["personalRuns"] = [];
  let runsPublic = true;
  const { anchorsOfRun } = await import("../personal-agents/consultation-audience");
  for (const id of runs) {
    const [run] = rowsOf<{
      scope: string;
      agent_id: string;
      owner: string | null;
      reached: boolean | string;
      kept: boolean | string;
      confidential: boolean | string;
    }>(
      await db.execute(sql`select a.scope, a.id as agent_id, a.owner_user_id as owner, r.personal_reached as reached,
          (r.personal_audience is not null) as kept,
          ${confidentialThreadSql(sql`r.org_id`, sql`r.thread_root_id`)} as confidential
        from ${schema.agentRuns} r join ${schema.agents} a on a.id = r.agent_id
        where r.org_id = ${orgId}::uuid and r.id = ${id}::uuid`),
    );
    // The writing run itself must be found; a message's writer or a trigger's run may have been pruned since (the
    // message stays placed by its own conversation).
    if (!run) {
      if (id === src.runId) unplaced = true;
      continue;
    }
    const yes = (v: boolean | string) => v === true || v === "t";
    if (run.scope === "personal") personalRuns.push({ id, agentId: run.agent_id, owner: run.owner });
    if (yes(run.reached) || yes(run.confidential)) runsPublic = false;
    const anchors = await anchorsOfRun(db, orgId, id);
    if (anchors.length === 0) runsPublic = false;
    for (const a of anchors) places.add(a);
  }
  const placed = [...places];
  const everyones = placed.length
    ? Number(
        rowsOf<{ n: number | string }>(
          await db.execute(sql`select count(*) as n from ${schema.channels} c
            where c.org_id = ${orgId}::uuid and c.id = any(${ids(placed)}) and ${everyonesChannelSql("c")}`),
        )[0]?.n ?? 0,
      )
    : 0;
  const confidential = threads.size
    ? rowsOf<{ n: number | string }>(
        await db.execute(sql`select count(*) as n from ${schema.confidentialThreads} ct
          where ct.org_id = ${orgId}::uuid and ct.root_message_id = any(${ids([...threads])})`),
      )[0]
    : undefined;
  const [owner] = src.agentId
    ? rowsOf<{ scope: string }>(
        await db.execute(
          sql`select scope from ${schema.agents} where org_id = ${orgId}::uuid and id = ${src.agentId}::uuid`,
        ),
      )
    : [];
  const personal = unplaced || personalRuns.length > 0 || owner?.scope === "personal";
  return {
    personal,
    // Personal with nothing to place it by is never public.
    public:
      !unplaced &&
      !held &&
      runsPublic &&
      (!personal || placed.length > 0) &&
      everyones === placed.length &&
      Number(confidential?.n ?? 0) === 0,
    personalRuns,
    unplaced,
  };
}

/** Whether `src` may become what `sink`'s readers read (R7), checked without a lock (an early answer, a view). */
export async function standingAllowed(db: Executor, orgId: string, src: StandingSources, sink: StandingSink) {
  const p = await provenanceOf(db, orgId, src);
  if (!p.personal || p.public) return true;
  // A personal agent's own instructions or role: its own runs only, each answering its owner alone, who then decides
  // them reading the whole text. A source it can't place is never its owner's alone.
  if (!("own" in sink) || p.unplaced || p.personalRuns.length === 0) return false;
  const { readersOfRun } = await import("../personal-agents/consultation-audience");
  for (const run of p.personalRuns) {
    if (run.agentId !== sink.own || !run.owner) return false;
    const readers = await readersOfRun(db, orgId, run.id);
    if (readers.length !== 1 || readers[0] !== run.owner) return false;
  }
  return true;
}

/**
 * THE write gate of standing context (R10 a): in the write's transaction, the workspace audience lock first (R9), then
 * the writing run's row (`stillUnreached`), then where the text came from (`standingAllowed`). Throws
 * `NotEveryonesWords` (or `HeldOnTheWay` for a run reached on the way).
 */
export async function standingWriteGate(tx: Executor, orgId: string, src: StandingSources, sink: StandingSink) {
  const { lockAudience } = await import("../personal-agents/reach");
  await lockAudience(tx, orgId);
  if (src.runId && UUID.test(src.runId)) {
    const { stillUnreached } = await import("./items");
    await stillUnreached(tx, orgId, src.runId);
  }
  if (!(await standingAllowed(tx, orgId, src, sink))) throw new NotEveryonesWords();
}

/**
 * THE read predicate of standing context (R10 b), for a `context_items` row aliased `ci`: an agent's own item is its
 * agent's to read (true); a shared one (no agent) is read as the team's only when it isn't made of held words and,
 * when a personal agent's run is among its producers (a source that is that run, a message it wrote or that started
 * it, an outcome of it) or a source can't be placed, every place it came from is structurally the whole workspace's:
 * the conversations it names, its source messages', its outcomes', its producing runs' (and none of their threads
 * confidential, none of them reached). Rows written before the gate too.
 */
export const standingReadableSql = (ci = '"context_items"'): SQL => {
  const r = sql.raw(ci);
  const pub = everyonesChannelSql;
  return sql`(${r}.agent_id is not null or (
    not exists (select 1 from ${schema.messages} sr_h left join ${schema.agentRuns} sr_hr on sr_hr.id = sr_h.agent_run_id
      where sr_h.org_id = ${r}.org_id and sr_h.id = any(${r}.source_ids)
        and (sr_h.audience is not null or sr_hr.personal_audience is not null and sr_hr.personal_reached))
    and (
      -- No personal producer and every source placed: the workspace's rules (R11).
      (not exists (select 1 from unnest(${r}.source_ids) sr_u(id)
          where not exists (select 1 from ${schema.messages} m where m.org_id = ${r}.org_id and m.id = sr_u.id)
            and not exists (select 1 from ${schema.agentRuns} x where x.org_id = ${r}.org_id and x.id = sr_u.id)
            and not exists (select 1 from outcomes o where o.org_id = ${r}.org_id and o.id = sr_u.id))
        and not exists (select 1 from ${schema.agentRuns} sr_r join ${schema.agents} sr_a on sr_a.id = sr_r.agent_id
          left join ${schema.messages} sr_m on sr_m.org_id = sr_r.org_id and sr_m.agent_run_id = sr_r.id
            and sr_m.id = any(${r}.source_ids)
          left join outcomes sr_o on sr_o.org_id = sr_r.org_id and sr_o.run_id = sr_r.id and sr_o.id = any(${r}.source_ids)
          where sr_r.org_id = ${r}.org_id and sr_a.scope = 'personal'
            and (sr_r.id = any(${r}.source_ids) or sr_r.trigger_message_id = any(${r}.source_ids)
              or sr_m.id is not null or sr_o.id is not null)))
      or (
        -- Else every place structurally the whole workspace's.
        not exists (select 1 from ${schema.channels} c where c.id = any(${r}.channel_ids) and not ${pub("c")})
        and not exists (select 1 from ${schema.messages} sm join ${schema.channels} smc on smc.id = sm.channel_id
          where sm.org_id = ${r}.org_id and sm.id = any(${r}.source_ids)
            and (not ${pub("smc")} or exists (select 1 from ${schema.confidentialThreads} ct
              where ct.org_id = sm.org_id and ct.root_message_id = coalesce(sm.thread_id, sm.id))))
        and not exists (select 1 from ${schema.agentRuns} sx join ${schema.channels} sxc on sxc.id = sx.channel_id
          where sx.org_id = ${r}.org_id
            and (sx.id = any(${r}.source_ids) or sx.trigger_message_id = any(${r}.source_ids)
              or exists (select 1 from ${schema.messages} sxm where sxm.agent_run_id = sx.id and sxm.id = any(${r}.source_ids))
              or exists (select 1 from outcomes sxo where sxo.run_id = sx.id and sxo.id = any(${r}.source_ids)))
            and (not ${pub("sxc")} or sx.personal_reached
              or ${confidentialThreadSql(sql`sx.org_id`, sql`sx.thread_root_id`)}))
        and not exists (select 1 from outcomes so left join ${schema.agentRuns} sor on sor.id = so.run_id
          left join ${schema.messages} som on som.org_id = so.org_id and som.id = so.thread_root_id
          left join ${schema.channels} soc on soc.id = coalesce(so.channel_id, sor.channel_id, som.channel_id)
          where so.org_id = ${r}.org_id and so.id = any(${r}.source_ids) and (soc.id is null or not ${pub("soc")}))
        and not exists (select 1 from unnest(${r}.source_ids) su(id)
          where not exists (select 1 from ${schema.messages} m where m.org_id = ${r}.org_id and m.id = su.id)
            and not exists (select 1 from ${schema.agentRuns} x where x.org_id = ${r}.org_id and x.id = su.id)
            and not exists (select 1 from outcomes o where o.org_id = ${r}.org_id and o.id = su.id))))))`;
};
