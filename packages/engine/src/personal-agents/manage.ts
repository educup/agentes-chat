import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import type { AgentAppearance } from "../appearance";
import { isPersonalAgent, ownsAgent, watchesPersonalAgent } from "../audience";
import { recordAudit } from "../audit";
import { autonomySettings } from "../autonomy-settings";
import { caches } from "../cache";
import { confidentialThreadSql } from "../confidential";
import { ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { publishAgentsChanged } from "../events";
import { can, getMembership, type Membership, requireActiveMembership } from "../organizations";
import { ownerReadsSql, type PersonalReachSettings, parseReachSettings, reachSettingsOf, reachSummary } from "./reach";

const { agents, organizationSettings } = schema;
type AgentRow = typeof agents.$inferSelect;

/*
 * Personal agents (ADR 0283): who makes them, how many, and what admins may do with one (hold it, release it, delete
 * it). An agent's scope is a column (`agents.scope`); everything that reads the audience already answers "only its
 * owner" for one (the check constraint `agents_personal_shape`).
 */

/**
 * How many one person may have (ADR 0283 §2, decided on review): 25 live personal agents, of which at most 10 external
 * (counted once external agents can be personal, a later phase), 20 made a day, and 50 active routines across them
 * (routines on personal agents are a later phase).
 */
export const PERSONAL_LIMITS = { perPerson: 25, external: 10, perDay: 20, routines: 50 } as const;

/** The workspace's switches for personal agents, each at its default when missing (ADR 0283 §9). */
export interface PersonalAgentSettings {
  /** Members may create personal agents; off holds every one, computed at read. On by default. */
  enabled: boolean;
  /** Personal agents may think on the workspace's key (the Model Gateway reads it). Off by default. */
  workspaceKey: boolean;
  /**
   * What each person may spend a month on personal agents on the workspace's key, in nano-USD (ADR 0283 §8); null: no
   * cap of its own (the person's limit of ADR 0141 still counts it). Checked before each call with the owner's keys.
   */
  monthlyBudgetNanoUsd: number | null;
  /** How many live personal agents one person may have, at most `PERSONAL_LIMITS.perPerson`; null: that many. */
  perPerson: number | null;
}

/** A stored per-person limit that is a whole number from 1 to `PERSONAL_LIMITS.perPerson`, else none. */
const perPersonOf = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= PERSONAL_LIMITS.perPerson ? v : null;

/** A stored monthly budget that is a whole, non-negative number of nano-USD, else none. */
const budgetOf = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** `organization_settings.personal_agents` with its defaults (`schema.PersonalAgentSettings` as stored). */
export function personalAgentSettingsOf(
  stored: schema.PersonalAgentSettings | null | undefined,
): PersonalAgentSettings {
  return {
    enabled: stored?.enabled !== false,
    workspaceKey: stored?.workspaceKey === true,
    monthlyBudgetNanoUsd: budgetOf(stored?.monthlyBudgetNanoUsd),
    perPerson: perPersonOf(stored?.perPerson),
  };
}

/** How many live personal agents one person may have in this workspace: its own limit, never above the server's. */
export const personalAgentCap = (settings: Pick<PersonalAgentSettings, "perPerson">) =>
  Math.min(PERSONAL_LIMITS.perPerson, settings.perPerson ?? PERSONAL_LIMITS.perPerson);

/** The workspace's switches for personal agents (no row: the defaults). */
export async function personalAgentSettings(db: Executor, orgId: string): Promise<PersonalAgentSettings> {
  const [row] = await db
    .select({ personalAgents: organizationSettings.personalAgents })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  return personalAgentSettingsOf(row?.personalAgents);
}

/** SQL: personal agents are off in the workspace `org` (`personal_agents.enabled` false), which holds every one. */
export const personalAgentsOffSql = (org: ReturnType<typeof sql>) =>
  sql<boolean>`coalesce((select (os.personal_agents ->> 'enabled')::boolean = false
    from ${organizationSettings} os where os.org_id = ${org}), false)`;

/**
 * Whether this member may make a personal agent now (ADR 0283 §2): any member (no role key), while the workspace's
 * switch is on, under their limits: 25 live ones and 20 made in the last 24 hours. Throws the refusal; the membership
 * otherwise.
 */
export async function assertMayCreatePersonalAgent(
  db: Executor,
  actorId: string,
  orgId: string,
  options: { external?: boolean } = {},
): Promise<Membership> {
  const membership = await requireActiveMembership(db as Database, actorId, orgId);
  if (!(await personalAgentSettings(db, orgId)).enabled) {
    throw new ForbiddenError("Personal agents are off in this workspace", "personal_agent.disabled");
  }
  await assertPersonalAgentCapacity(db, actorId, orgId, true, options);
  return membership;
}

/** The caller holds the workspace handle lock through the create or restore. */
export async function assertPersonalAgentCapacity(
  db: Executor,
  actorId: string,
  orgId: string,
  creating: boolean,
  /** An external one (ADR 0283 §10): at most `PERSONAL_LIMITS.external` of the live ones are external. */
  options: { external?: boolean } = {},
) {
  const [counts] = rowsOf<{ live: number; today: number; external: number }>(
    await db.execute(sql`select
        count(*) filter (where a.archived_at is null and a.deleted_at is null)::int as live,
        count(*) filter (where a.archived_at is null and a.deleted_at is null and a.external)::int as external,
        count(*) filter (where a.created_at > now() - interval '24 hours')::int as today
      from ${agents} a
      where a.org_id = ${orgId}::uuid and a.scope = 'personal' and a.owner_user_id = ${actorId}`),
  );
  // The workspace may lower the 25 (ADR 0283 §9, "the limit per person"); one lowered under what someone has archives
  // nothing, it only stops a new one or a restore.
  const cap = personalAgentCap(await personalAgentSettings(db, orgId));
  if ((counts?.live ?? 0) >= cap) {
    throw new TooManyError(
      `You already have ${cap} personal agents: archive one to make another`,
      "personal_agent.limit",
      { limit: cap },
    );
  }
  if (options.external && (counts?.external ?? 0) >= PERSONAL_LIMITS.external) {
    throw new TooManyError(
      `You already have ${PERSONAL_LIMITS.external} personal external agents: archive one to add another`,
      "personal_agent.external_limit",
      { limit: PERSONAL_LIMITS.external },
    );
  }
  if (creating && (counts?.today ?? 0) >= PERSONAL_LIMITS.perDay) {
    throw new TooManyError(
      `You made ${PERSONAL_LIMITS.perDay} personal agents in the last day: try again tomorrow`,
      "personal_agent.daily_limit",
      { limit: PERSONAL_LIMITS.perDay },
    );
  }
}

/**
 * Workspace runs keep their ordinary admission. A personal run takes only its owner's unsealed messages, or a question
 * or note another agent asked it for its owner (ADR 0283 §13, `personalConsultationSql`). Read at delivery time as
 * well as admission: a thread may have been sealed after enqueueing.
 */
export const personalMessageSql = (agentId: SQL, org: SQL, id: SQL, runRoot?: SQL) =>
  sql`not exists (
    select 1 from ${agents} pa where pa.id = ${agentId} and pa.org_id = ${org} and pa.scope = 'personal'
    and not exists (
      select 1 from ${schema.messages} pm where pm.id = ${id} and pm.org_id = pa.org_id
        and pa.archived_at is null and pa.admin_hold_at is null and pa.operator_hold_at is null
        and not ${personalAgentsOffSql(org)}
        and pm.deleted_at is null and not coalesce(pm.meta->'confidential' = 'true'::jsonb, false)
        and not ${confidentialThreadSql(org, sql`coalesce(pm.thread_id, pm.id)`)}
        and not ${runRoot ? confidentialThreadSql(org, runRoot) : sql`false`}
        and ((pm.author_type = 'person' and pm.author_user_id = pa.owner_user_id)
          or ${personalConsultationSql("pa", "pm")})
    )
  )`;

/**
 * SQL: the message row `pm` is a question or a note (`ask_agent`, `tell_agent`) to the personal agent row `pa`, asked
 * for its owner (ADR 0283 §13): its consultation row names it as the target and its owner as the person behind the
 * asking run (`forUserId`, persisted when it was asked), the message is in their two agents' DM, written by the asker,
 * and the asking run's thread isn't confidential. Nothing else another agent writes admits a personal run.
 */
export const personalConsultationSql = (pa: string, pm: string) => {
  const a = sql.raw(pa);
  const m = sql.raw(pm);
  return sql`(${m}.author_type = 'agent' and exists (
    select 1 from ${schema.agentConsultations} pq join ${schema.agentRuns} pr on pr.id = pq.asker_run_id
      join ${schema.channels} pc on pc.id = ${m}.channel_id
    where pq.org_id = ${a}.org_id and pq.message_id = ${m}.id and pq.target_agent_id = ${a}.id
      and pq.for_user_id = ${a}.owner_user_id and pq.asker_agent_id = ${m}.author_agent_id
      and pq.channel_id = ${m}.channel_id and pc.kind = 'dm' and pc.dm_key not like '%u:%'
      and not ${confidentialThreadSql(sql`${a}.org_id`, sql`pr.thread_root_id`)}))`;
};

/** Who talks to a personal agent, who edits it and whether others consult it are fixed (ADR 0283 §1). */
export const ownerOnlyRefusal = () =>
  new ForbiddenError("A personal agent talks only to its owner, who alone edits it", "personal_agent.owner_only");

/**
 * What its owner changes of a personal agent (ADR 0283 §2): name, handle, role, instructions, its look and its model.
 * Its key is the owner's own (a later phase), never a named workspace key; no budget, owner or brakes of an admin's.
 */
export const PERSONAL_OWNER_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "handle",
  "role",
  "instructions",
  "model",
  "credentialId",
  "mediaReplies",
]);

/** A personal agent's row as the admin actions read it. */
async function personalAgentRow(db: Executor, orgId: string, agentId: string) {
  const [row] = await db
    .select({
      id: agents.id,
      name: agents.name,
      scope: agents.scope,
      ownerUserId: agents.ownerUserId,
      ownerRoleId: agents.ownerRoleId,
      adminHoldAt: agents.adminHoldAt,
      archivedAt: agents.archivedAt,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  return row ?? null;
}

/**
 * The gate of what admins do with someone's personal agent (ADR 0283 §9): `administrator` or `manage_agents`
 * (`watchesPersonalAgent`). 404 for an agent that isn't personal (they manage those as any workspace agent), 403 for
 * anyone else.
 */
async function requirePersonalAgentAdmin(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const agent = await personalAgentRow(db, orgId, agentId);
  if (!agent || !isPersonalAgent(agent)) throw new NotFoundError("Agent not found");
  if (!watchesPersonalAgent(agent, membership)) {
    if (agent.ownerUserId !== actorId) throw new NotFoundError("Agent not found");
    throw new ForbiddenError();
  }
  return agent;
}

/**
 * An admin holds a personal agent, or lets it go (ADR 0283 §9): held, it starts nothing (`standingRefusal`), what it
 * is doing stops at its next model or tool call, and its owner reads who held it and can't lift it. Audited
 * `agent.admin_held` / `agent.admin_released`; its owner told once each way.
 */
export async function setPersonalAgentHold(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  agentId: string,
  held: boolean,
) {
  const { db } = deps;
  const agent = await requirePersonalAgentAdmin(db, actorId, orgId, agentId);
  if (!!agent.adminHoldAt === held) return { heldAt: agent.adminHoldAt, heldBy: held ? actorId : null };
  const [row] = await db
    .update(agents)
    .set(held ? { adminHoldAt: sql`now()`, adminHoldBy: actorId } : { adminHoldAt: null, adminHoldBy: null })
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)))
    .returning({ heldAt: agents.adminHoldAt, heldBy: agents.adminHoldBy });
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: held ? "agent.admin_held" : "agent.admin_released",
    target: { type: "agent", id: agentId },
    details: { name: agent.name },
  });
  caches.standing.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:${agentId}`);
  await tellOwner(deps, orgId, agent, held ? "held" : "released", actorId);
  await publishAgentsChanged(deps.pubsub, orgId, agent);
  return { heldAt: row?.heldAt ?? null, heldBy: row?.heldBy ?? null };
}

/**
 * Who may archive, bring back or delete this agent when it is personal (ADR 0283 §2, §9): its owner archives and
 * restores it; its owner or an admin deletes it. Null: it isn't personal, the caller's own gate decides.
 */
export async function personalAgentRemover(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  what: "archive" | "unarchive" | "delete",
): Promise<{ byAdmin: boolean; name: string; ownerUserId: string | null } | null> {
  const agent = await personalAgentRow(db, orgId, agentId);
  if (!agent || !isPersonalAgent(agent)) return null;
  const membership = await getMembership(db, actorId, orgId);
  if (!membership) throw new ForbiddenError();
  const owns = ownsAgent(agent, actorId, membership.roleIds);
  if (owns) return { byAdmin: false, name: agent.name, ownerUserId: agent.ownerUserId };
  if (what === "delete" && watchesPersonalAgent(agent, membership)) {
    return { byAdmin: true, name: agent.name, ownerUserId: agent.ownerUserId };
  }
  if (!watchesPersonalAgent(agent, membership)) throw new NotFoundError("Agent not found");
  // Admins can hold a personal agent, while only its owner can archive or restore it.
  throw new ForbiddenError();
}

/**
 * Tells a personal agent's owner what an admin did with it (`personal_agent`: `held`, `released`, `deleted`), or that the
 * workspace's key it thought on is no longer lent (`workspace_key_off`, ADR 0283 §8).
 */
export async function tellOwner(
  deps: { db: Database; pubsub?: PubSub },
  orgId: string,
  agent: { id: string; name: string; ownerUserId: string | null },
  reason: "held" | "released" | "deleted" | "workspace_key_off",
  actorId: string,
) {
  if (!agent.ownerUserId || agent.ownerUserId === actorId) return;
  const { notify } = await import("../notifications");
  const text =
    reason === "held"
      ? `An administrator paused your ${agent.name}.`
      : reason === "released"
        ? `An administrator let your ${agent.name} work again.`
        : reason === "workspace_key_off"
          ? `Personal agents can no longer use the workspace's key: give your ${agent.name} another AI.`
          : `An administrator deleted your ${agent.name}.`;
  await notify(deps, {
    orgId,
    userIds: [agent.ownerUserId],
    kind: "personal_agent",
    groupKey: `personal_agent:${agent.id}:${reason}:${Date.now()}`,
    actor: { type: "user", id: actorId },
    source: { agentId: agent.id, label: agent.name },
    latest: { reason, text },
  }).catch(() => null);
}

/** Whether a member's personal agents are listed to them in full (theirs) or as a name only (someone else's). */
export const seesPersonalAgentInFull = (
  a: { scope?: string | null; ownerUserId: string | null; ownerRoleId: string | null },
  viewerId: string,
  membership: Pick<Membership, "permissions" | "roleIds"> | null,
) =>
  !isPersonalAgent(a as { scope?: "workspace" | "personal" }) ||
  ownsAgent(a, viewerId, membership?.roleIds ?? []) ||
  can(membership, "administrator") ||
  can(membership, "manage_agents");

/**
 * Someone else's personal agent as a member's apps get it with `personal=1` on `GET …/agents` (ADR 0283 §4): enough to
 * render its name, face and owner on its messages and mentions, never listed (`listed: false`), and none of its
 * settings, brain, reach or usage. The other fields hold neutral values, so an app reading every row as an agent's
 * draws it as one it may not talk to.
 */
export function personalAgentStub(
  a: Pick<AgentRow, "id" | "name" | "handle" | "ownerUserId" | "appearance" | "cededHandles">,
  ownerName: string | null,
  previousHandles: string[],
) {
  return {
    id: a.id,
    name: a.name,
    handle: a.handle,
    previousHandles,
    cededHandles: a.cededHandles,
    scope: "personal" as const,
    ownerUserId: a.ownerUserId,
    ownerName,
    ownerRoleId: null,
    role: "",
    instructions: "",
    model: "",
    hasCredential: false,
    createdAt: new Date(0).toISOString(),
    audience: { mode: "owner" as const, userIds: [], roleIds: [] },
    audienceMode: "owner" as const,
    canTalk: false,
    owns: false,
    canManage: false,
    canEdit: false,
    canManageRoutines: false,
    editors: { userIds: [], roleIds: [] },
    seesDetails: false,
    factsOnly: false,
    listed: false,
    appearance: (a.appearance ?? null) as AgentAppearance | null,
    mediaReplies: false,
    approvalsLevel: "risky" as const,
    builtin: null,
    reportsToAgentId: null,
    brakes: autonomySettings({}),
    setup: null,
  };
}

/** The names of the people who own these personal agents, by their id (for "Dot (de Ana)"). */
export async function personalOwnerNames(
  db: Executor,
  rows: readonly Pick<AgentRow, "scope" | "ownerUserId">[],
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((a) => (a.scope === "personal" && a.ownerUserId ? [a.ownerUserId] : [])))];
  if (ids.length === 0) return new Map();
  const found = await db
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(inArray(schema.users.id, ids));
  return new Map(found.map((u) => [u.id, u.name]));
}

/**
 * Its owner sets what a personal agent reads of their reach (ADR 0283 §5): channels and DMs, each `mentioned`, `all` or
 * `some`. Only its owner, never an admin, and not while it is archived. Each listed conversation must be one its owner
 * reads now and of its half (`some` channels hold no DM, `some` DMs only DMs), so a list can't probe what exists; one
 * they leave later stays listed and stops matching. Audited `agent.reach_changed` with the modes and how many, never
 * which. The next run reads it; a computer session started under other settings isn't picked up again (`promptKey`).
 */
export async function setPersonalAgentReach(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  agentId: string,
  input: unknown,
): Promise<PersonalReachSettings> {
  const { db } = deps;
  const membership = await requireActiveMembership(db, actorId, orgId);
  const agent = await personalAgentRow(db, orgId, agentId);
  if (!agent || !isPersonalAgent(agent)) throw new NotFoundError("Agent not found");
  if (!ownsAgent(agent, actorId, membership.roleIds)) throw ownerOnlyRefusal();
  if (agent.archivedAt) throw new NotFoundError("Agent not found");
  const settings = parseReachSettings(input);
  const listed = [
    ...(settings.channels.mode === "some" ? settings.channels.ids.map((id) => ({ id, dm: false })) : []),
    ...(settings.dms.mode === "some" ? settings.dms.ids.map((id) => ({ id, dm: true })) : []),
  ];
  if (listed.length > 0) {
    const ids = [...new Set(listed.map((l) => l.id))];
    const readable = rowsOf<{ id: string; kind: string }>(
      await db.execute(sql`select ch.id, ch.kind from ${schema.channels} ch
        where ch.org_id = ${orgId}::uuid and ch.id = any(${`{${ids.join(",")}}`}::uuid[])
          and ${ownerReadsSql("ch", sql`${actorId}::text`)}`),
    );
    const kinds = new Map(readable.map((r) => [r.id, r.kind]));
    if (listed.some((l) => !kinds.has(l.id) || (kinds.get(l.id) === "dm") !== l.dm)) {
      throw new ValidationError(
        "List only conversations you read: channels under channels, direct messages under dms",
        "personal_agent.reach_conversation",
      );
    }
  }
  await db.transaction(async (tx) => {
    await tx
      .update(agents)
      .set({ reach: settings, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)));
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.reach_changed",
      target: { type: "agent", id: agentId },
      details: reachSummary(settings),
    });
  });
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.scopes.deletePrefix(`${orgId}:${agentId}:`);
  await publishAgentsChanged(deps.pubsub, orgId, { scope: "personal", ownerUserId: agent.ownerUserId });
  return settings;
}

/**
 * A personal agent's reach as a viewer gets it (ADR 0283 §5, §9): its owner, the settings with their lists; an admin
 * who sees its configuration, the modes and how many, never which conversations. Null for a workspace agent.
 */
export function reachViewFor(
  a: Pick<AgentRow, "scope" | "reach" | "ownerUserId" | "ownerRoleId">,
  viewerId: string,
  roleIds: readonly string[],
) {
  if (!isPersonalAgent(a)) return null;
  const settings = reachSettingsOf(a.reach);
  return ownsAgent(a, viewerId, [...roleIds]) ? settings : reachSummary(settings);
}
