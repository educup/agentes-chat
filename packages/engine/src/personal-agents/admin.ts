import type { PubSub } from "@agenteschat/adapters";
import { type Database, rowsOf, schema, sql } from "@agenteschat/db";
import type { AgentAppearance } from "../appearance";
import { recordAudit } from "../audit";
import { brainOf } from "../brain-settings";
import type { BrainKind } from "../brains/types";
import { caches } from "../cache";
import { ForbiddenError, ValidationError } from "../errors";
import { can, type Membership, requireActiveMembership } from "../organizations";
import { monthStartUtc } from "../usage";
import {
  PERSONAL_LIMITS,
  type PersonalAgentSettings,
  personalAgentSettings,
  personalAgentSettingsOf,
  tellOwner,
} from "./manage";
import { type PersonalReachMode, reachSettingsOf } from "./reach";

const { agents, organizationSettings, usageRecords, users } = schema;

/*
 * The admins' view of personal agents (ADR 0283 §9, phase 6): Settings › Personal agents lists each member's live
 * personal agents with only what §9 allows (name, face, handle, owner, the kind of brain, where its key comes from, its
 * reach modes, the UTC days it was made and last worked, and its hold), the workspace's three switches, and each
 * person's spend on personal agents the workspace paid for this month. Never a conversation, a run, a reach list, a
 * key's name or hint, a model, a plan or an account: a test checks the answer's every key.
 */

/** Who opens the section and acts on it: `administrator`, or `manage_agents` (`watchesPersonalAgent`'s rule). */
export const watchesPersonalAgents = (membership: Pick<Membership, "permissions"> | null | undefined) =>
  can(membership, "administrator") || can(membership, "manage_agents");

async function requirePersonalAgentsAdmin(db: Database, actorId: string, orgId: string) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  if (!watchesPersonalAgents(membership)) throw new ForbiddenError();
  return membership;
}

/**
 * Where a personal agent's key comes from, as its admins may know it: the workspace's default key (`workspace`), or one
 * of its owner's own (`own`, ADR 0283 §8, the personal keys' phase: the key is named nowhere here). Null for a brain
 * that thinks elsewhere (a plan on a computer, an external agent).
 */
export type PersonalKeySource = "workspace" | "own";

/** Why a personal agent works or doesn't, as its admins read it: held by one of them, or every one off by the switch. */
export type PersonalAgentStatus = "active" | "held" | "off";

/** One personal agent in the admins' list. */
export interface PersonalAgentAdminRow {
  id: string;
  name: string;
  handle: string;
  appearance: AgentAppearance | null;
  ownerUserId: string;
  ownerName: string;
  /** The kind of brain only (`model`, `claude_code`…), never its model, plan, account or computer. */
  brain: BrainKind;
  external: boolean;
  keySource: PersonalKeySource | null;
  /** The modes only: never which conversations, nor how many. */
  reach: { channels: PersonalReachMode["mode"]; dms: PersonalReachMode["mode"] };
  /** UTC days, never a time (ADR 0283, "Personal activity boundaries"). */
  createdOn: string;
  lastActiveOn: string | null;
  status: PersonalAgentStatus;
  hold: { at: string; by: string | null } | null;
}

/** One person's personal agents as a sum: how many live, and what the workspace paid for them this month (UTC). */
export interface PersonalAgentsPersonUsage {
  userId: string;
  name: string;
  agents: number;
  /** Tokens the workspace's keys spent for this person's personal agents this month. */
  tokens: number;
  /** The same in nano-USD; null for a reader without `view_usage`. */
  costNanoUsd: number | null;
}

export interface PersonalAgentsOverview {
  settings: PersonalAgentSettings;
  /** The server's own ceilings, which the workspace may only lower. */
  limits: typeof PERSONAL_LIMITS;
  agents: PersonalAgentAdminRow[];
  people: PersonalAgentsPersonUsage[];
  /** The first day of the month `people` sums, UTC. */
  since: string;
  /** Whether `costNanoUsd` is sent (the reader holds `view_usage`). */
  seesCost: boolean;
}

const day = (v: Date | string | null) => (v ? new Date(v).toISOString().slice(0, 10) : null);

/**
 * Settings › Personal agents (ADR 0283 §9): the workspace's live personal agents, every owner's, with the switches and
 * this month's workspace-paid usage per person. `administrator` or `manage_agents`; 403 for anyone else.
 */
export async function personalAgentsOverview(
  db: Database,
  actorId: string,
  orgId: string,
  now = new Date(),
): Promise<PersonalAgentsOverview> {
  const membership = await requirePersonalAgentsAdmin(db, actorId, orgId);
  const settings = await personalAgentSettings(db, orgId);
  const since = monthStartUtc(now);
  const rows = rowsOf<{
    id: string;
    name: string;
    handle: string;
    appearance: AgentAppearance | null;
    owner_user_id: string;
    owner_name: string;
    brain: string;
    external: boolean;
    own_key: boolean;
    reach: unknown;
    created_at: string;
    admin_hold_at: string | null;
    admin_hold_by: string | null;
    last_run_at: string | null;
  }>(
    await db.execute(sql`select a.id, a.name, a.handle, a.appearance, a.owner_user_id, u.name as owner_name,
        a.brain, a.external, a.credential_id is not null as own_key, a.reach, a.created_at,
        a.admin_hold_at, a.admin_hold_by,
        (select max(r.created_at) from ${schema.agentRuns} r where r.org_id = a.org_id and r.agent_id = a.id)
          as last_run_at
      from ${agents} a join ${users} u on u.id = a.owner_user_id
      where a.org_id = ${orgId}::uuid and a.scope = 'personal'
        and a.archived_at is null and a.deleted_at is null
      order by lower(u.name), lower(a.name), a.id`),
  );
  const list = rows.map((r): PersonalAgentAdminRow => {
    const brain = r.external ? "model" : brainOf(r.brain);
    const reach = reachSettingsOf(r.reach);
    return {
      id: r.id,
      name: r.name,
      handle: r.handle,
      appearance: r.appearance ?? null,
      ownerUserId: r.owner_user_id,
      ownerName: r.owner_name,
      brain,
      external: r.external === true,
      // A personal agent may point at no named workspace key (§8): a key of its own is its owner's.
      keySource: r.external || brain !== "model" ? null : r.own_key ? "own" : "workspace",
      reach: { channels: reach.channels.mode, dms: reach.dms.mode },
      createdOn: day(r.created_at) ?? "",
      lastActiveOn: day(r.last_run_at),
      status: r.admin_hold_at ? "held" : settings.enabled ? "active" : "off",
      hold: r.admin_hold_at ? { at: new Date(r.admin_hold_at).toISOString(), by: r.admin_hold_by } : null,
    };
  });
  // What the workspace paid for each person's personal agents this month (§9's billing contract): rows billed to the
  // workspace only, so a person's own key (`person`) and plan add nothing; summed per owner, never per agent or run.
  const usage = rowsOf<{ owner: string; tokens: string; cost: string }>(
    await db.execute(sql`select a.owner_user_id as owner,
        sum(ur.input_tokens + ur.output_tokens + ur.cache_read_tokens + ur.cache_write_tokens) as tokens,
        sum(ur.cost_nano_usd) as cost
      from ${usageRecords} ur join ${agents} a on a.id = ur.agent_id and a.org_id = ur.org_id
      where ur.org_id = ${orgId}::uuid and a.scope = 'personal' and a.owner_user_id is not null
        and ur.billed_to = 'org' and ur.created_at >= ${since.toISOString()}::timestamptz
        and ur.created_at < ${now.toISOString()}::timestamptz
      group by a.owner_user_id`),
  );
  const seesCost = can(membership, "view_usage");
  const spent = new Map(usage.map((u) => [u.owner, { tokens: Number(u.tokens), cost: Number(u.cost) }]));
  const owners = new Map<string, string>(list.map((a) => [a.ownerUserId, a.ownerName]));
  const missing = [...spent.keys()].filter((id) => !owners.has(id));
  if (missing.length > 0) {
    const named = rowsOf<{ id: string; name: string }>(
      await db.execute(sql`select u.id, u.name from ${users} u
        where u.id = any(${`{${missing.join(",")}}`}::text[])`),
    );
    for (const u of named) owners.set(u.id, u.name);
  }
  const people = [...owners.entries()]
    .map(([userId, name]): PersonalAgentsPersonUsage => {
      const s = spent.get(userId);
      return {
        userId,
        name,
        agents: list.filter((a) => a.ownerUserId === userId).length,
        tokens: s?.tokens ?? 0,
        costNanoUsd: seesCost ? (s?.cost ?? 0) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
  return {
    settings,
    limits: PERSONAL_LIMITS,
    agents: list,
    people,
    since: since.toISOString().slice(0, 10),
    seesCost,
  };
}

/** What an admin changes of the switches: each one optional, `null` puts a number back on its default. */
export interface PersonalAgentSettingsPatch {
  enabled?: boolean;
  workspaceKey?: boolean;
  monthlyBudgetNanoUsd?: number | null;
  perPerson?: number | null;
}

/** The most one person's monthly budget on the workspace's key may be: a million dollars, as an agent's. */
const MAX_BUDGET_NANO_USD = 1_000_000 * 1e9;

/**
 * Changes the workspace's switches for personal agents (ADR 0283 §9): whether members may have them (off holds every
 * one, computed at read, nothing written per agent), whether they may think on the workspace's key with a monthly
 * budget per person, and how many one person may have (at most the server's 25). `administrator` or `manage_agents`.
 * Audited `organization.personal_agents_changed` with what changed. Turning the workspace key off tells each owner
 * whose personal agents thought on it, once (§8: they have no AI from their next run).
 */
export async function updatePersonalAgentSettings(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  patch: PersonalAgentSettingsPatch,
): Promise<PersonalAgentSettings> {
  const { db } = deps;
  await requirePersonalAgentsAdmin(db, actorId, orgId);
  const next: Record<string, unknown> = {};
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (patch.workspaceKey !== undefined) next.workspaceKey = patch.workspaceKey === true;
  if (patch.monthlyBudgetNanoUsd !== undefined) {
    const v = patch.monthlyBudgetNanoUsd;
    if (v !== null && (!Number.isSafeInteger(v) || v < 0 || v > MAX_BUDGET_NANO_USD)) {
      throw new ValidationError("The monthly budget is a positive amount", "personal_agent.budget_invalid");
    }
    next.monthlyBudgetNanoUsd = v;
  }
  if (patch.perPerson !== undefined) {
    const v = patch.perPerson;
    if (v !== null && (!Number.isInteger(v) || v < 1 || v > PERSONAL_LIMITS.perPerson)) {
      throw new ValidationError(
        `A person may have from 1 to ${PERSONAL_LIMITS.perPerson} personal agents`,
        "personal_agent.cap_invalid",
        { max: PERSONAL_LIMITS.perPerson },
      );
    }
    next.perPerson = v;
  }
  const { before, after } = await db.transaction(async (tx) => {
    // The row's lock orders two admins' changes, so each reads what the other wrote.
    await tx.insert(organizationSettings).values({ orgId }).onConflictDoNothing();
    const [row] = rowsOf<{ personal_agents: schema.PersonalAgentSettings | null }>(
      await tx.execute(sql`select personal_agents from ${organizationSettings}
        where org_id = ${orgId}::uuid for update`),
    );
    const was = personalAgentSettingsOf(row?.personal_agents);
    const stored = { ...(row?.personal_agents ?? {}), ...next } as schema.PersonalAgentSettings;
    const now = personalAgentSettingsOf(stored);
    const changed = (Object.keys(next) as (keyof PersonalAgentSettings)[]).filter((k) => was[k] !== now[k]);
    if (changed.length === 0) return { before: was, after: now };
    await tx.execute(sql`update ${organizationSettings}
      set personal_agents = ${JSON.stringify(stored)}::jsonb, updated_at = now()
      where org_id = ${orgId}::uuid`);
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "organization.personal_agents_changed",
      target: { type: "organization", id: orgId },
      details: Object.fromEntries(changed.map((k) => [k, now[k]])),
    });
    return { before: was, after: now };
  });
  // Every personal agent's standing reads the switch (`agentHold`): its cached answer goes now, not in 5 seconds.
  if (before.enabled !== after.enabled) caches.standing.deletePrefix(`${orgId}:`);
  if (before.workspaceKey && !after.workspaceKey) await tellWorkspaceKeyOff(deps, actorId, orgId);
  return after;
}

/**
 * The workspace's key is no longer lent (ADR 0283 §8): each owner whose live personal agents think on it (the API brain
 * without a key of their own) is told once, in one notice naming one of them.
 */
async function tellWorkspaceKeyOff(deps: { db: Database; pubsub?: PubSub }, actorId: string, orgId: string) {
  const rows = rowsOf<{ id: string; name: string; owner_user_id: string }>(
    await deps.db.execute(sql`select distinct on (a.owner_user_id) a.id, a.name, a.owner_user_id
      from ${agents} a
      where a.org_id = ${orgId}::uuid and a.scope = 'personal' and a.archived_at is null and a.deleted_at is null
        and not a.external and a.brain = 'model' and a.credential_id is null and a.owner_user_id is not null
      order by a.owner_user_id, lower(a.name), a.id`),
  );
  for (const r of rows) {
    await tellOwner(
      deps,
      orgId,
      { id: r.id, name: r.name, ownerUserId: r.owner_user_id },
      "workspace_key_off",
      actorId,
    );
  }
}
