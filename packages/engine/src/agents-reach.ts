import { and, desc, type Executor, eq, isNotNull, isNull, schema, sql } from "@agenteschat/db";
import { personalActivityVisibleSql } from "./audience";
import { lentOnlyOffline, machineOnline } from "./machines";
import {
  workspaceAccountFailureAt,
  workspaceAccountFailureCause,
  workspaceAccountSuccessAt,
} from "./personal-agents/operator";
import { runState } from "./run-state";

const { agentRuns, machineAccounts, machines } = schema;

/**
 * Why a computer's agents can't reach the internet (ADR 0237, amendment 2026-12-10): the computer it is lent "only"
 * is offline or paused (`lent_offline`) or online but carries nothing (`lent_stalled`), the workspace's own computer's
 * way out is down on our side (`ours`), or a person's computer or a self-host server has no internet (`own`).
 */
export type ReachCause = "lent_offline" | "lent_stalled" | "ours" | "own";

/** Both lent causes are one outage: a lender going from offline to online-but-stalled is said once. */
export const reachFamily = (cause: ReachCause) =>
  cause === "lent_offline" || cause === "lent_stalled" ? "lent" : cause;

export interface CutOff {
  ok: false;
  cause: ReachCause;
  /** When the outage began; it stays put for the whole cut (never a retry's time), so its `key` does too. */
  since: string;
  /** `<family>:<causeMachineId>:<since>`: one chat line per conversation and one inbox item per outage. */
  key: string;
  /** The lender for `lent_*`, else the computer itself. */
  machineId: string;
  /** That computer's name, as its owner typed it. */
  computer: string;
  /** For `lent_*`: whose computer it is (they hold the switch with the workspace's admins). */
  ownerId: string | null;
}

export type AgentsReach = { ok: true } | CutOff;

const OK: AgentsReach = { ok: true };

/**
 * A network failure that is the computer's own, not the provider's edge dropping connections: it couldn't look the
 * name up or route at all. `ECONNRESET`, timeouts and a bare "fetch failed" also happen when the provider drops
 * connections, so they read as the provider's (`provider_unavailable`).
 */
const LOCAL_NETWORK = /\bE(?:AI_AGAIN|NOTFOUND|NETUNREACH|HOSTUNREACH)\b/;

export const localNetworkFailure = (failure: { message: string; provider?: { cause?: string } }) =>
  failure.provider?.cause === "network" && LOCAL_NETWORK.test(failure.message);

const keyOf = (cause: ReachCause, machineId: string, since: string) => `${reachFamily(cause)}:${machineId}:${since}`;

/** The no-internet wait of the oldest run still waiting on `machineId` (`waitingForBrain.noInternet`), if any. */
async function waitingCut(db: Executor, orgId: string, machineId: string) {
  const [row] = await db
    .select({
      cut: sql<{ cause: ReachCause; since: string; key: string } | null>`${runState}->'waitingForBrain'->'noInternet'`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.waitingMachineId, machineId),
        eq(agentRuns.status, "waiting_input"),
        sql`${runState}->'waitingForBrain' ? 'noInternet'`,
      ),
    )
    .orderBy(agentRuns.updatedAt)
    .limit(1);
  return row?.cut ?? null;
}

/** When the computer's sign-ins last answered a turn: the start of a cut that has no other start. */
async function lastSuccess(db: Executor, orgId: string, machineId: string) {
  const [row] = await db
    .select({ at: machineAccounts.lastSuccessAt })
    .from(machineAccounts)
    .where(
      and(
        eq(machineAccounts.orgId, orgId),
        eq(machineAccounts.machineId, machineId),
        isNotNull(machineAccounts.lastSuccessAt),
      ),
    )
    .orderBy(desc(machineAccounts.lastSuccessAt))
    .limit(1);
  return row?.at ?? null;
}

/**
 * Whether `machineId`'s agents can reach the internet now, and if not why, since when and whose computer it is: the
 * one answer every surface reads (the chat line, the receipt, presence, the computer pages, the inbox item, the
 * operator API). `failure`: a turn's CLI failure just now, which counts only when it is a local network error
 * (`localNetworkFailure`). Order: lent first (a restart of the workspace's computer changes nothing), then ours, then
 * the computer's own. A cut that runs already wait on keeps its key, so offline then stalled stays one outage.
 * `preflight`: before a turn, only what the turn itself can't change (lent, ours): a computer whose runs wait on their
 * own CLI's network failure still gets the new turn, which is how it is found back.
 */
export async function agentsReach(
  deps: { db: Executor; machines?: { status(machineId: string): Promise<{ online: boolean } | null> } },
  orgId: string,
  machineId: string,
  failure?: { message: string; provider?: { cause?: string } },
  options: { preflight?: boolean; kind?: string } = {},
): Promise<AgentsReach> {
  const { db } = deps;
  const [m] = await db
    .select()
    .from(machines)
    .where(and(eq(machines.orgId, orgId), eq(machines.id, machineId), isNull(machines.deletedAt)));
  if (!m) return OK;
  // What its runner says it is, where the caller read it: the row's otherwise.
  const kind = options.kind ?? m.kind;
  const cut = async (cause: ReachCause, at: Date, causeId: string, computer: string, ownerId: string | null) => {
    const waiting = await waitingCut(db, orgId, causeId);
    const same = waiting && reachFamily(waiting.cause) === reachFamily(cause) ? waiting : null;
    const since = same?.since ?? at.toISOString();
    return {
      ok: false as const,
      cause,
      since,
      key: same?.key ?? keyOf(cause, causeId, since),
      machineId: causeId,
      computer,
      ownerId,
    };
  };
  if (kind === "managed" || kind === "host") {
    const lent = await lentOnlyOffline(deps, orgId).catch(() => null);
    if (lent)
      return cut(
        lent.stalled ? "lent_stalled" : "lent_offline",
        lent.since ?? m.createdAt,
        lent.machineId,
        lent.name,
        lent.pairedByUserId,
      );
  }
  const own = kind === "managed" ? ("ours" as const) : ("own" as const);
  if (kind === "managed" && m.egressWaitingAt) return cut("ours", m.egressWaitingAt, m.id, m.name, null);
  if (failure && localNetworkFailure(failure))
    return cut(own, (await lastSuccess(db, orgId, m.id)) ?? m.createdAt, m.id, m.name, m.pairedByUserId);
  // A turn's failure that is no local error is the provider's (`provider_unavailable`), even while other runs wait on
  // this computer: only the operators' read (no failure, no preflight) reports a cut from the runs waiting on it.
  if (options.preflight || failure) return OK;
  const waiting = await waitingCut(db, orgId, m.id);
  if (waiting && reachFamily(waiting.cause) !== "lent")
    return { ok: false, ...waiting, machineId: m.id, computer: m.name, ownerId: m.pairedByUserId };
  return OK;
}

/** Every computer of `orgId` whose agents wait for the internet now (`waitingForBrain.noInternet`), by computer. */
export async function noInternetWaits(db: Executor, orgId: string) {
  const rows = await db
    .select({
      machineId: agentRuns.waitingMachineId,
      agentId: agentRuns.agentId,
      cut: sql<{ cause: ReachCause; since: string; key: string }>`${runState}->'waitingForBrain'->'noInternet'`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.status, "waiting_input"),
        isNotNull(agentRuns.waitingMachineId),
        sql`${runState}->'waitingForBrain' ? 'noInternet'`,
      ),
    );
  const out = new Map<string, { cause: ReachCause; since: string; key: string; agentIds: string[]; runs: number }>();
  for (const r of rows) {
    if (!r.machineId) continue;
    const at = out.get(r.machineId) ?? { ...r.cut, agentIds: [], runs: 0 };
    at.runs++;
    if (!at.agentIds.includes(r.agentId)) at.agentIds.push(r.agentId);
    out.set(r.machineId, at);
  }
  return out;
}

/** What operators and support read of a cut (`fix`): a code and fixed English of ours, never a customer's words. */
export const REACH_FIX: Record<ReachCause | "ok", string> = {
  ok: "Nothing is cut off: the computer's agents reach the internet.",
  lent_offline:
    "The workspace uses only the internet of a person's computer (causeMachineId), and that computer is offline. Fix: it comes back online, or an owner or admin turns off “Use only this computer's internet” on its page (one tap on the agent's line or the inbox item). Restarting the workspace's computer changes nothing.",
  lent_stalled:
    "The workspace uses only the internet of a person's computer (causeMachineId), and that computer is online but its lent connections fail. Fix: it shares its internet again, or an owner or admin turns off “Use only this computer's internet” on its page (one tap on the agent's line or the inbox item). Restarting the workspace's computer changes nothing.",
  ours: "Our side: the computer's way out is down. Control is healing it, and operators are alerted if that fails. Nothing for the customer to do. Their messages are kept and answered when it's back.",
  own: "The customer's own computer or server has no internet. Fix: its connection, on their side.",
};

/**
 * Every computer of `orgId` as operators read its agents' reach (`GET /operator/orgs/{orgId}/agents-reach`): ids,
 * times, counts and fixed words only, never a name anyone typed. Null: no such workspace.
 */
export async function operatorAgentsReach(db: Executor, orgId: string, now = new Date()) {
  const rows = await db
    .select()
    .from(machines)
    .where(and(eq(machines.orgId, orgId), isNull(machines.deletedAt)))
    .orderBy(machines.createdAt);
  const byId = new Map(rows.map((m) => [m.id, m]));
  const status = {
    status: async (id: string) => ({
      online: machineOnline(byId.get(id) ?? { online: false, lastSeenAt: null, deletedAt: null }, now),
    }),
  };
  // Operators count only the runs a workspace may see: a personal agent's waits stay its owner's (ADR 0283).
  const waits = await db
    .select({ machineId: agentRuns.waitingMachineId, runs: sql<number>`count(*)`.mapWith(Number) })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.status, "waiting_input"),
        isNotNull(agentRuns.waitingMachineId),
        sql`${runState}->'waitingForBrain' ? 'noInternet'`,
        personalActivityVisibleSql(sql`${agentRuns.orgId}`, sql`${agentRuns.agentId}`, null),
      ),
    )
    .groupBy(agentRuns.waitingMachineId);
  // The sign-ins' last workspace turns, never a personal agent's (`turnActivity`'s workspace projections).
  const accounts = await db
    .select({
      machineId: machineAccounts.machineId,
      lastNetworkFailureAt: sql<
        Date | string | null
      >`max(${workspaceAccountFailureAt}) filter (where ${workspaceAccountFailureCause} = 'network')`,
      lastSuccessAt: sql<Date | string | null>`max(${workspaceAccountSuccessAt})`,
    })
    .from(machineAccounts)
    .where(eq(machineAccounts.orgId, orgId))
    .groupBy(machineAccounts.machineId);
  const at = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  const out = [];
  for (const m of rows) {
    const reach = await agentsReach({ db, machines: status }, orgId, m.id);
    // A cut read only from the runs waiting on the computer is said when a workspace run waits there: a personal
    // agent's wait alone stays its owner's (ADR 0283).
    const fromWaits = !reach.ok && reachFamily(reach.cause) !== "lent" && !(m.kind === "managed" && m.egressWaitingAt);
    const visible = waits.find((w) => w.machineId === m.id)?.runs ?? 0;
    const cut = reach.ok || (fromWaits && visible === 0) ? null : reach;
    const lender = cut && reachFamily(cut.cause) === "lent" ? byId.get(cut.machineId) : undefined;
    const facts = accounts.find((a) => a.machineId === m.id);
    out.push({
      machineId: m.id,
      kind: m.kind,
      ok: cut === null,
      cause: cut?.cause ?? null,
      since: cut?.since ?? null,
      causeMachineId: cut?.machineId ?? null,
      lender: lender
        ? {
            machineId: lender.id,
            online: machineOnline(lender, now),
            stalled: lender.egressStalledAt !== null,
            only: lender.egressShare && lender.egressOnly,
            pairedByUserId: lender.pairedByUserId,
          }
        : null,
      waitingRuns: cut ? (waits.find((w) => w.machineId === cut.machineId)?.runs ?? 0) : 0,
      lastNetworkFailureAt: at(facts?.lastNetworkFailureAt),
      lastSuccessAt: at(facts?.lastSuccessAt),
      fix: { code: cut?.cause ?? ("ok" as const), words: REACH_FIX[cut?.cause ?? "ok"] },
    });
  }
  return out;
}
