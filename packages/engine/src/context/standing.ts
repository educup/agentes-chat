import { type Executor, rowsOf, type SQL, sql } from "@agenteschat/db";
import { confidentialThreadSql } from "../confidential";

/*
 * Standing context (ADR 0283 §13, twenty-ninth round, R10): what people outside the conversation it came from read as
 * standing context · the team's items (no agent), the team's context, an agent's instructions, role and settings text,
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

/** Where text came from, resolved once (R10 a, R12). */
export interface Provenance {
  /** A personal agent produced it (it, or a run of it), or a source or place can't be resolved (fail closed). */
  personal: boolean;
  /** Every place is structurally the whole workspace's, none confidential, held or of a reached run. */
  public: boolean;
  /** A source, a place or the writing run can't be resolved. */
  unplaced: boolean;
}

/** What the resolver reads: SQL for the lineage of a row (`standingReadableSql`) or of a write (`provenanceOf`). */
interface LineageInput {
  org: SQL;
  /** uuid[] */
  sources: SQL;
  /** uuid[] */
  channels: SQL;
  /** The agent whose item it was (a promotion): uuid or null. */
  agent: SQL;
  /** The run writing it: uuid or null. */
  run: SQL;
  /**
   * The runs a stored row's evidence names as its producers (`runId`, thirty-first and thirty-third rounds): uuid[].
   * Attribution apart from its sources, so naming them never makes the row held (`heldItemSql` reads sources only).
   */
  attributed: SQL;
}

const UUID_SQL = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";

/**
 * Where a run's words are read (its effective anchor), in SQL: its routine's report destination for a routine's room,
 * none for an agents-only DM (whose chains can't be placed here: fail closed), else its own conversation.
 */
const runAnchorSql = (r: string) =>
  sql.raw(`(select case
      when ra_c.dm_key like 'routine|%' then (select case when bm.meta->'routineBrief'->'deliverTo'->>'channelId' ~* ${UUID_SQL}
            then (bm.meta->'routineBrief'->'deliverTo'->>'channelId')::uuid end
          from messages bm where bm.org_id = ${r}.org_id and bm.id = ${r}.trigger_message_id)
      when ra_c.kind = 'dm' and ra_c.dm_key is not null and ra_c.dm_key not like '%u:%' then null
      else ${r}.channel_id end
    from channels ra_c where ra_c.id = ${r}.channel_id)`);

/**
 * THE lineage and placement resolver (R10, R12): one SQL expression the write gate evaluates for what is about to be
 * written and the read predicate for every stored row. Its producing runs: the writing run, the runs named among its
 * sources, the runs that wrote its source messages, the runs of its source outcomes; the runs a source message started
 * only when none of those is named (a person's message starts several runs: a new write names its own, twenty-ninth
 * round M6). Unplaced (fail closed): a writing run, a source or a conversation that can't be found, an outcome whose run
 * is gone or that has no place. Public: every conversation it names, every source message's, every producing run's
 * effective anchor (`runAnchorSql`) and every outcome's is a public channel without audience roles; none of their
 * threads confidential, no source message held to an audience, no producing run reached.
 */
function lineageSql(i: LineageInput) {
  const confidential = (thread: SQL) => confidentialThreadSql(i.org, thread);
  const named = sql`(select ln_x.id from agent_runs ln_x where ln_x.org_id = ${i.org}
        and (ln_x.id = ${i.run} or ln_x.id = any(${i.sources}) or ln_x.id = any(${i.attributed}))
      union select ln_m.agent_run_id from messages ln_m where ln_m.org_id = ${i.org} and ln_m.id = any(${i.sources})
        and ln_m.agent_run_id is not null
      union select ln_o.run_id from outcomes ln_o where ln_o.org_id = ${i.org} and ln_o.id = any(${i.sources})
        and ln_o.run_id is not null)`;
  const producers = sql`(${named} union select ln_t.id from agent_runs ln_t where ln_t.org_id = ${i.org}
      and ln_t.trigger_message_id = any(${i.sources}) and ${i.run} is null and not exists (select 1 from ${named} ln_n))`;
  const unplaced = sql`((${i.run} is not null and not exists (select 1 from agent_runs ln_w
        where ln_w.org_id = ${i.org} and ln_w.id = ${i.run}))
      or exists (select 1 from unnest(${i.sources}) ln_s(id)
        where not exists (select 1 from messages m where m.org_id = ${i.org} and m.id = ln_s.id)
          and not exists (select 1 from agent_runs x where x.org_id = ${i.org} and x.id = ln_s.id)
          and not exists (select 1 from outcomes o where o.org_id = ${i.org} and o.id = ln_s.id))
      or exists (select 1 from unnest(${i.channels}) ln_c(id)
        where not exists (select 1 from channels c where c.org_id = ${i.org} and c.id = ln_c.id))
      or exists (select 1 from outcomes ln_uo left join agent_runs ln_uor on ln_uor.id = ln_uo.run_id
          left join messages ln_uom on ln_uom.org_id = ln_uo.org_id and ln_uom.id = ln_uo.thread_root_id
        where ln_uo.org_id = ${i.org} and ln_uo.id = any(${i.sources})
          and ((ln_uo.run_id is not null and ln_uor.id is null)
            or coalesce(ln_uo.channel_id, ln_uor.channel_id, ln_uom.channel_id) is null)))`;
  const personal = sql`(${unplaced}
      or exists (select 1 from agents ln_a where ln_a.org_id = ${i.org} and ln_a.id = ${i.agent} and ln_a.scope = 'personal')
      or exists (select 1 from agent_runs ln_pr join agents ln_pa on ln_pa.id = ln_pr.agent_id
        where ln_pr.org_id = ${i.org} and ln_pr.id in ${producers} and ln_pa.scope = 'personal'))`;
  const pub = everyonesChannelSql;
  const isPublic = sql`(not ${unplaced}
      and not exists (select 1 from channels c where c.org_id = ${i.org} and c.id = any(${i.channels}) and not ${pub("c")})
      and not exists (select 1 from messages ln_sm join channels ln_smc on ln_smc.id = ln_sm.channel_id
        where ln_sm.org_id = ${i.org} and ln_sm.id = any(${i.sources})
          and (not ${pub("ln_smc")} or ln_sm.audience is not null
            or ${confidential(sql`coalesce(ln_sm.thread_id, ln_sm.id)`)}))
      and not exists (select 1 from agent_runs ln_r left join channels ln_rc on ln_rc.id = ${runAnchorSql("ln_r")}
        where ln_r.org_id = ${i.org} and ln_r.id in ${producers}
          and (ln_rc.id is null or not ${pub("ln_rc")} or ln_r.personal_reached
            or ${confidential(sql`ln_r.thread_root_id`)}))
      and not exists (select 1 from outcomes ln_o left join agent_runs ln_or on ln_or.id = ln_o.run_id
          left join messages ln_om on ln_om.org_id = ln_o.org_id and ln_om.id = ln_o.thread_root_id
          left join channels ln_oc on ln_oc.id = coalesce(ln_o.channel_id, ln_or.channel_id, ln_om.channel_id)
        where ln_o.org_id = ${i.org} and ln_o.id = any(${i.sources})
          and (ln_oc.id is null or not ${pub("ln_oc")}
            or ${confidential(sql`coalesce(ln_o.thread_root_id, ln_or.thread_root_id)`)}))
      -- Personal with nothing to place it by is never public.
      and (cardinality(${i.channels}) + cardinality(${i.sources}) > 0 or ${i.run} is not null or not ${personal}))`;
  return { unplaced, personal, public: isPublic };
}

/**
 * Where `src` came from, by the one resolver (`lineageSql`). A malformed reference can't be placed (fail closed).
 */
export async function provenanceOf(db: Executor, orgId: string, src: StandingSources): Promise<Provenance> {
  const sources = [...new Set(src.sourceIds ?? [])];
  const channels = [...new Set(src.channelIds ?? [])];
  const malformed =
    sources.some((s) => !UUID.test(s)) ||
    channels.some((c) => !UUID.test(c)) ||
    (!!src.runId && !UUID.test(src.runId)) ||
    (!!src.agentId && !UUID.test(src.agentId));
  if (malformed) return { personal: true, public: false, unplaced: true };
  const lineage = lineageSql({
    org: sql`${orgId}::uuid`,
    sources: ids(sources),
    channels: ids(channels),
    agent: src.agentId ? sql`${src.agentId}::uuid` : sql`null::uuid`,
    run: src.runId ? sql`${src.runId}::uuid` : sql`null::uuid`,
    attributed: ids([]),
  });
  const [row] = rowsOf<{ unplaced: boolean | string; personal: boolean | string; public: boolean | string }>(
    await db.execute(
      sql`select ${lineage.unplaced} as unplaced, ${lineage.personal} as personal, ${lineage.public} as public`,
    ),
  );
  const yes = (v: boolean | string | undefined) => v === true || v === "t";
  return { unplaced: yes(row?.unplaced), personal: yes(row?.personal), public: yes(row?.public) };
}

/**
 * Whether `src` may become standing context, checked without a lock (an early answer, a view): a personal producer's
 * words only from what is structurally public. R7 as amended (thirty-first round): no owner-only exception; any agent
 * configuration from a run, its own included, needs public provenance (`sink` kept for its callers' wording).
 */
export async function standingAllowed(db: Executor, orgId: string, src: StandingSources, _sink: StandingSink) {
  const p = await provenanceOf(db, orgId, src);
  return !p.personal || p.public;
}

/**
 * A card a run posted (a new agent, a team, ADR 0137): what it sets up is standing context, so its words are the
 * posting run's (R7, R10 a, thirty-first round). Refuses (`NotEveryonesWords`) unless that run's provenance allows it;
 * a card no run posted (a person's, the right hand's weekly one) passes.
 */
export async function requireCardWords(db: Executor, orgId: string, message: { agentRunId: string | null }) {
  if (!message.agentRunId) return;
  if (!(await standingAllowed(db, orgId, { runId: message.agentRunId }, { shared: true })))
    throw new NotEveryonesWords();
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
 * THE read predicate of standing context (R10 b, R12), for a `context_items` row aliased `ci`: an agent's own item is
 * its agent's to read (true); a shared one (no agent) by the same resolver as the gate (`lineageSql`): not a personal
 * producer's, or structurally public. Applied at every read of shared rows: prompt, retrieval, lists, search before
 * ranking, reads by id, export, index cleanup. Rows written before the gate too.
 */
export const standingReadableSql = (ci = '"context_items"'): SQL => {
  const r = sql.raw(ci);
  const lineage = lineageSql({
    org: sql`${r}.org_id`,
    sources: sql`${r}.source_ids`,
    channels: sql`${r}.channel_ids`,
    agent: sql`null::uuid`,
    run: sql`null::uuid`,
    // Every run its evidence names as a producer (thirty-first round M6, thirty-third round M4): its words came from
    // them, each one checked, not from every run its message started. One pruned since is no producer here.
    attributed: sql`array(select (sr_e->>'runId')::uuid from jsonb_array_elements(${r}.evidence) sr_e
      where sr_e->>'runId' ~* ${sql.raw(UUID_SQL)})`,
  });
  return sql`(${r}.agent_id is not null or not ${lineage.personal} or ${lineage.public})`;
};
