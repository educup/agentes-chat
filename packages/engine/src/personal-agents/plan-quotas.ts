import { isAccountKind, type OwnPlanUsage } from "@agenteschat/adapters";
import { type Database, rowsOf, schema, sql } from "@agenteschat/db";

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
export async function loadPrivatePlanQuotas(db: Database, orgId: string) {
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
