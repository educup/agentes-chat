import type { PlanUsage } from "@agenteschat/adapters";
import { and, type Database, eq, inArray, schema } from "@agenteschat/db";
import { NEXT_ACCOUNT_KINDS, OWN_SIGN_IN } from "@agenteschat/providers/plans";
import type { Agent } from "./agents";
import { movableKindSql } from "./ai-accounts/chain";
import { accountsServing } from "./ai-accounts/serves";
import { brainOf } from "./brain-settings";
import { planLimitOf } from "./brains/select";
import { isComputerBrain } from "./brains/types";
import { canReadPlanQuota, loadPrivatePlanQuotas, ownPlanLogin } from "./personal-agents/plan-quotas";
import { isRightHand } from "./right-hand";
import { monthStartUtc, orgDefaultAgentBudget } from "./usage";
import { nextMonthStart, paysExtraUsage } from "./usage-pause";

/**
 * An agent out of office (ADR 0084 §12): nothing left to think with until a reset, so a message to it waits. Its
 * plan (Claude Code, Codex…) hit its limit (nothing stands in for it), or its monthly budget for the model is
 * spent. `until`: when it comes back (the plan's window reset, the next month), null when the plan didn't say.
 */
export interface OutOfOffice {
  reason: "plan" | "budget";
  until: Date | null;
}

export type OutOfOfficeAgent = Pick<
  Agent,
  "id" | "orgId" | "model" | "credentialId" | "brain" | "brainAccountId" | "machineId" | "monthlyBudgetNanoUsd"
> &
  Pick<Agent, "ownerUserId" | "brainAccountPinned" | "builtin" | "brainAccountLentBy">;

export interface OutOfOfficeOptions {
  now?: Date;
  /** Omit for internal routing. Null is the shared status projection. */
  quotaViewer?: string | null;
  protectedPlans?: Set<string>;
}

/**
 * Which of `list` are out of office now, by agent id. Read from what is stored (the runner's plan readings, this
 * month's spend) plus this process's plan limits, in a few queries for the whole list: it runs on every presence read.
 * An agent whose run would go on with the next account of the order (ADR 0041 §6) is not out while one has room.
 */
export async function outOfOffice(
  db: Database,
  orgId: string,
  list: OutOfOfficeAgent[],
  options: OutOfOfficeOptions = {},
): Promise<Map<string, OutOfOffice>> {
  const out = new Map<string, OutOfOffice>();
  if (list.length === 0) return out;
  const now = options.now ?? new Date();
  const ms = now.getTime();
  const computer = list.filter((a) => isComputerBrain(brainOf(a.brain)) && a.machineId);
  const [accounts, machines, spent, orgBudget, privacy] = await Promise.all([
    accountUsages(db, orgId, computer),
    machineUsages(db, orgId, computer),
    spentThisMonth(db, orgId, now),
    orgDefaultAgentBudget(db, orgId),
    options.quotaViewer !== undefined && computer.length ? loadPrivatePlanQuotas(db, orgId) : [],
  ]);
  const budgetSpent = (a: OutOfOfficeAgent) => {
    const budget = a.monthlyBudgetNanoUsd ?? orgBudget;
    return (spent.get(a.id) ?? 0) >= budget;
  };
  const budgetOut: OutOfOffice = { reason: "budget", until: new Date(nextMonthStart(ms)) };
  const chained: { agent: OutOfOfficeAgent; own: AccountUsage; until: number | null }[] = [];
  for (const a of list) {
    const kind = brainOf(a.brain);
    if (!isComputerBrain(kind)) {
      if (budgetSpent(a)) out.set(a.id, budgetOut);
      continue;
    }
    if (!a.machineId) continue;
    // The agent's own account thinks when it has one on its computer (`brainAccountFor`), else the computer's sign-in.
    const account = a.brainAccountId ? accounts.get(a.brainAccountId) : undefined;
    const usable = account && account.machineId === a.machineId && account.kind === kind ? account : undefined;
    const machine = machines.get(a.machineId);
    const login = usable ? { ...usable, accountId: usable.id } : machine ? ownPlanLogin(machine, kind) : null;
    if (options.quotaViewer !== undefined && login && !canReadPlanQuota(privacy, login, options.quotaViewer)) {
      options.protectedPlans?.add(a.id);
      continue;
    }
    const usage = usable
      ? usable.usage
      : ((machine?.executors?.ownUsage as Partial<Record<string, PlanUsage>> | undefined)?.[kind] ?? null);
    const limited = planLimitOf(a.machineId, kind, usable?.id, usage, ms, paysExtraUsage(a));
    if (limited) out.set(a.id, { reason: "plan", until: limited.until !== null ? new Date(limited.until) : null });
    const own = usable ?? {
      id: OWN_SIGN_IN,
      machineId: a.machineId,
      kind,
      provider: null,
      usage,
      payerId: machine?.pairedByUserId ?? null,
      email: null,
    };
    if (limited && movesOn(a, own)) chained.push({ agent: a, own, until: limited.until });
  }
  if (chained.length === 0) return out;
  const next = await nextAccounts(db, orgId, chained);
  const owners = [...new Set(chained.map((c) => c.agent.ownerUserId ?? null))];
  const serving = new Map(
    await Promise.all(
      owners.map(
        async (o) =>
          [
            o,
            await accountsServing(
              db,
              orgId,
              o,
              next.map((r) => r.id),
            ),
          ] as const,
      ),
    ),
  );
  for (const { agent: a, own, until } of chained) {
    let earliest = until;
    let room = false;
    let protectedFallback = false;
    for (const r of next) {
      if (r.machineId !== own.machineId || r.kind !== own.kind || r.id === own.id) continue;
      if (!serving.get(a.ownerUserId ?? null)?.has(r.id)) continue;
      if (
        options.quotaViewer !== undefined &&
        !canReadPlanQuota(privacy, { ...r, accountId: r.id }, options.quotaViewer)
      ) {
        protectedFallback = true;
        continue;
      }
      const limit = planLimitOf(
        own.machineId,
        brainOf(a.brain),
        r.id,
        r.usage as PlanUsage | null,
        ms,
        r.payerId === a.ownerUserId,
      );
      if (!limit) {
        room = true;
        break;
      }
      if (limit.until !== null && (earliest === null || limit.until < earliest)) earliest = limit.until;
    }
    if (protectedFallback) options.protectedPlans?.add(a.id);
    if (room || protectedFallback) out.delete(a.id);
    else out.set(a.id, { reason: "plan", until: earliest !== null ? new Date(earliest) : null });
  }
  return out;
}

/** The server's `nextAccountPlan` rules that a stored reading can answer: a CLI sign-in of a kind that moves, unpinned. */
const movesOn = (a: OutOfOfficeAgent, own: AccountUsage) =>
  NEXT_ACCOUNT_KINDS.includes(own.kind) &&
  own.provider === null &&
  !a.brainAccountPinned &&
  Boolean(a.ownerUserId) &&
  !isRightHand(a);

/** The shared signed-in CLI accounts on the computers and kinds of `chained` (whom each serves is `accountsServing`'s). */
function nextAccounts(db: Database, orgId: string, chained: { own: AccountUsage }[]) {
  const { machineAccounts } = schema;
  return db
    .select({
      id: machineAccounts.id,
      machineId: machineAccounts.machineId,
      kind: machineAccounts.kind,
      provider: machineAccounts.provider,
      payerId: machineAccounts.createdBy,
      email: machineAccounts.email,
      usage: machineAccounts.usage,
    })
    .from(machineAccounts)
    .where(
      and(
        eq(machineAccounts.orgId, orgId),
        inArray(machineAccounts.machineId, [...new Set(chained.map((c) => c.own.machineId))]),
        inArray(machineAccounts.kind, [...new Set(chained.map((c) => c.own.kind))]),
        eq(machineAccounts.status, "active"),
        eq(machineAccounts.shared, true),
        movableKindSql,
      ),
    );
}

interface AccountUsage {
  id: string;
  machineId: string;
  kind: string;
  provider: string | null;
  payerId: string | null;
  email: string | null;
  usage: PlanUsage | null;
}

async function accountUsages(db: Database, orgId: string, list: OutOfOfficeAgent[]) {
  const ids = [...new Set(list.map((a) => a.brainAccountId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map<string, AccountUsage>();
  const { machineAccounts } = schema;
  const rows = await db
    .select({
      id: machineAccounts.id,
      machineId: machineAccounts.machineId,
      kind: machineAccounts.kind,
      provider: machineAccounts.provider,
      payerId: machineAccounts.createdBy,
      email: machineAccounts.email,
      usage: machineAccounts.usage,
    })
    .from(machineAccounts)
    .where(and(eq(machineAccounts.orgId, orgId), inArray(machineAccounts.id, ids)));
  return new Map<string, AccountUsage>(
    rows.map((r) => [r.id, { ...r, usage: (r.usage as PlanUsage | null | undefined) ?? null }]),
  );
}

async function machineUsages(db: Database, orgId: string, list: OutOfOfficeAgent[]) {
  const ids = [
    ...new Set(
      list
        .filter((a) => !a.brainAccountId)
        .map((a) => a.machineId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const { machines } = schema;
  if (ids.length === 0)
    return new Map<string, Pick<typeof machines.$inferSelect, "id" | "executors" | "pairedByUserId">>();
  const rows = await db
    .select({ id: machines.id, executors: machines.executors, pairedByUserId: machines.pairedByUserId })
    .from(machines)
    .where(and(eq(machines.orgId, orgId), inArray(machines.id, ids)));
  return new Map(rows.map((row) => [row.id, row]));
}

/** This UTC month's spend of every agent in the organization (nano-USD), as the gateway counts it. */
async function spentThisMonth(db: Database, orgId: string, now: Date) {
  const { agentBudgetPeriods } = schema;
  const period = monthStartUtc(now).toISOString().slice(0, 10);
  const rows = await db
    .select({ agentId: agentBudgetPeriods.agentId, spent: agentBudgetPeriods.spentNanoUsd })
    .from(agentBudgetPeriods)
    .where(and(eq(agentBudgetPeriods.orgId, orgId), eq(agentBudgetPeriods.periodStart, period)));
  return new Map(rows.map((r) => [r.agentId, Number(r.spent)]));
}

/**
 * Which of `agentIds` are out of office now: the router leaves them out of a message nobody mentioned them in (§12),
 * so they don't jump in to answer only after the reset. A mention or a DM still reaches them and waits.
 */
export async function outOfOfficeIds(
  db: Database,
  orgId: string,
  agentIds: string[],
  options: OutOfOfficeOptions = {},
): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const { agents } = schema;
  const list = await db
    .select({
      id: agents.id,
      orgId: agents.orgId,
      model: agents.model,
      credentialId: agents.credentialId,
      brain: agents.brain,
      brainAccountId: agents.brainAccountId,
      machineId: agents.machineId,
      monthlyBudgetNanoUsd: agents.monthlyBudgetNanoUsd,
      ownerUserId: agents.ownerUserId,
      brainAccountPinned: agents.brainAccountPinned,
      builtin: agents.builtin,
      brainAccountLentBy: agents.brainAccountLentBy,
    })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)));
  return new Set((await outOfOffice(db, orgId, list, options)).keys());
}
