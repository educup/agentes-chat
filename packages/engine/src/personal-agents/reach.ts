import { type Database, type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { personAgentDmKey } from "../dms";
import { ValidationError } from "../errors";
import { ROUTINE_ROOM_PREFIX } from "../routine-brief";
import { channelReaderSql, everyReaderSql } from "../task-access";

const { agents, artifacts, channelMembers, channels, issues, organizationMembers, users } = schema;

/*
 * What a personal agent reads (ADR 0283 §5): its owner's reach (`personReach`: what they read, and the public channels
 * they may join; never a routine's room), never what they read only as an administrator, narrowed by its own settings
 * (`agents.reach`) and, where others read its reply, to what every reader there may read (`everyReaderSql`). Resolved
 * at every call, never stored: a membership the owner loses or a channel archived is out on the next call. Confidential
 * threads are left out message by message where conversations are read (`isConfidentialMessage`), since a channel in
 * reach may hold one.
 */

export type PersonalReachMode = schema.PersonalReachMode;
export type PersonalReachSettings = schema.PersonalReachSettings;

/** The most conversations one half of the settings lists (ADR 0283 §5). */
export const REACH_LIST_MAX = 200;

/** Only where its owner called it, for channels and for DMs: what a personal agent starts with. */
export const DEFAULT_REACH: PersonalReachSettings = { channels: { mode: "mentioned" }, dms: { mode: "mentioned" } };

/** A conversation id as a `some` list holds it, the same in code (`UUID`) and in SQL (`personalReachSql`). */
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const UUID = new RegExp(UUID_PATTERN, "i");

const modeOf = (raw: unknown): PersonalReachMode | null => {
  if (!raw || typeof raw !== "object") return null;
  const { mode, ids } = raw as { mode?: unknown; ids?: unknown };
  if (mode === "mentioned" || mode === "all") return { mode };
  if (mode !== "some" || !Array.isArray(ids)) return null;
  // Normalized first (lower case, each once), then checked: the same reading as `personalReachSql`.
  if (!ids.every((id) => typeof id === "string" && UUID.test(id))) return null;
  const list = [...new Set((ids as string[]).map((id) => id.toLowerCase()))];
  return list.length <= REACH_LIST_MAX ? { mode, ids: list } : null;
};

/**
 * The settings as stored, read leniently: a half that doesn't parse is `mentioned`, the narrowest, so a row written by
 * hand or by an older server never widens what the agent reads.
 */
export function reachSettingsOf(stored: unknown): PersonalReachSettings {
  const s = (stored ?? {}) as { channels?: unknown; dms?: unknown };
  return { channels: modeOf(s.channels) ?? DEFAULT_REACH.channels, dms: modeOf(s.dms) ?? DEFAULT_REACH.dms };
}

/** The settings its owner sends, checked strictly: an unknown mode, a bad id or a list over 200 is refused. */
export function parseReachSettings(input: unknown): PersonalReachSettings {
  const s = (input ?? {}) as { channels?: unknown; dms?: unknown };
  const channels = modeOf(s.channels);
  const dms = modeOf(s.dms);
  if (!channels || !dms) {
    throw new ValidationError(
      `Reach: channels and dms are each "mentioned", "all" or "some" with up to ${REACH_LIST_MAX} conversations`,
      "personal_agent.reach_invalid",
      { max: REACH_LIST_MAX },
    );
  }
  return { channels, dms };
}

/** The settings as one stable string (`promptKey`): narrowing them starts a fresh computer session (ADR 0283 §5). */
export const reachKey = (settings: PersonalReachSettings) => {
  const half = (m: PersonalReachMode) => (m.mode === "some" ? `some:${[...m.ids].sort().join(",")}` : m.mode);
  return `channels=${half(settings.channels)};dms=${half(settings.dms)}`;
};

/** What the audit and admins read of the settings (ADR 0283 §5, §9): the modes and how many, never which. */
export const reachSummary = (settings: PersonalReachSettings) => {
  const half = (m: PersonalReachMode) => (m.mode === "some" ? { mode: m.mode, count: m.ids.length } : { mode: m.mode });
  return { channels: half(settings.channels), dms: half(settings.dms) };
};

const isMember = (channel: SQL, owner: SQL) =>
  sql`exists (select 1 from ${channelMembers} om_m where om_m.channel_id = ${channel} and om_m.user_id = ${owner})`;
const isPublic = (channel: SQL) =>
  sql`exists (select 1 from ${channels} pub where pub.id = ${channel} and pub.kind = 'channel'
    and pub.visibility = 'public' and pub.archived_at is null)`;

/**
 * SQL: `owner` reads the channel row `ch` as themselves (ADR 0283 §5, decided on review): a member, a public channel,
 * a task's conversation whose task they see, a live file's conversation whose file they read. Never as an
 * administrator of something they aren't in (`adminChannelSql`, and the administrator's view of every task and file),
 * never a routine's room, an archived or deleted channel, and nothing once they aren't an active member.
 */
export function ownerReadsSql(ch: string, owner: SQL): SQL {
  const c = sql.raw(ch);
  return sql`(${c}.archived_at is null and ${c}.deleted_at is null
    and (${c}.dm_key is null or ${c}.dm_key not like ${`${ROUTINE_ROOM_PREFIX}%`})
    and exists (select 1 from ${organizationMembers} own_m join ${users} own_u on own_u.id = own_m.user_id
      where own_m.org_id = ${c}.org_id and own_m.user_id = ${owner}
        and own_u.blocked_at is null and own_u.deletion_due_at is null)
    and (${isMember(sql`${c}.id`, owner)}
      or (${c}.kind = 'channel' and ${c}.visibility = 'public')
      or (${c}.kind = 'task' and exists (select 1 from ${issues} own_t where own_t.conversation_channel_id = ${c}.id
        and ((own_t.restricted and ${owner} = any(own_t.audience_user_ids))
          or (not own_t.restricted and (own_t.channel_id is null or ${isMember(sql`own_t.channel_id`, owner)}
            or ${isPublic(sql`own_t.channel_id`)})))))
      or (${c}.kind = 'file' and exists (select 1 from ${artifacts} own_f where own_f.conversation_channel_id = ${c}.id
        and own_f.deleted_at is null
        and (own_f.share = 'everyone'
          or (own_f.share = 'people' and (${owner} = any(own_f.share_user_ids)
            or exists (select 1 from organization_member_roles own_r where own_r.org_id = own_f.org_id
              and own_r.user_id = ${owner} and own_r.role_id = any(own_f.share_role_ids))))
          or (own_f.channel_id is null and own_f.created_by_type = 'person' and own_f.created_by_id = ${owner})
          or (own_f.channel_id is not null and (${isMember(sql`own_f.channel_id`, owner)}
            or ${isPublic(sql`own_f.channel_id`)})))))))`;
}

/**
 * SQL twin of `personalReach` before any narrowing (ADR 0283 §5): the personal agent row `a` may read the channel row
 * `ch` by its owner's reach and its settings. `called`: the conversations its owner called it in (a `uuid[]`), read
 * whatever the settings; its own DM with its owner is always in. One rule for the list below and for statements that
 * read content in the same query (an external personal agent's wakes and `/mcp` reads, ADR 0283 §10, a later phase).
 */
export function personalReachSql(a: string, ch: string, called: SQL): SQL {
  const ag = sql.raw(a);
  const c = sql.raw(ch);
  // The same reading as `reachSettingsOf`: a `some` list that isn't an array of conversation ids, at most 200 once
  // lower-cased and each taken once, reads as `mentioned` (nothing beyond `called`), as does any other mode.
  const half = (key: "channels" | "dms") => {
    const ids = sql`(${ag}.reach -> ${sql.raw(`'${key}'`)} -> 'ids')`;
    return sql`(case ${ag}.reach -> ${sql.raw(`'${key}'`)} ->> 'mode'
      when 'all' then true
      when 'some' then (jsonb_typeof(${ids}) = 'array'
        and not exists (select 1 from jsonb_array_elements(${ids}) re(v)
          where jsonb_typeof(re.v) <> 'string' or (re.v #>> '{}') !~* ${UUID_PATTERN})
        and (select count(distinct lower(rd.v)) from jsonb_array_elements_text(${ids}) rd(v))
          <= ${sql.raw(String(REACH_LIST_MAX))}
        and exists (select 1 from jsonb_array_elements_text(${ids}) rx(v) where lower(rx.v) = ${c}.id::text))
      else false end)`;
  };
  return sql`(${ag}.scope = 'personal' and ${ag}.archived_at is null and ${ag}.owner_user_id is not null
    and ${c}.org_id = ${ag}.org_id and ${ownerReadsSql(ch, sql`${ag}.owner_user_id`)}
    and (${c}.id = any(${called})
      or ${c}.dm_key = ${personalDmKeySql(a)}
      or (${c}.kind = 'dm' and ${half("dms")})
      or (${c}.kind <> 'dm' and ${half("channels")})))`;
}

/** SQL: the DM key of the personal agent row `a` with its owner (`personAgentDmKey`: `a:` sorts before `u:`). */
const personalDmKeySql = (a: string) => {
  const ag = sql.raw(a);
  return sql`('a:' || ${ag}.id::text || '|u:' || ${ag}.owner_user_id)`;
};

const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/**
 * Of `ids`, the conversations every one of `readers` reads (ADR 0017, ADR 0283 §5): a public channel, which anyone in
 * the workspace may open, or one each of them reads (`channelReaderSql`). No reader: none, since what nobody is known to
 * read is not narrowed for anyone.
 */
export async function readByEvery(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  readers: readonly string[],
): Promise<string[]> {
  if (ids.length === 0 || readers.length === 0) return [];
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select c.id from ${channels} c
      where c.org_id = ${orgId}::uuid and c.id = any(${uuidArray(ids)})
        and ((c.kind = 'channel' and c.visibility = 'public') or not exists (
          select 1 from unnest(${`{${readers.join(",")}}`}::text[]) rd(user_id)
          where not ${channelReaderSql(sql`c.id`, sql`rd.user_id`)}))`),
  );
  return rows.map((r) => r.id);
}

/** Of `ids`, the conversations every person who may read every one of `anchors` also reads (`readByEvery`). */
export async function readByEveryReaderOf(
  db: Executor,
  orgId: string,
  ids: readonly string[],
  anchors: readonly string[],
): Promise<string[]> {
  if (ids.length === 0 || anchors.length === 0) return [];
  return readByEvery(db, orgId, ids, await audienceOfAnchors(db, orgId, anchors));
}

/**
 * Everyone of `orgId` who may read the conversation `channelId` now or by joining it (ADR 0283 §5): who reads it
 * (`everyReaderSql`, the whole workspace for a public channel) and, for a private channel limited to roles (ADR 0125),
 * whoever holds one of them, who may join and read its history. A subquery of `user_id`.
 */
export const anchorReadersSql = (orgId: SQL, channelId: SQL): SQL => sql`(${everyReaderSql(orgId, channelId)}
  union select ar_r.user_id from organization_member_roles ar_r join ${channels} ar_c on ar_c.id = ${channelId}
    where ar_r.org_id = ${orgId} and ar_c.visibility = 'private' and cardinality(ar_c.audience_role_ids) > 0
      and ar_r.role_id = any(ar_c.audience_role_ids))`;

/**
 * Who reads where a run's answer goes (`anchors`), as a sorted list of people: everyone who reads one of them or may
 * join it and read its history (`anchorReadersSql`; for a public channel the whole workspace, listed by name, so a new
 * member is someone new). Taken once per run before its context is read (`ensurePersonalAudience`), narrowed for
 * exactly them (`personalScopeOf`), and compared at every delivery (`personalAudienceRefusal`).
 */
export async function audienceOfAnchors(db: Executor, orgId: string, anchors: readonly string[]): Promise<string[]> {
  if (anchors.length === 0) return [];
  const org = sql`${orgId}::uuid`;
  const rows = rowsOf<{ user_id: string }>(
    await db.execute(
      sql`select distinct au.user_id from (${sql.join(
        anchors.map((anchor) => sql`select user_id from ${anchorReadersSql(org, sql`${anchor}::uuid`)} ax`),
        sql` union `,
      )}) au order by au.user_id`,
    ),
  );
  return rows.map((r) => r.user_id);
}

/**
 * Whether `now` reaches someone `then` didn't (ADR 0283 §5): a reader joined where the answer goes, or a broader chain
 * joined the run, after its context was read for the narrower audience.
 */
export const audienceWidened = (then: readonly string[], now: readonly string[]) => {
  const was = new Set(then);
  return now.some((id) => !was.has(id));
};

/**
 * Serializes a personal agent's delivery with every write that may widen who reads a conversation (ADR 0283 §5): the
 * delivery takes this workspace lock exclusively in its own transaction, and the `personal_audience_lock` triggers
 * take it shared on new members, roles, visibility, consultations, a task's or a file's audience. Until the
 * transaction ends.
 */
export async function lockAudience(db: Executor, orgId: string) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`audience:${orgId}`}, 0))`);
}

/**
 * A personal agent's run's audience (`agent_runs.personal_audience`), taken as its run starts: before its context is
 * read, so what it reads is narrowed for exactly these people and never for a list taken later. One it already kept
 * (an earlier start, or words held to an audience it took in before it started: `absorbMessages`) keeps only the
 * people in both, so a start never widens it. Null for any other run.
 */
export async function ensurePersonalAudience(
  db: Executor,
  run: { orgId: string; id: string; agentId: string },
): Promise<string[] | null> {
  const [row] = rowsOf<{ audience: string[] | null; scope: string }>(
    await db.execute(sql`select r.personal_audience as audience, a.scope from ${schema.agentRuns} r
      join ${agents} a on a.id = r.agent_id where r.org_id = ${run.orgId}::uuid and r.id = ${run.id}::uuid`),
  );
  if (!row || row.scope !== "personal") return null;
  const { anchorsOfRun } = await import("./consultation-audience");
  const audience = await audienceOfAnchors(db, run.orgId, await anchorsOfRun(db, run.orgId, run.id));
  const { absorb } = await import("./provenance");
  await absorb(db, run.orgId, run.id, { audience });
  const kept = (await storedAudience(db, run.orgId, run.id)) ?? audience;
  // Held words it took in before it started (its trigger, its inbox): narrower than where it answers, it reached them.
  if (row.audience && audience.some((id) => !kept.includes(id)))
    await db.execute(sql`update ${schema.agentRuns} set personal_reached = true
      where org_id = ${run.orgId}::uuid and id = ${run.id}::uuid`);
  return kept;
}

/**
 * What a transaction read of runs' stored audiences, so one delivery reads it once (its lock, its check, its message).
 * Only within a transaction, and cleared by every absorb in it (`forgetStoredAudiences`). The database checks every held
 * write against its current rows anyway (`personal_audience_gate`): a reading here only words a refusal sooner.
 */
const readInTx = new WeakMap<object, Map<string, string[] | null>>();

/** Drops what `tx` remembered of stored audiences: a run's audience was just narrowed in it. */
export const forgetStoredAudiences = (tx: Executor) => readInTx.delete(tx as object);

/**
 * A run held for the refusals (ADR 0283 §13, fourteenth round): its stored audience when it reached something private
 * from outside its own conversation (`agent_runs.personal_reached`), else null. Every refusal (the gateway's, and each
 * tool's own) keys on this; the gates and the readers keep keying on `storedAudience`. One statement, as that one.
 */
export async function heldReached(db: Executor, orgId: string, runId: string): Promise<string[] | null> {
  if (!UUID.test(runId)) return null;
  const [row] = rowsOf<{ audience: string[] | null; reached: boolean | string }>(
    await db.execute(sql`select personal_audience as audience, personal_reached as reached from ${schema.agentRuns}
      where org_id = ${orgId}::uuid and id = ${runId}::uuid`),
  );
  return row && (row.reached === true || row.reached === "t") ? (row.audience ?? []) : null;
}

/** What the read doors know of a run that reads (`markReached`): its conversation, and whether it is a personal agent's. */
interface ReaderFacts {
  channelId: string;
  /** Its thread: with the channel's top level, its own conversation (outside an agents' DM). */
  threadRootId?: string;
  triggerMessageId?: string;
  /** Whether its channel is a DM between agents only, where only its own thread is its conversation. */
  agentsDm?: boolean;
  /** Unknown until the run's agent was read: `readerFacts` reads it only when a read takes in something from elsewhere. */
  personal?: boolean;
}
const readers = new Map<string, ReaderFacts>();
const READERS_KEPT = 5_000;

/** Records a run's facts as it starts (`executor`): the doors then read none of them again. */
export function rememberReader(runId: string, facts: ReaderFacts) {
  if (readers.size >= READERS_KEPT) readers.delete(readers.keys().next().value as string);
  readers.set(runId, { ...readers.get(runId), ...facts });
}

/** A run's facts for the read doors: remembered, else read once (a run keeps its agent and its conversation). */
export async function readerFacts(db: Executor, orgId: string, runId: string): Promise<ReaderFacts | null> {
  const known = readers.get(runId);
  if (known?.personal !== undefined && known.agentsDm !== undefined && known.threadRootId) return known;
  if (!UUID.test(runId)) return null;
  const [row] = rowsOf<{
    channel_id: string;
    thread_root_id: string;
    trigger_message_id: string;
    personal: boolean | string;
    agents_dm: boolean | string;
  }>(
    await db.execute(sql`select r.channel_id, r.thread_root_id, r.trigger_message_id, a.scope = 'personal' as personal,
        coalesce(c.kind = 'dm' and c.dm_key is not null and position('u:' in c.dm_key) = 0, true) as agents_dm
      from ${schema.agentRuns} r join ${agents} a on a.org_id = r.org_id and a.id = r.agent_id
      left join ${schema.channels} c on c.id = r.channel_id
      where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid`),
  );
  if (!row) return null;
  const facts = {
    channelId: row.channel_id,
    threadRootId: row.thread_root_id,
    triggerMessageId: row.trigger_message_id,
    personal: row.personal === true || row.personal === "t",
    agentsDm: row.agents_dm === true || row.agents_dm === "t",
  };
  rememberReader(runId, facts);
  return facts;
}

/** A conversation read as a place: a channel's top level (no thread root) or one of its threads. */
export interface ReadPlace {
  channelId: string | null | undefined;
  threadRootId?: string | null;
}

type Ids = readonly (string | null | undefined)[];

/** What a read took in, by where it came from (`markReached`). */
export interface ReadSources {
  /** Conversations read as places. */
  places?: readonly ReadPlace[];
  /** Channels read at their top level (`places` without a thread). */
  channels?: Ids;
  /**
   * Records read, each placed by its own row: messages, runs, files, approvals, outcomes, consultations. One that
   * resolves to none counts as reached (fail closed).
   */
  refs?: Ids;
  /** As `refs`, by kind (callers that know it). */
  runs?: Ids;
  messages?: Ids;
  artifacts?: Ids;
  /** A source that can't be placed: fail closed. */
  unknown?: boolean;
  /**
   * Consultations whose question alone was read (nineteenth round): placed where it was asked from, reaching when its
   * asker had reached something as it asked (`agent_consultations.asker_reached`).
   */
  questions?: Ids;
}

/** Whether `place` is plainly run `facts`'s own conversation, by what the doors know without a statement. */
export function ownPlace(facts: ReaderFacts | undefined, place: ReadPlace): boolean {
  if (!facts || facts.agentsDm !== false || !facts.threadRootId) return false;
  // Any thread of its own channel: the same readers (seventeenth round, R4). An agents' DM never gets here.
  return place.channelId === facts.channelId;
}

/** The facts the doors remember of run `runId`, for `ownPlace` (none read). */
export const knownReader = (runId: string) => readers.get(runId);

/**
 * Marks run `runId` as having reached something private from outside its own conversation (`run_reach`, ADR 0283 §13,
 * fourteenth and fifteenth rounds), when it is a personal agent's run and these sources include such a thing. Nothing
 * for any other run, and no statement when every source is plainly its own conversation's. A source id that isn't one
 * (malformed) can't be placed: reached.
 */
export async function markReached(db: Executor, orgId: string, runId: string | null, read: ReadSources) {
  if (!runId) return;
  let malformed = false;
  const ids = (xs?: Ids) => [
    ...new Set(
      (xs ?? []).filter((x): x is string => {
        if (x === null || x === undefined) return false;
        if (UUID.test(x)) return true;
        malformed = true;
        return false;
      }),
    ),
  ];
  const refs = [
    ...new Set([...ids(read.refs), ...ids(read.runs), ...ids(read.messages), ...ids(read.artifacts)]),
  ].filter((id) => id !== runId);
  const placed = [
    ...(read.places ?? []),
    ...(read.channels ?? []).map((channelId) => ({ channelId, threadRootId: null })),
  ];
  const places: { c: string; t: string | null }[] = [];
  for (const p of placed) {
    if (p.channelId === null || p.channelId === undefined) continue;
    if (!UUID.test(p.channelId) || (p.threadRootId && !UUID.test(p.threadRootId))) malformed = true;
    else places.push({ c: p.channelId, t: p.threadRootId ?? null });
  }
  const questions = ids(read.questions);
  const unknown = read.unknown === true || malformed;
  // Its own conversation's reads cost nothing: it is known from the run's start (`rememberReader`).
  const known = readers.get(runId);
  const own = (p: { c: string; t: string | null }) => ownPlace(known, { channelId: p.c, threadRootId: p.t });
  if (!unknown && refs.length === 0 && questions.length === 0 && places.every(own)) return;
  const reader = await readerFacts(db, orgId, runId);
  if (!reader?.personal) return;
  const elsewhere = places.filter((p) => !ownPlace(reader, { channelId: p.c, threadRootId: p.t }));
  if (!unknown && refs.length === 0 && questions.length === 0 && elsewhere.length === 0) return;
  const readPlaces = [...elsewhere, ...questions.map((q) => ({ q }))];
  await db.execute(sql`select run_reach(${runId}::uuid, ${JSON.stringify(readPlaces)}::jsonb,
    ${`{${refs.join(",")}}`}::uuid[], ${unknown})`);
}

/** A run's stored audience (`ensurePersonalAudience`), or null before it was taken. */
export async function storedAudience(db: Executor, orgId: string, runId: string): Promise<string[] | null> {
  if (!UUID.test(runId)) return null;
  const memo = "rollback" in (db as object) ? (readInTx.get(db as object) ?? new Map()) : null;
  if (memo?.has(runId)) return memo.get(runId) ?? null;
  const [row] = rowsOf<{ audience: string[] | null }>(
    await db.execute(sql`select personal_audience as audience from ${schema.agentRuns}
      where org_id = ${orgId}::uuid and id = ${runId}::uuid`),
  );
  const audience = row?.audience ?? null;
  if (memo) {
    memo.set(runId, audience);
    readInTx.set(db as object, memo);
  }
  return audience;
}

/** A personal agent as the reach reads it. */
export interface PersonalAgentReachRow {
  id: string;
  orgId: string;
  scope: "workspace" | "personal";
  ownerUserId: string | null;
  archivedAt: Date | null;
  reach: unknown;
}

async function personalAgentRow(db: Executor, orgId: string, agentId: string): Promise<PersonalAgentReachRow | null> {
  // An agent's scope never changes: a workspace agent is told apart by the process's agent cache, which the run path
  // holds warm, with no statement. A personal agent's row is read fresh (its owner, its reach, whether it's archived).
  const { getAgentCached } = await import("../agents");
  const cached = await getAgentCached(db as Database, orgId, agentId).catch(() => null);
  if (cached && cached.scope !== "personal") {
    return {
      id: cached.id,
      orgId: cached.orgId,
      scope: cached.scope,
      ownerUserId: cached.ownerUserId,
      archivedAt: cached.archivedAt,
      reach: cached.reach,
    };
  }
  const [row] = rowsOf<{
    id: string;
    org_id: string;
    scope: "workspace" | "personal";
    owner_user_id: string | null;
    archived_at: Date | null;
    reach: unknown;
  }>(
    await db.execute(sql`select a.id, a.org_id, a.scope, a.owner_user_id, a.archived_at, a.reach from ${agents} a
      where a.org_id = ${orgId}::uuid and a.id = ${agentId}::uuid`),
  );
  return row
    ? {
        id: row.id,
        orgId: row.org_id,
        scope: row.scope,
        ownerUserId: row.owner_user_id,
        archivedAt: row.archived_at,
        reach: row.reach,
      }
    : null;
}

/** Whether `agentId` is a personal agent (ADR 0283 §1), read from its row. */
export async function isPersonalAgentId(db: Executor, orgId: string, agentId: string) {
  return (await personalAgentRow(db, orgId, agentId))?.scope === "personal";
}

/** A personal agent's owner (null once its owner's account is gone: it is archived), or null for any other agent. */
export async function personalOwnerOf(
  db: Executor,
  orgId: string,
  agentId: string,
): Promise<{ owner: string | null } | null> {
  const row = await personalAgentRow(db, orgId, agentId);
  return row?.scope === "personal" ? { owner: row.ownerUserId } : null;
}

/**
 * Every conversation a personal agent may read by its owner's reach and its settings, before narrowing (ADR 0283 §5):
 * `called` are where its owner called it (read whatever the settings, while its owner reads them).
 */
export async function personalReach(
  db: Executor,
  agent: Pick<PersonalAgentReachRow, "id" | "orgId">,
  called: readonly string[],
): Promise<string[]> {
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select ch.id from ${agents} a join ${channels} ch on ch.org_id = a.org_id
      where a.org_id = ${agent.orgId}::uuid and a.id = ${agent.id}::uuid
        and ${personalReachSql("a", "ch", uuidArray(called))}`),
  );
  return rows.map((r) => r.id);
}

/** What a personal agent reads in one run (`personalScopeOf`). */
export interface PersonalScope {
  /** Its owner, the only person behind its runs. */
  owner: string;
  /** The conversations it may read now, narrowed for where its answer is read. */
  channels: string[];
  /** Its owner alone reads where its answer goes (their DM with it): no narrowing applied. */
  alone: boolean;
}

/**
 * What a personal agent reads in a run in `channelId` (ADR 0283 §5, §13), or null for any other agent:
 * - where its answer is read: the run's conversation, or for a run in the agents' DM (a consultation or a note from
 *   another agent), where each chain of questions started (`consultationOrigins`). None found: the run's conversation
 *   alone.
 * - its owner must be the person behind the run (`personBehindCall`); otherwise (a routine of someone else, nobody
 *   behind it) it reads the run's conversation alone.
 * - in its DM with its owner (one person, no other agent: `soleReader`) the whole `personalReach`; anywhere others read,
 *   what every reader there may read (`readByEveryReaderOf`).
 */
export async function personalScopeOf(
  db: Executor,
  run: { orgId: string; agentId: string; channelId: string; runId?: string | null },
): Promise<PersonalScope | null> {
  const agent = await personalAgentRow(db, run.orgId, run.agentId);
  if (agent?.scope !== "personal") return null;
  const owner = agent.ownerUserId;
  const [here] = await db
    .select({ id: channels.id, kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(sql`${channels.orgId} = ${run.orgId}::uuid and ${channels.id} = ${run.channelId}::uuid`);
  const { isAgentOnlyDm } = await import("../dms");
  const agentsDm = here ? isAgentOnlyDm(here) : false;
  const hereOnly = (ownerId: string) => ({ owner: ownerId, channels: agentsDm && here ? [here.id] : [], alone: false });
  if (!owner || agent.archivedAt || !here) return hereOnly(owner ?? "");
  // A routine of its owner's (ADR 0283 §14): nobody is behind its run (ADR 0053), and it reads its personal reach
  // narrowed by where it reports, the run's anchor (`anchorsOfRun`: the brief's `deliverTo`), as a reply's is.
  const routine = run.runId ? await ownersRoutineReport(db, run.orgId, run.runId, owner, here.dmKey) : null;
  if (routine) {
    const reach = await personalReach(db, agent, [routine]);
    const { soleReader } = await import("../right-hand");
    const alone = (await soleReader(db, routine, agent.id)) === owner;
    const readers =
      (run.runId ? await storedAudience(db, run.orgId, run.runId) : null) ??
      (await audienceOfAnchors(db, run.orgId, [routine]));
    return { owner, channels: alone ? reach : await readByEvery(db, run.orgId, reach, readers), alone };
  }
  const behind = run.runId ? await personBehindRun(db, run.orgId, run.runId) : null;
  if (behind !== owner) {
    // Nobody the agent works for read here: at most the conversation it is in, when its owner reads it.
    const own = agentsDm ? [] : await personalReach(db, agent, [here.id]);
    return { owner, channels: agentsDm ? [here.id] : own.filter((id) => id === here.id), alone: false };
  }
  let anchors: string[] = [here.id];
  if (agentsDm) {
    const { consultationOrigins } = await import("../consultations");
    anchors = run.runId ? await consultationOrigins(db, run.orgId, run.runId) : [];
    if (anchors.length === 0) return hereOnly(owner);
  }
  const reach = await personalReach(db, agent, anchors);
  const { soleReader } = await import("../right-hand");
  const alone = anchors.length === 1 && (await soleReader(db, anchors[0] as string, agent.id)) === owner;
  // Narrowed for the people taken before its context was read, when the run has them; else for who reads now.
  const readers =
    (run.runId ? await storedAudience(db, run.orgId, run.runId) : null) ??
    (await audienceOfAnchors(db, run.orgId, anchors));
  const readable = alone ? reach : await readByEvery(db, run.orgId, reach, readers);
  return { owner, channels: [...new Set([...(agentsDm ? [here.id] : []), ...readable])], alone: alone && !agentsDm };
}

/**
 * Where a personal agent's routine run reports (ADR 0283 §14), when the run is in its routine's room and the routine
 * is its owner's (the brief's creator, set by the server as it fired): the conversation of its `deliverTo`. Null for any
 * other run.
 */
async function ownersRoutineReport(
  db: Executor,
  orgId: string,
  runId: string,
  owner: string,
  roomKey: string | null,
): Promise<string | null> {
  const { isRoutineRoomKey } = await import("../routine-brief");
  if (!UUID.test(runId) || !isRoutineRoomKey(roomKey)) return null;
  const [run] = await db
    .select({ triggerMessageId: schema.agentRuns.triggerMessageId })
    .from(schema.agentRuns)
    .where(sql`${schema.agentRuns.orgId} = ${orgId}::uuid and ${schema.agentRuns.id} = ${runId}::uuid`);
  if (!run) return null;
  const { routineBriefOfRun } = await import("../background");
  const brief = await routineBriefOfRun(db, { orgId, triggerMessageId: run.triggerMessageId });
  if (!brief || brief.creatorUserId !== owner) return null;
  const { anchorsOfRun } = await import("./consultation-audience");
  const [anchor] = await anchorsOfRun(db, orgId, runId);
  return anchor ?? null;
}

/** The person behind a run (ADR 0053), or null: a routine's, an unattended one's. */
async function personBehindRun(db: Executor, orgId: string, runId: string) {
  if (!UUID.test(runId)) return null;
  const { personBehindCall } = await import("../requester");
  return personBehindCall({ db, orgId, runId, triggerMessageId: "" });
}

/**
 * Of these messages, the ones a personal agent never reads (ADR 0283 §5): marked confidential themselves
 * (`meta.confidential`) or under a root that is a confidential thread now (`confidential_threads`).
 */
export async function confidentialMessageIds(db: Executor, orgId: string, ids: readonly string[]) {
  const wanted = ids.filter((id) => UUID.test(id));
  if (wanted.length === 0) return new Set<string>();
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select m.id from ${schema.messages} m
      where m.org_id = ${orgId}::uuid and m.id = any(${uuidArray(wanted)}) and ${sealedMessageSql("m")}`),
  );
  return new Set(rows.map((r) => r.id));
}

/** The DM key of a personal agent with its owner, for callers that hold both. */
export const ownerDmKey = (ownerUserId: string, agentId: string) => personAgentDmKey(ownerUserId, agentId);

/** Adding a personal agent to a conversation (ADR 0283 §5): it reads its owner's reach, never a membership of its own. */
export const noPersonalMembership = () =>
  new ValidationError(
    "A personal agent is in no channel: it reads what its owner reads, where they let it",
    "personal_agent.no_membership",
  );

/** SQL: a message row `m` a personal agent never reads, marked itself or under a confidential thread now. */
export const sealedMessageSql = (m: string) => {
  const r = sql.raw(m);
  return sql`((${r}.meta ->> 'confidential')::boolean is true
    or exists (select 1 from ${schema.confidentialThreads} sm_ct where sm_ct.org_id = ${r}.org_id
      and sm_ct.root_message_id = coalesce(${r}.thread_id, ${r}.id)))`;
};

/** How many source ids a summary keeps (`summaries.ts`): one at it may cover messages it no longer names. */
const SUMMARY_SOURCES_KEPT = 200;

/**
 * SQL: a memory item `ci` derived from confidential text (ADR 0283 §5, ADR 0190), which a personal agent never reads:
 * the summary of a thread that is confidential now (sealing archives it, but its id may have been seen before), or an
 * item any of whose sources is a sealed message. Checked at read, so a thread marked after the item was made counts.
 * A summary whose sources can't all be known is left out too: a period's (up to 500 messages, 200 ids kept), and a
 * thread's that names none or is at the 200 ids it keeps.
 */
export const sealedItemSql = (ci: string) => {
  const r = sql.raw(ci);
  return sql`(${r}.kind = 'period_summary'
    or (${r}.kind = 'thread_summary' and (cardinality(${r}.source_ids) = 0
      or cardinality(${r}.source_ids) >= ${sql.raw(String(SUMMARY_SOURCES_KEPT))}))
    or (${r}.kind = 'thread_summary' and ${r}.scope_type = 'thread' and exists (
      select 1 from ${schema.confidentialThreads} si_ct where si_ct.org_id = ${r}.org_id
        and si_ct.root_message_id::text = ${r}.scope_id))
    or exists (select 1 from ${schema.messages} si_m where si_m.org_id = ${r}.org_id
      and si_m.id = any(${r}.source_ids) and ${sealedMessageSql("si_m")}))`;
};

/** Of these memory items, the ones derived from confidential text (`sealedItemSql`). */
export async function sealedItemIds(db: Executor, orgId: string, ids: readonly string[]) {
  const wanted = ids.filter((id) => UUID.test(id));
  if (wanted.length === 0) return new Set<string>();
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select ci.id from ${schema.contextItems} ci
      where ci.org_id = ${orgId}::uuid and ci.id = any(${uuidArray(wanted)}) and ${sealedItemSql("ci")}`),
  );
  return new Set(rows.map((r) => r.id));
}

/** Whether `owner` reads the conversation `channelId` as themselves (`ownerReadsSql`): never only as an admin. */
export async function ownerReadsChannel(db: Executor, orgId: string, owner: string, channelId: string) {
  const [row] = rowsOf<{ yes: boolean | string }>(
    await db.execute(sql`select exists (select 1 from ${channels} orc where orc.org_id = ${orgId}::uuid
      and orc.id = ${channelId}::uuid and ${ownerReadsSql("orc", sql`${owner}::text`)}) as yes`),
  );
  return row?.yes === true || row?.yes === "t";
}

/**
 * The people a delivered message is for (ADR 0283 §5, §13): the readers checked when it was written
 * (`messages.audience`, stored by `gateMessage` for any message held to an audience: a personal agent's, a run that
 * took in its words, `say_now`, a relayed answer or notice, with or without a run). What is fanned out after the
 * commit (a live socket, a conversation list's line, a notification and its push) reaches only them, so nobody who
 * joined meanwhile. Null for any other message, which keeps its own rules. A message already delivered stays in the
 * conversation's history afterwards, as one its owner wrote would (an accepted limitation, ADR 0283 "Phase 2 review
 * fixes, third round").
 */
export async function deliveredAudience(db: Executor, orgId: string, messageId: string): Promise<Set<string> | null> {
  if (!UUID.test(messageId)) return null;
  const [row] = rowsOf<{ audience: string[] | null }>(
    await db.execute(sql`select m.audience from ${schema.messages} m
      where m.org_id = ${orgId}::uuid and m.id = ${messageId}::uuid`),
  );
  return row?.audience ? new Set(row.audience) : null;
}
