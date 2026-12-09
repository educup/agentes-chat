import {
  type AccountKind,
  isAccountKind,
  type PlanUsage,
  type PlanWindow,
  type PlanWindowKind,
} from "@agenteschat/adapters";
import { and, type Database, eq, gte, inArray, isNull, lt, or, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { catalogModelOf, nanoUsdToUsd, summedCostNanoUsd } from "@agenteschat/providers";
import { modelLimitOf } from "@agenteschat/providers/plans";
import { agentIdsWithDetails, canTalkTo, personalActivityVisibleSql, speakerFor } from "./audience";
import { sha256 } from "./crypto";
import { NotFoundError } from "./errors";
import { isDefaultAccountLabel, LISTED_ACCOUNT_STATUSES, type PlanServes, servesOf } from "./machine-accounts";
import { requirePermission } from "./organizations";
import {
  agentBudgetsThisMonth,
  billingMonth,
  budgetPercent,
  canViewCost,
  monthStartUtc,
  orgBillingTotals,
} from "./usage";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { usageRecords, agents, agentRuns, agentConsultations, machines, machineAccounts, users } = schema;

/*
 * The usage views (ADR 0063): Configurações › Uso (every plan account by
 * computer, then the API per agent) and an agent's "Uso" tab (its month by
 * account and day, the account it thinks with now). The windows are what the
 * runner last said about each account (`machine_accounts.usage`, and
 * `machines.executors.ownUsage` for a computer's own sign-in); plan tokens
 * say which account they spent (`usage_records.machine_id`,
 * `brain_account_id`). Providers only give the whole account's percentage,
 * so an agent's part of a window is an estimate: that percentage × the
 * agent's share of what the account spent since the window started, weighted
 * by API prices. Everyone sees tokens and percentages; an account's email
 * only its owner; money only `view_usage`.
 */

/** Where usage went that is no plan account: the organization's API. */
const API_SOURCE = "api";
/** An account's key: `machineId:kind:accountId`, or `machineId:kind:computer` for that computer's own sign-in. */
export const sourceKeyOf = (machineId: string, kind: string, accountId: string | null) =>
  `${machineId}:${kind}:${accountId ?? "computer"}`;

/** How long a window is, to know when it started; a provider's own (`other`) has no known length. */
const WINDOW_MINUTES: Partial<Record<PlanWindowKind, number>> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  monthly: 30 * 1440,
};
/** A model's own weekly window counts only that model's use. */
const WINDOW_MODEL: Partial<Record<PlanWindowKind, string>> = { seven_day_opus: "opus", seven_day_sonnet: "sonnet" };

export interface PlanWindowParts extends PlanWindow {
  /** Each agent's estimated part of `usedPercent`, biggest first; null for a window of unknown length (no estimate). */
  agents: { agentId: string; name: string; percent: number }[] | null;
}

export interface PlanAccountInfo {
  key: string;
  machineId: string;
  machineName: string;
  kind: AccountKind;
  /** Null: the computer's own sign-in ("Conta deste computador"). */
  accountId: string | null;
  /** Null for the computer's own sign-in (the app names it). */
  label: string | null;
  /** Its owner gave it its name (`isDefaultAccountLabel`); false for the computer's own sign-in. */
  named: boolean;
  plan: string | null;
  /** A key account's coding plan (`zai`, `kimi`…). */
  provider: string | null;
  /** Whose it is: its owner, or the person who connected the computer for its own sign-in. */
  ownerName: string | null;
  /** The viewer owns it. */
  mine: boolean;
  /** Its owner's eyes only. */
  email: string | null;
  signedOut: boolean;
  /** Who it thinks for (ADR 0059 §3); null for the computer's own sign-in, which thinks for its pairer's agents. */
  serves: PlanServes | null;
  /**
   * The same seat signed in on one computer by anyone in the workspace (its maker, plan and email, opaque): logins with
   * one `seat` are one account, whoever connected them. Per computer, as "Quem usa" changes a computer's logins
   * (`sameLogins`). Null where that isn't known (a key, or no email yet).
   */
  seat: string | null;
}

/**
 * What a plan's use was for: work one agent handed another (the run a consultation started), a routine's run (in the
 * background, no long work behind it), or the rest, people's conversations (calls with no run too: the router).
 */
export type UseKind = "handoffs" | "people" | "routines";
const USE_KINDS: readonly UseKind[] = ["handoffs", "people", "routines"];
/** The share of the week (in points of its percent) handoffs must reach, leading the other kinds, to suggest asking the agent directly. */
const HANDOFF_HINT_PERCENT = 30;

export interface PlanAccountUsage extends PlanAccountInfo {
  /**
   * The plan's windows as last reported, each with the agents' parts, and the models at a limit of their own that
   * still hold (`models`: the quota per model, which the windows can't show); null: not known yet.
   */
  usage: (Omit<PlanUsage, "windows"> & { windows: PlanWindowParts[] }) | null;
  /** This month per agent, biggest first; `now`: the agent thinks with this account today. */
  agents: { agentId: string; name: string; tokens: number; now: boolean }[];
  monthTokens: number;
  /**
   * This month's tokens by what they were for, with each kind's estimated part of the window the agents' list splits
   * (the week, else the first with parts; null: none has parts). Kinds with neither are left out.
   */
  kinds: { kind: UseKind; tokens: number; percent: number | null }[];
  /**
   * Handoffs between agents led the week with at least 30 points: the agent that took most of that handed work,
   * for the viewer to ask directly. Null otherwise, or when the viewer may not talk to it.
   */
  hint: { kind: "handoffs"; agentId: string } | null;
  /** `view_usage` only: what the month's tokens would cost through the API; null when no model has a price. */
  equivalentUsd?: number | null;
}

interface Counts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export const tokensOf = (u: Counts) => u.input + u.output + u.cacheRead + u.cacheWrite;

/** What these tokens (an hour's or a day's) would cost through the API, in nano-USD; null for a model without a price. */
export function apiNano(model: string | null, u: Counts): number | null {
  const id = catalogModelOf(model);
  return id
    ? summedCostNanoUsd(id, {
        inputTokens: u.input,
        outputTokens: u.output,
        cacheReadTokens: u.cacheRead,
        cacheWriteTokens: u.cacheWrite,
      })
    : null;
}

/** Priced rows summed; null when none had a price. */
function equivalentNano(rows: (Counts & { model: string | null })[]) {
  let total: number | null = null;
  for (const r of rows) {
    const e = apiNano(r.model, r);
    if (e !== null) total = (total ?? 0) + e;
  }
  return total;
}

interface UsageRow extends Counts {
  agentId: string;
  /** An account's key, `plan:<kind>` (plan rows from before accounts were recorded) or `api`. */
  key: string;
  plan: boolean;
  machineId: string | null;
  kind: string;
  use: UseKind;
  model: string | null;
  costNano: number;
  /** `YYYY-MM-DD`, or `YYYY-MM-DDTHH` by hour (UTC). */
  bucket: string;
}

type UsageAudience = { viewerId: string | null; internalAgentId?: string };

function visibleUsageAgent(orgId: string, agentId: SQL, audience: UsageAudience) {
  return or(
    personalActivityVisibleSql(orgId, agentId, audience.viewerId),
    audience.internalAgentId ? sql`${agentId} = ${audience.internalAgentId}::uuid` : undefined,
  );
}

async function readUsage(
  db: Database,
  orgId: string,
  since: Date,
  audience: UsageAudience,
  opts: { agentId?: string; hourly?: boolean; planOnly?: boolean; until?: Date } = {},
): Promise<UsageRow[]> {
  // A literal, never a parameter: Postgres must see the same expression in the select and the group by.
  const fmt = sql.raw(opts.hourly ? `'YYYY-MM-DD"T"HH24'` : `'YYYY-MM-DD'`);
  const bucket = sql<string>`to_char(${usageRecords.createdAt} at time zone 'UTC', ${fmt})`;
  // Literals inline for the same reason as `fmt`. The join is on the runs' primary key, within the org, so only its runs are read.
  const use = sql<UseKind>`case
    when ${usageRecords.runId} is null then 'people'
    when exists (select 1 from ${agentConsultations} where ${agentConsultations.targetRunId} = ${usageRecords.runId}) then 'handoffs'
    when ${agentRuns.background} and ${agentRuns.workId} is null then 'routines'
    else 'people' end`;
  const rows = await db
    .select({
      agentId: usageRecords.agentId,
      billedTo: usageRecords.billedTo,
      machineId: usageRecords.machineId,
      accountId: usageRecords.brainAccountId,
      provider: usageRecords.provider,
      model: usageRecords.model,
      bucket,
      use,
      input: sql<string>`sum(${usageRecords.inputTokens})`,
      output: sql<string>`sum(${usageRecords.outputTokens})`,
      cacheRead: sql<string>`sum(${usageRecords.cacheReadTokens})`,
      cacheWrite: sql<string>`sum(${usageRecords.cacheWriteTokens})`,
      cost: sql<string>`sum(${usageRecords.costNanoUsd})`,
    })
    .from(usageRecords)
    .leftJoin(agentRuns, and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, usageRecords.runId)))
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        gte(usageRecords.createdAt, since),
        opts.until ? lt(usageRecords.createdAt, opts.until) : undefined,
        sql`${usageRecords.agentId} is not null`,
        // A plan's aggregate and its window's denominator include all its spend. The account view filters agents.
        or(
          opts.agentId ? undefined : eq(usageRecords.billedTo, "plan"),
          visibleUsageAgent(orgId, sql`${usageRecords.agentId}`, audience),
        ),
        // A plan's rows, the router's too (they spend its limits), and the agent's own calls: Jev's and the router's
        // on a key are recorded with its id but are no API use of its own (`agentBudgetsThisMonth`).
        or(eq(usageRecords.billedTo, "plan"), eq(usageRecords.kind, "agent")),
        sql`${usageRecords.provider} <> ${WEB_USAGE_PROVIDER}`,
        ...(opts.agentId ? [eq(usageRecords.agentId, opts.agentId)] : []),
        ...(opts.planOnly ? [eq(usageRecords.billedTo, "plan")] : []),
      ),
    )
    .groupBy(
      usageRecords.agentId,
      usageRecords.billedTo,
      usageRecords.machineId,
      usageRecords.brainAccountId,
      usageRecords.provider,
      usageRecords.model,
      bucket,
      use,
    );
  return rows.map((r) => {
    const plan = r.billedTo === "plan";
    return {
      agentId: r.agentId ?? "",
      key: !plan ? API_SOURCE : r.machineId ? sourceKeyOf(r.machineId, r.provider, r.accountId) : `plan:${r.provider}`,
      plan,
      machineId: plan ? r.machineId : null,
      kind: r.provider,
      use: r.use,
      model: r.model,
      costNano: Number(r.cost),
      bucket: r.bucket,
      input: Number(r.input),
      output: Number(r.output),
      cacheRead: Number(r.cacheRead),
      cacheWrite: Number(r.cacheWrite),
    };
  });
}

interface Context {
  machines: Map<
    string,
    {
      name: string;
      pairer: string | null;
      pairerName: string | null;
      own: Partial<Record<AccountKind, PlanUsage>>;
      claudePlan: string | null;
      claudeOut: boolean;
    }
  >;
  accounts: Map<string, { row: typeof machineAccounts.$inferSelect; ownerName: string | null }>;
  agents: Map<
    string,
    {
      name: string;
      machineId: string | null;
      brain: string;
      accountId: string | null;
      ownerId: string | null;
      archived: boolean;
      audience: Pick<
        typeof agents.$inferSelect,
        "audienceMode" | "audienceUserIds" | "audienceRoleIds" | "ownerUserId" | "ownerRoleId" | "consultable" | "brain"
      >;
    }
  >;
}

async function loadContext(db: Database, orgId: string, audience: UsageAudience): Promise<Context> {
  const [machineRows, accountRows, agentRows] = await Promise.all([
    db
      .select({
        id: machines.id,
        name: machines.name,
        pairer: machines.pairedByUserId,
        pairerName: users.name,
        executors: machines.executors,
      })
      .from(machines)
      .leftJoin(users, eq(users.id, machines.pairedByUserId))
      .where(and(eq(machines.orgId, orgId), isNull(machines.deletedAt))),
    db
      .select({ row: machineAccounts, ownerName: users.name })
      .from(machineAccounts)
      .leftJoin(users, eq(users.id, machineAccounts.createdBy))
      .where(and(eq(machineAccounts.orgId, orgId), inArray(machineAccounts.status, LISTED_ACCOUNT_STATUSES))),
    db
      .select({
        id: agents.id,
        name: agents.name,
        machineId: agents.machineId,
        brain: agents.brain,
        accountId: agents.brainAccountId,
        ownerId: agents.ownerUserId,
        archivedAt: agents.archivedAt,
        audience: {
          audienceMode: agents.audienceMode,
          audienceUserIds: agents.audienceUserIds,
          audienceRoleIds: agents.audienceRoleIds,
          ownerUserId: agents.ownerUserId,
          ownerRoleId: agents.ownerRoleId,
          consultable: agents.consultable,
          brain: agents.brain,
        },
      })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), visibleUsageAgent(orgId, sql`${agents.id}`, audience))),
  ]);
  return {
    machines: new Map(
      machineRows.map((m) => [
        m.id,
        {
          name: m.name,
          pairer: m.pairer,
          pairerName: m.pairerName,
          own: m.executors?.ownUsage ?? {},
          claudePlan: m.executors?.claude?.plan ?? null,
          claudeOut: m.executors?.claude?.loggedIn === false,
        },
      ]),
    ),
    accounts: new Map(accountRows.map((a) => [a.row.id, a])),
    agents: new Map(
      agentRows.map((a) => [
        a.id,
        {
          name: a.name,
          machineId: a.machineId,
          brain: a.brain,
          accountId: a.accountId,
          ownerId: a.ownerId,
          archived: a.archivedAt !== null,
          audience: a.audience,
        },
      ]),
    ),
  };
}

/** The account an agent thinks with today; null on the API, or on a computer's own sign-in that isn't its owner's. */
function currentKey(ctx: Context, agentId: string): string | null {
  const a = ctx.agents.get(agentId);
  if (!a || a.archived || !a.machineId || !isAccountKind(a.brain)) return null;
  // A computer's own sign-in thinks only for the agents of the person who connected it (ADR 0059 §3).
  const pairer = ctx.machines.get(a.machineId)?.pairer;
  if (!a.accountId && (!pairer || pairer !== a.ownerId)) return null;
  return sourceKeyOf(a.machineId, a.brain, a.accountId);
}

interface FoundAccount {
  info: PlanAccountInfo;
  usage: PlanUsage | null;
  payerId: string | null;
  quotaIdentity: string | null;
}

/** A provider login can spend the same quota across machines and provider-organization seats. */
function quotaIdentity(kind: string, email: string | null, keyProvider: string | null) {
  const login = email?.trim().toLowerCase();
  return login && !keyProvider ? JSON.stringify([kind, login]) : null;
}

/** An account by its key, as the viewer (null: nobody) may see it, with its last windows; null once it is gone. */
function accountOf(ctx: Context, key: string, viewerId: string | null): FoundAccount | null {
  const [machineId = "", kind, ref] = key.split(":");
  const machine = ctx.machines.get(machineId);
  if (!machine || !isAccountKind(kind)) return null;
  if (ref === "computer") {
    return {
      info: {
        key,
        machineId,
        machineName: machine.name,
        kind,
        accountId: null,
        label: null,
        named: false,
        plan: kind === "claude_code" ? machine.claudePlan : null,
        provider: null,
        ownerName: machine.pairerName,
        mine: viewerId !== null && machine.pairer === viewerId,
        email: null,
        signedOut: kind === "claude_code" && machine.claudeOut,
        serves: null,
        seat: null,
      },
      usage: machine.own[kind] ?? null,
      payerId: machine.pairer,
      quotaIdentity: null,
    };
  }
  const found = ref ? ctx.accounts.get(ref) : undefined;
  if (!found || found.row.machineId !== machineId || found.row.kind !== kind) return null;
  const { row, ownerName } = found;
  const mine = viewerId !== null && row.createdBy === viewerId;
  return {
    info: {
      key,
      machineId,
      machineName: machine.name,
      kind,
      accountId: row.id,
      label: row.label,
      named: !isDefaultAccountLabel(kind, row.label, row.provider),
      plan: row.plan,
      provider: row.provider,
      ownerName,
      mine,
      email: mine ? row.email : null,
      signedOut: row.status === "signed_out",
      serves: servesOf(row.serves),
      seat:
        row.email && !row.provider
          ? sha256(
              `${row.orgId}:${row.machineId}:${row.kind}:${row.email.toLowerCase()}:${row.providerOrgId ?? ""}`,
            ).slice(0, 24)
          : null,
    },
    usage: row.usage ?? null,
    payerId: row.createdBy,
    quotaIdentity: quotaIdentity(row.kind, row.email, row.provider),
  };
}

/** When a window started: `minutes` before it resets (unknown reset: the last `minutes`); null for an unknown length. */
function windowStart(w: PlanWindow, now: number): number | null {
  const minutes = WINDOW_MINUTES[w.kind];
  if (!minutes) return null;
  return (w.resetsAt ? Date.parse(w.resetsAt) : now) - minutes * 60_000;
}

/** The account's rows by hour since a window started (`only` its model's); null for a window of unknown length. */
function windowRows(w: PlanWindow, key: string, hourly: UsageRow[], now: number): UsageRow[] | null {
  const start = windowStart(w, now);
  if (start === null) return null;
  const from = new Date(start).toISOString().slice(0, 13);
  const only = WINDOW_MODEL[w.kind];
  return hourly.filter((r) => r.key === key && r.bucket >= from && (!only || r.model?.includes(only)));
}

/**
 * Each part of a window, by `by` (an agent, a kind of use): its percent × that part's API-priced share of the
 * account's use since it started, biggest first; null for a window of unknown length.
 */
function partsOf(
  w: PlanWindow,
  key: string,
  hourly: UsageRow[],
  now: number,
  by: (r: UsageRow) => string,
): { id: string; percent: number }[] | null {
  const inWindow = windowRows(w, key, hourly, now);
  if (inWindow === null) return null;
  // A window that already reset is empty again: its parts are the next window's to tell.
  if (w.usedPercent <= 0 || (w.resetsAt && Date.parse(w.resetsAt) <= now)) return [];
  const rows = inWindow.map((r) => ({ id: by(r), tokens: tokensOf(r), nano: apiNano(r.model, r) }));
  // A model without a price (Codex with no model chosen is stored as `codex`) weighs its tokens at the window's
  // average priced rate: a price is thousands of nano-USD per token, so a bare token count would weigh nothing.
  let pricedNano = 0;
  let pricedTokens = 0;
  for (const r of rows) {
    if (r.nano === null) continue;
    pricedNano += r.nano;
    pricedTokens += r.tokens;
  }
  const rate = pricedTokens > 0 ? pricedNano / pricedTokens : 1;
  const weights = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    const weight = r.nano ?? r.tokens * rate;
    weights.set(r.id, (weights.get(r.id) ?? 0) + weight);
    total += weight;
  }
  return [...weights]
    .map(([id, weight]) => ({ id, percent: Math.round(((w.usedPercent * weight) / total) * 10) / 10 }))
    .filter((p) => p.percent > 0)
    .sort((a, b) => b.percent - a.percent);
}

/** Plan rows by hour since the earliest of these windows started (at most a month back); none without windows. */
async function hourlySince(
  db: Database,
  orgId: string,
  usages: (PlanUsage | null)[],
  now: Date,
  audience: UsageAudience,
) {
  const starts = usages.flatMap((u) => u?.windows.map((w) => windowStart(w, now.getTime()) ?? Infinity) ?? []);
  const earliest = Math.max(Math.min(...starts), now.getTime() - 32 * 86_400_000);
  if (!Number.isFinite(earliest)) return [];
  return readUsage(db, orgId, new Date(earliest), audience, { hourly: true, planOnly: true });
}

/**
 * A plan's reading as the usage views show it: its windows with each agent's estimated part, and the models at a
 * limit of their own that still hold (`modelLimitOf`). The rest of the engine's bookkeeping stays where it is: this
 * is a reading for the person, never the switch ("Automático" and its turns decide by themselves).
 */
function usageForView(
  ctx: Context,
  key: string,
  usage: PlanUsage,
  hourly: UsageRow[],
  now: Date,
): NonNullable<PlanAccountUsage["usage"]> {
  const { models = {}, ...rest } = usage;
  const held = Object.entries(models).filter(([id]) => modelLimitOf(models, id, now.getTime()));
  return {
    ...rest,
    windows: usage.windows.map((w) => ({
      ...w,
      agents:
        partsOf(w, key, hourly, now.getTime(), (r) => r.agentId)
          ?.filter((p) => ctx.agents.has(p.id))
          .map((p) => ({
            agentId: p.id,
            // Archived agents too: their use still counts, and the app no longer lists them.
            name: ctx.agents.get(p.id)?.name ?? "",
            percent: p.percent,
          })) ?? null,
    })),
    ...(held.length > 0 ? { models: Object.fromEntries(held) } : {}),
  };
}

/**
 * The kinds of use of an account, and the hint. The window is the one the agents' list splits (`accountShares` in
 * the client): the week while it has parts, else the first window with parts.
 */
function kindsOf(
  usage: PlanUsage | null,
  key: string,
  rows: UsageRow[],
  hourly: UsageRow[],
  now: number,
  mayTalk: (agentId: string) => boolean,
): Pick<PlanAccountUsage, "kinds" | "hint"> {
  const parted = (usage?.windows ?? []).flatMap((w) => {
    const parts = partsOf(w, key, hourly, now, (r) => r.use);
    return parts && parts.length > 0 ? [{ w, parts }] : [];
  });
  const shown = parted.find((p) => p.w.kind === "seven_day") ?? parted[0] ?? null;
  const percentOf = (kind: UseKind) => (shown ? (shown.parts.find((p) => p.id === kind)?.percent ?? 0) : null);
  const kinds = USE_KINDS.map((kind) => ({
    kind,
    tokens: rows.filter((r) => r.use === kind).reduce((s, r) => s + tokensOf(r), 0),
    percent: percentOf(kind),
  })).filter((k) => k.tokens > 0 || (k.percent ?? 0) > 0);
  const handoffs = percentOf("handoffs") ?? 0;
  // The hint's words say "this week": another window's lead says nothing about the week.
  const leads =
    shown?.w.kind === "seven_day" &&
    handoffs >= HANDOFF_HINT_PERCENT &&
    handoffs >= (percentOf("people") ?? 0) &&
    handoffs >= (percentOf("routines") ?? 0);
  if (!leads) return { kinds, hint: null };
  const handed = new Map<string, number>();
  for (const r of windowRows(shown.w, key, hourly, now) ?? [])
    if (r.use === "handoffs") handed.set(r.agentId, (handed.get(r.agentId) ?? 0) + tokensOf(r));
  const top = [...handed].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { kinds, hint: top && mayTalk(top) ? { kind: "handoffs", agentId: top } : null };
}

/** Who the viewer may message among the workspace's agents (null viewer: nobody). */
async function talkableBy(db: Database, orgId: string, ctx: Context, viewer: string | null) {
  if (!viewer) return () => false;
  const speaker = await speakerFor(db, orgId, viewer);
  return (agentId: string) => {
    const a = ctx.agents.get(agentId);
    return !!a && !a.archived && canTalkTo(a.audience, viewer, speaker);
  };
}

/** Computer plan usage belongs to its payer, even when the login serves the whole workspace. */
async function privatePlanQuotas(db: Database, orgId: string) {
  const rows = rowsOf<{
    machine_id: string | null;
    account_id: string | null;
    kind: string;
    payer_id: string | null;
    email: string | null;
    key_provider: string | null;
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
      a.email, a.provider as key_provider
    from personal_plans p
    left join ${machineAccounts} a on a.org_id = ${orgId}::uuid and a.machine_id = p.machine_id and a.id = p.account_id
    left join ${machines} m on m.org_id = ${orgId}::uuid and m.id = p.machine_id`),
  );
  return rows
    .filter((row) => isAccountKind(row.kind))
    .map((row) => ({
      key: row.machine_id ? sourceKeyOf(row.machine_id, row.kind, row.account_id) : null,
      kind: row.kind,
      payerId: row.payer_id,
      identity: quotaIdentity(row.kind, row.email, row.key_provider),
    }));
}

function hidesPersonalQuota(
  account: FoundAccount,
  viewerId: string | null,
  personalPlans: Awaited<ReturnType<typeof privatePlanQuotas>>,
) {
  return personalPlans.some((source) => {
    if (account.info.mine && viewerId === source.payerId) return false;
    if (account.info.key === source.key || (source.identity && source.identity === account.quotaIdentity)) return true;
    if (source.identity && account.quotaIdentity) return false;
    // A private login with no reliable quota identity may be any of this payer's logins.
    if (source.payerId) return source.payerId === account.payerId;
    return account.info.kind === source.kind;
  });
}

function accountUsage(
  ctx: Context,
  { info, usage }: FoundAccount,
  money: boolean,
  month: UsageRow[],
  hourly: UsageRow[],
  now: Date,
  mayTalk: (agentId: string) => boolean,
  hideQuota: boolean,
): PlanAccountUsage {
  const rows = month.filter((r) => r.key === info.key && ctx.agents.has(r.agentId));
  hourly = hourly.filter((r) => r.key === info.key && ctx.agents.has(r.agentId));
  if (hideQuota) usage = null;
  const tokens = new Map<string, number>();
  for (const r of rows) tokens.set(r.agentId, (tokens.get(r.agentId) ?? 0) + tokensOf(r));
  const usingNow = [...ctx.agents.keys()].filter((id) => currentKey(ctx, id) === info.key);
  for (const id of usingNow) if (!tokens.has(id)) tokens.set(id, 0);
  const list = [...tokens]
    .filter(([id]) => ctx.agents.has(id))
    .map(([agentId, n]) => ({
      agentId,
      name: ctx.agents.get(agentId)?.name ?? "",
      tokens: n,
      now: usingNow.includes(agentId),
    }))
    .sort((a, b) => b.tokens - a.tokens || Number(b.now) - Number(a.now) || a.name.localeCompare(b.name));
  const equivalent = equivalentNano(rows);
  const shown = usage ? usageForView(ctx, info.key, usage, hourly, now) : null;
  return {
    ...info,
    usage: shown,
    agents: list,
    monthTokens: rows.reduce((s, row) => s + tokensOf(row), 0),
    ...kindsOf(usage, info.key, rows, hourly, now.getTime(), mayTalk),
    ...(money ? { equivalentUsd: equivalent === null ? null : nanoUsdToUsd(equivalent) } : {}),
  };
}

// ── Configurações › Uso ──────────────────────────────────────────────────────

export interface ApiAgentUsage {
  agentId: string;
  name: string;
  /** API tokens this month. */
  tokens: number;
  /** This month's spend over its budget. */
  budgetPercent: number;
  /** `view_usage` only. */
  costUsd?: number;
  budgetUsd?: number;
  budgetIsDefault?: boolean;
}

/** An agent's API month as Uso shows it: tokens and budget use for everyone, money only with `view_usage`. */
const apiUsageOf = (
  agentId: string,
  name: string,
  tokens: number,
  b: { spentNanoUsd: number; budgetNanoUsd: number; isDefault: boolean },
  money: boolean,
): ApiAgentUsage => ({
  agentId,
  name,
  tokens,
  budgetPercent: budgetPercent(b.spentNanoUsd, b.budgetNanoUsd),
  ...(money
    ? { costUsd: nanoUsdToUsd(b.spentNanoUsd), budgetUsd: nanoUsdToUsd(b.budgetNanoUsd), budgetIsDefault: b.isDefault }
    : {}),
});

export interface OrgPlanUsageView {
  /** `YYYY-MM` (UTC). */
  month: string;
  /** The viewer sees money (`view_usage`). */
  money: boolean;
  /** Every plan account worth showing, by computer: the accounts added there, and a computer's own sign-in agents used this month or think with now. */
  accounts: PlanAccountUsage[];
  /** The agents that spent through the API this month. */
  api: ApiAgentUsage[];
  /** Exact monthly bill, for viewers with view_usage. */
  apiTotalUsd?: number;
  apiTotalTokens?: number;
}

export async function orgPlanUsage(
  db: Database,
  userId: string,
  orgId: string,
  now = new Date(),
): Promise<OrgPlanUsageView> {
  await requirePermission(db, userId, orgId, "read");
  const period = billingMonth(now);
  const { since } = period;
  const audience = { viewerId: null };
  const [ctx, money, month, budgets, billing, privatePlans] = await Promise.all([
    loadContext(db, orgId, audience),
    canViewCost(db, userId, orgId),
    readUsage(db, orgId, since, audience, { until: period.until }),
    agentBudgetsThisMonth(db, orgId, now),
    orgBillingTotals(db, orgId, period),
    privatePlanQuotas(db, orgId),
  ]);
  const keys = new Set<string>();
  for (const { row } of ctx.accounts.values()) keys.add(sourceKeyOf(row.machineId, row.kind, row.id));
  for (const r of month) if (r.machineId && ctx.agents.has(r.agentId)) keys.add(r.key);
  for (const id of ctx.agents.keys()) {
    const key = currentKey(ctx, id);
    if (key) keys.add(key);
  }
  const found = [...keys].flatMap((k) => accountOf(ctx, k, userId) ?? []);
  const [hourly, mayTalk] = await Promise.all([
    hourlySince(
      db,
      orgId,
      found.map((a) => a.usage),
      now,
      audience,
    ),
    talkableBy(db, orgId, ctx, userId),
  ]);
  const accounts = found
    .map((a) => accountUsage(ctx, a, money, month, hourly, now, mayTalk, hidesPersonalQuota(a, userId, privatePlans)))
    .sort(
      (a, b) =>
        a.machineName.localeCompare(b.machineName) ||
        a.machineId.localeCompare(b.machineId) ||
        b.monthTokens - a.monthTokens ||
        a.key.localeCompare(b.key),
    );

  const apiTokens = new Map<string, number>();
  for (const r of month) if (!r.plan) apiTokens.set(r.agentId, (apiTokens.get(r.agentId) ?? 0) + tokensOf(r));
  // Without `view_usage`, only the agents whose details the viewer sees (`seesAgentDetails`).
  const seen = money ? null : await agentIdsWithDetails(db, userId, orgId);
  const api = [...budgets]
    .filter(
      ([id, b]) =>
        ctx.agents.has(id) && (b.spentNanoUsd > 0 || (apiTokens.get(id) ?? 0) > 0) && (!seen || seen.has(id)),
    )
    .map(([agentId, b]) =>
      apiUsageOf(agentId, ctx.agents.get(agentId)?.name ?? "", apiTokens.get(agentId) ?? 0, b, money),
    )
    .sort((a, b) => b.budgetPercent - a.budgetPercent || b.tokens - a.tokens || a.name.localeCompare(b.name));
  return {
    month: since.toISOString().slice(0, 7),
    money,
    accounts,
    api,
    ...(money
      ? { apiTotalUsd: nanoUsdToUsd(billing.total), apiTotalTokens: billing.inputTokens + billing.outputTokens }
      : {}),
  };
}

// ── The agent's "Uso" tab ────────────────────────────────────────────────────

export interface AgentUsageSource {
  /** An account's key, `plan:<kind>` (plan rows from before accounts were recorded) or `api`. */
  key: string;
  type: "plan" | "api";
  kind: AccountKind | null;
  /** Null: the API, an account no longer there (`removed`), or plan usage from before accounts were recorded. */
  account: PlanAccountInfo | null;
  /** A plan account that was removed (or its computer). */
  removed: boolean;
  tokens: number;
  /** Share of the agent's month, 0–100. */
  share: number;
  /** The last day it was used this month (`YYYY-MM-DD`). */
  lastDay: string | null;
  /** The account it thinks with now. */
  now: boolean;
  /** `view_usage` only. Plan: what it would cost through the API (null: no price); API: what it cost. */
  equivalentUsd?: number | null;
  costUsd?: number;
  /** API: this month's spend over the agent's budget. */
  budgetPercent?: number;
}

export interface AgentPlanUsageView {
  month: string;
  money: boolean;
  tokens: number;
  /** `view_usage` only: its plan tokens priced at API rates (null: no price). */
  equivalentUsd?: number | null;
  /** Now first, then the biggest. */
  sources: AgentUsageSource[];
  /** Every day of the month so far (UTC): tokens per source key. */
  days: { date: string; tokens: Record<string, number> }[];
  /** The account it thinks with now, with its windows and every agent's part; null on the API. */
  current: PlanAccountUsage | null;
}

export async function agentPlanUsage(
  db: Database,
  userId: string,
  orgId: string,
  agentId: string,
  now = new Date(),
): Promise<AgentPlanUsageView> {
  await requirePermission(db, userId, orgId, "read");
  return (await agentUsageFor(db, userId, orgId, agentId, now)).view;
}

/**
 * The agent's "Uso" tab as `viewer` sees it (null: nobody, so no money), with the brain it thinks with and its API
 * month against its budget (null: an archived agent has none). The caller checks the viewer may read.
 */
export async function agentUsageFor(
  db: Database,
  viewer: string | null,
  orgId: string,
  agentId: string,
  now = new Date(),
): Promise<{ view: AgentPlanUsageView; brain: string; api: ApiAgentUsage | null }> {
  const since = monthStartUtc(now);
  const audience: UsageAudience = viewer === null ? { viewerId: null, internalAgentId: agentId } : { viewerId: viewer };
  const [ctx, money, rows, budgets] = await Promise.all([
    loadContext(db, orgId, audience),
    viewer ? canViewCost(db, viewer, orgId) : false,
    readUsage(db, orgId, since, audience, { agentId }),
    agentBudgetsThisMonth(db, orgId, now),
  ]);
  if (!ctx.agents.has(agentId)) throw new NotFoundError("Agent not found");

  const total = rows.reduce((s, r) => s + tokensOf(r), 0);
  const curKey = currentKey(ctx, agentId);
  const groups = new Map<string, UsageRow[]>();
  for (const r of rows) groups.set(r.key, [...(groups.get(r.key) ?? []), r]);
  if (curKey && !groups.has(curKey)) groups.set(curKey, []);
  const budget = budgets.get(agentId);
  let equivalent: number | null = null;
  const sources: AgentUsageSource[] = [...groups].map(([key, list]) => {
    const tokens = list.reduce((s, r) => s + tokensOf(r), 0);
    const base = {
      key,
      tokens,
      share: total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0,
      lastDay:
        list
          .map((r) => r.bucket)
          .sort()
          .at(-1) ?? null,
      now: key === curKey,
    };
    if (key === API_SOURCE) {
      const cost = list.reduce((n, r) => n + r.costNano, 0);
      return {
        ...base,
        type: "api" as const,
        kind: null,
        account: null,
        removed: false,
        ...(budget ? { budgetPercent: budgetPercent(budget.spentNanoUsd, budget.budgetNanoUsd) } : {}),
        ...(money ? { costUsd: nanoUsdToUsd(cost) } : {}),
      };
    }
    const nano = equivalentNano(list);
    if (nano !== null) equivalent = (equivalent ?? 0) + nano;
    const account = accountOf(ctx, key, viewer)?.info ?? null;
    return {
      ...base,
      type: "plan" as const,
      kind: account?.kind ?? list.map((r) => r.kind).find(isAccountKind) ?? null,
      account,
      removed: !account && list.some((r) => r.machineId !== null),
      ...(money ? { equivalentUsd: nano === null ? null : nanoUsdToUsd(nano) } : {}),
    };
  });
  // Now first, then the biggest; a plan before the API on a tie.
  sources.sort(
    (a, b) =>
      Number(b.now) - Number(a.now) ||
      b.tokens - a.tokens ||
      Number(a.type === "api") - Number(b.type === "api") ||
      a.key.localeCompare(b.key),
  );

  const perDay = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const day = perDay.get(r.bucket) ?? {};
    day[r.key] = (day[r.key] ?? 0) + tokensOf(r);
    perDay.set(r.bucket, day);
  }
  const days: AgentPlanUsageView["days"] = [];
  for (let t = since.getTime(); t <= now.getTime(); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    days.push({ date, tokens: perDay.get(date) ?? {} });
  }

  // The account it thinks with now: every agent's use of it, for its windows and who shares it.
  const found = curKey ? accountOf(ctx, curKey, viewer) : null;
  let current: PlanAccountUsage | null = null;
  if (found) {
    const [month, hourly, mayTalk, privatePlans] = await Promise.all([
      readUsage(db, orgId, since, audience, { planOnly: true }),
      hourlySince(db, orgId, [found.usage], now, audience),
      talkableBy(db, orgId, ctx, viewer),
      privatePlanQuotas(db, orgId),
    ]);
    current = accountUsage(
      ctx,
      found,
      money,
      month,
      hourly,
      now,
      mayTalk,
      hidesPersonalQuota(found, viewer, privatePlans),
    );
  }
  const view: AgentPlanUsageView = {
    month: since.toISOString().slice(0, 7),
    money,
    tokens: total,
    ...(money ? { equivalentUsd: equivalent === null ? null : nanoUsdToUsd(equivalent) } : {}),
    sources,
    days,
    current,
  };
  const agent = ctx.agents.get(agentId);
  const apiTokens = sources.find((s) => s.type === "api")?.tokens ?? 0;
  return {
    view,
    brain: agent?.brain ?? "model",
    api: budget ? apiUsageOf(agentId, agent?.name ?? "", apiTokens, budget, money) : null,
  };
}
