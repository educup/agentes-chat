import { isAccountKind, type OwnPlanUsage } from "@agenteschat/adapters";
import { and, type Executor, eq, rowsOf, schema, sql } from "@agenteschat/db";

import { UUID } from "../authority";
import { sha256 } from "../crypto";

const { agents, machineAccounts, machines, usageRecords } = schema;

export interface PlanLogin {
  machineId: string;
  accountId: string | null;
  kind: string;
  payerId: string | null;
  email?: string | null;
  identity?: string | null;
  provider?: string | null;
}

/** A provider login can spend the same quota across machines and provider-organization seats. */
function quotaIdentity(kind: string, email?: string | null, keyProvider?: string | null) {
  const login = email?.trim().toLowerCase();
  return login && !keyProvider ? sha256(JSON.stringify([kind, login])) : null;
}

/** Computer plan usage belongs to its payer, even when the login serves the whole workspace. */
export async function loadPrivatePlanQuotas(db: Executor, orgId: string) {
  const rows = rowsOf<{
    machine_id: string | null;
    account_id: string | null;
    kind: string;
    payer_id: string | null;
    email: string | null;
    key_provider: string | null;
    own_identity: string | null;
  }>(
    await db.execute(sql`with personal_plans as (
      select u.machine_id, u.brain_account_id as account_id, u.provider as kind,
        coalesce(u.person_id, a.owner_user_id) as person_id
      from ${usageRecords} u join ${agents} a on a.org_id = u.org_id and a.id = u.agent_id
      where u.org_id = ${orgId}::uuid and a.scope = 'personal' and u.billed_to = 'plan'
      union
      select machine_id, brain_account_id, brain, owner_user_id
      from ${agents} where org_id = ${orgId}::uuid and scope = 'personal'
    )
    select distinct p.machine_id, p.account_id, p.kind,
      coalesce(a.created_by, case when p.account_id is null then m.paired_by_user_id end, p.person_id) as payer_id,
      a.email, a.provider as key_provider,
      case when p.account_id is null then case p.kind
        when 'claude_code' then m.executors->'claude'->>'loginIdentity'
        when 'codex' then m.executors->'codex'->>'loginIdentity'
      end end as own_identity
    from personal_plans p
    left join ${machineAccounts} a on a.org_id = ${orgId}::uuid and a.machine_id = p.machine_id and a.id = p.account_id
    left join ${machines} m on m.org_id = ${orgId}::uuid and m.id = p.machine_id`),
  );
  return rows
    .filter((row) => isAccountKind(row.kind))
    .map((row) => ({
      machineId: row.machine_id,
      accountId: row.account_id,
      kind: row.kind,
      payerId: row.payer_id,
      identity: row.own_identity ?? quotaIdentity(row.kind, row.email, row.key_provider),
    }));
}

export type PrivatePlanQuotas = Awaited<ReturnType<typeof loadPrivatePlanQuotas>>;

export function canReadPlanQuota(personal: PrivatePlanQuotas, login: PlanLogin, viewerId: string | null) {
  const identity = login.identity ?? quotaIdentity(login.kind, login.email, login.provider);
  return !personal.some((source) => {
    if (viewerId !== null && viewerId === login.payerId && viewerId === source.payerId) return false;
    if (source.machineId === login.machineId && source.kind === login.kind && source.accountId === login.accountId)
      return true;
    if (source.identity && identity) return source.identity === identity;
    // An unidentified private login may be any of this payer's logins.
    if (source.payerId) return source.payerId === login.payerId;
    return login.kind === source.kind;
  });
}

type OwnComputer = Pick<typeof machines.$inferSelect, "id" | "pairedByUserId" | "executors">;

export function ownPlanIdentity(executors: OwnComputer["executors"], kind: string) {
  return kind === "claude_code"
    ? executors?.claude?.loginIdentity
    : kind === "codex"
      ? executors?.codex?.loginIdentity
      : undefined;
}

export function ownPlanLogin(machine: OwnComputer, kind: string): PlanLogin {
  return {
    machineId: machine.id,
    accountId: null,
    payerId: machine.pairedByUserId,
    kind,
    identity: ownPlanIdentity(machine.executors, kind),
  };
}

export function visibleOwnPlanUsage(
  personal: PrivatePlanQuotas,
  machine: OwnComputer | null,
  viewerId: string,
): OwnPlanUsage {
  if (!machine) return {};
  return Object.fromEntries(
    Object.entries(machine.executors?.ownUsage ?? {}).filter(([kind]) =>
      canReadPlanQuota(personal, ownPlanLogin(machine, kind), viewerId),
    ),
  );
}

/** Read back the computer and, for a named sign-in, its account from a plan wait key. */
export function planOfWaitKey(key: unknown): { machineId: string | null; accountId: string | null } | null {
  const [plan, machineId = "", kind, accountId = "", ...more] = typeof key === "string" ? key.split(":") : [];
  if (plan !== "plan" || !kind || !accountId || more.length > 0) return null;
  return { machineId: UUID.test(machineId) ? machineId : null, accountId: UUID.test(accountId) ? accountId : null };
}

export type UsageReset = {
  source: "plan" | "budget";
  resetsAt?: string | null;
  resetKey?: string | null;
};

/** Percent and timing can come from different accounts when a run waits on an account chain. */
export async function publicPlanReading(db: Executor, orgId: string, resetKey: string | null | undefined) {
  if (!resetKey) return false;
  const [, , kind, account] = resetKey.split(":");
  const plan = planOfWaitKey(resetKey);
  if (!plan?.machineId || !kind || (account !== "own" && !plan.accountId)) return false;
  const { machineId, accountId } = plan;
  const [personal, login] = await Promise.all([
    loadPrivatePlanQuotas(db, orgId),
    accountId
      ? db
          .select({
            kind: machineAccounts.kind,
            payerId: machineAccounts.createdBy,
            email: machineAccounts.email,
            provider: machineAccounts.provider,
            useMode: machineAccounts.useMode,
            serves: machineAccounts.serves,
          })
          .from(machineAccounts)
          .where(
            and(
              eq(machineAccounts.orgId, orgId),
              eq(machineAccounts.machineId, machineId),
              eq(machineAccounts.id, accountId),
            ),
          )
          .then(([row]) =>
            row?.kind === kind && row.useMode === "everyone" && row.serves === "everyone"
              ? { ...row, machineId, accountId }
              : null,
          )
      : db
          .select({ id: machines.id, pairedByUserId: machines.pairedByUserId, executors: machines.executors })
          .from(machines)
          .where(and(eq(machines.orgId, orgId), eq(machines.id, machineId)))
          .then(([row]) => (row ? ownPlanLogin(row, kind) : null)),
  ]);
  return login !== null && canReadPlanQuota(personal, login, null);
}

/** A reset that every reader of a shared projection may see. */
export async function publicReset(db: Executor, orgId: string, reset: UsageReset): Promise<string | null> {
  const { source, resetsAt, resetKey } = reset;
  if (!resetsAt) return null;
  return source === "budget" || (await publicPlanReading(db, orgId, resetKey)) ? resetsAt : null;
}

/** The account that supplied the usage reading, independent of which account resets first. */
export async function publicPercent(
  db: Executor,
  orgId: string,
  reading: { source: "plan" | "budget"; used?: number | null; percentKey?: string | null },
): Promise<number | null> {
  const { source, used, percentKey } = reading;
  if (used == null) return null;
  return source === "budget" || (await publicPlanReading(db, orgId, percentKey)) ? used : null;
}

export const PLAN_WAIT_BODY = "Waiting for the plan to reset.";

function privatePausePercent(meta: Record<string, unknown>) {
  const card = meta.actionCard as Record<string, unknown> | undefined;
  return card?.kind === "usage_paused" && card.source !== "budget" && meta.usagePercentPublic !== true;
}

export function publicUsageBody(body: string, meta: Record<string, unknown>) {
  return privatePausePercent(meta) ? PLAN_WAIT_BODY : body;
}

/** Older plan messages have no proof that their reset was safe to store in a shared card. */
export function publicUsageMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const wait = meta.usageWait as Record<string, unknown> | undefined;
  const card = meta.actionCard as Record<string, unknown> | undefined;
  const verified = meta.usageResetPublic === true;
  const hideWait =
    typeof wait?.resetsAt === "string" && !verified && wait.code !== "budget" && card?.source !== "budget";
  const hideCard =
    card?.kind === "usage_paused" && typeof card.resetsAt === "string" && !verified && card.source !== "budget";
  const hidePercent = privatePausePercent(meta);
  let bodyCode = meta.bodyCode;
  if (wait && (hideWait || typeof wait.resetsAt !== "string")) {
    if (bodyCode === "plan_limit_wait_reset") bodyCode = "plan_limit_wait_unknown";
    else if (
      bodyCode === "plan_limit_wait" ||
      bodyCode === "plan_limit_all_wait" ||
      bodyCode === "plan_model_limit_wait" ||
      bodyCode === "plan_limit_cut"
    )
      bodyCode = `${bodyCode}_unknown`;
  }
  if (!hideWait && !hideCard && !hidePercent && bodyCode === meta.bodyCode) return meta;
  const next: Record<string, unknown> = { ...meta, ...(bodyCode !== meta.bodyCode ? { bodyCode } : {}) };
  if (hideWait && wait) {
    const { resetsAt: _, ...rest } = wait;
    next.usageWait = rest;
  }
  if (card && (hideCard || hidePercent)) {
    const nextCard = { ...card };
    if (hideCard) delete nextCard.resetsAt;
    if (hidePercent) {
      delete nextCard.percent;
      delete nextCard.window;
      delete next.bodyCode;
      delete next.bodyParams;
    }
    next.actionCard = nextCard;
  }
  return next;
}
