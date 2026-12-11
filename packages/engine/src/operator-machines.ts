import { EGRESS_SHARE_PROTOCOL } from "@agenteschat/adapters";
import { and, asc, type Database, desc, eq, gte, inArray, isNull, type SQL, schema, sql } from "@agenteschat/db";
import { personalActivityVisibleSql } from "./audience";
import { provisioningStatus } from "./machine-provisioning";
import { operatorMachineActivity } from "./machine-wake";
import { egressViaNow, inStandby, machineOnline, machinePause } from "./machines";
import { operatorAccountColumns } from "./operator-lookups";
import { codeOf } from "./operator-paging";
import {
  workspaceAccountFailureAt,
  workspaceAccountFailureCause,
  workspaceAccountSuccessAt,
} from "./personal-agents/operator";

/**
 * Computers for the operator API (ADR 0056 §10): whether each is there, what runs on it and what waits for it.
 * Never its token, a connection code, its hostname, its folders or its address, and of a task or of something kept
 * running only how many. Every field is picked by name, and nothing here writes, because a caller holding only the
 * read token reaches all of it.
 */

const { organizations, machines, machineProvisioning, machineAccounts, machineTasks, machineHolds, agentRuns } = schema;

/** How many AI accounts one answer lists across its computers, most recently used first. */
export const OPERATOR_MACHINE_ACCOUNTS = 200;

// In a select list over one table drizzle writes columns without their table, so in a subquery a bare
// "id" would be the subquery's own: the outer computer is named in full.
const MACHINE_ID = sql.raw(`"machines"."id"`);
const MACHINE_ORG = sql.raw(`"machines"."org_id"`);
const visible = (agentId: SQL) => personalActivityVisibleSql(MACHINE_ORG, agentId, null);
const counted = (rows: SQL) => sql<number>`(select count(*) from ${rows})`.mapWith(Number);

const machineColumns = {
  id: machines.id,
  orgId: machines.orgId,
  kind: machines.kind,
  name: machines.name,
  online: machines.online,
  lastSeenAt: machines.lastSeenAt,
  runnerVersion: machines.runnerVersion,
  protocol: machines.protocol,
  standbyAt: machines.standbyAt,
  executors: machines.executors,
  deletedAt: machines.deletedAt,
  createdAt: machines.createdAt,
  egressShare: machines.egressShare,
  egressShareAt: machines.egressShareAt,
  egressOnly: machines.egressOnly,
  egressStalledAt: machines.egressStalledAt,
  egressVia: machines.egressVia,
  accountCount: counted(sql`${machineAccounts}
    where ${machineAccounts.orgId} = ${MACHINE_ORG} and ${machineAccounts.machineId} = ${MACHINE_ID}`),
  // An interrupted task is open until its end is final: it may still come back or be resumed.
  openTasks: counted(sql`${machineTasks} where ${machineTasks.machineId} = ${MACHINE_ID}
    and ${machineTasks.endedAt} is null and ${machineTasks.status} in ('queued', 'running', 'interrupted')
    and ${visible(sql`${machineTasks.agentId}`)}`),
  holds: counted(sql`${machineHolds} where ${machineHolds.machineId} = ${MACHINE_ID}
    and ${machineHolds.endedAt} is null and (${machineHolds.until} is null or ${machineHolds.until} > now())
    and ${visible(sql`${machineHolds.agentId}`)}`),
  waitingRuns: counted(sql`${agentRuns} where ${agentRuns.waitingMachineId} = ${MACHINE_ID}
    and ${agentRuns.status} = 'waiting_input' and ${visible(sql`${agentRuns.agentId}`)}`),
};

// A version line is what a program printed about itself on someone's computer: returned only when it reads as one.
const VERSION = /^[\w.+() -]{1,80}$/;

/** What the runner found on the computer that says its version (its coding CLIs, its browser), in order of name. */
const executorsOf = (found: object) =>
  Object.entries(found)
    .flatMap(([name, entry]) => {
      const version = entry && typeof entry === "object" ? (entry as { version?: unknown }).version : undefined;
      if (!codeOf(name) || typeof version !== "string") return [];
      return [{ name, version: VERSION.test(version) ? version : null }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));

type LendingRow = Pick<
  typeof machines.$inferSelect,
  | "kind"
  | "online"
  | "lastSeenAt"
  | "deletedAt"
  | "createdAt"
  | "egressShare"
  | "egressShareAt"
  | "egressOnly"
  | "egressStalledAt"
>;

/**
 * ADR 0237: since when the workspace's agents have no internet because they use only a person's computer's (lent
 * "only") and none such carries: each one offline (since its last sign of life) or passing nothing on (since its
 * stall), and never before its sharing was last turned on. When "only" went on isn't kept: a lender already stalled
 * or away then reads as cut off since that earlier time. Null: they have internet.
 */
export function lentCutOffSince(rows: LendingRow[], now = new Date()): Date | null {
  const only = rows.filter((r) => r.kind === "connected" && r.egressShare && r.egressOnly);
  if (only.length === 0) return null;
  let since = 0;
  for (const r of only) {
    const online = machineOnline(r, now);
    if (online && !r.egressStalledAt) return null;
    const stopped = online ? r.egressStalledAt : r.lastSeenAt;
    since = Math.max(since, stopped?.getTime() ?? 0, (r.egressShareAt ?? r.createdAt).getTime());
  }
  return new Date(since);
}

async function machinesWhere(db: Database, where: SQL | undefined) {
  const rows = await db.select(machineColumns).from(machines).where(where).orderBy(asc(machines.createdAt));
  const [first] = rows;
  if (!first) return [];
  const managed = rows.find((m) => m.kind === "managed" && !m.deletedAt);
  const [activity, accounts] = await Promise.all([
    managed ? operatorMachineActivity(db, managed) : null,
    db
      .select({ machineId: machineAccounts.machineId, ...operatorAccountColumns, shared: machineAccounts.shared })
      .from(machineAccounts)
      .where(
        and(
          eq(machineAccounts.orgId, first.orgId),
          inArray(
            machineAccounts.machineId,
            rows.map((m) => m.id),
          ),
        ),
      )
      .orderBy(sql`${workspaceAccountSuccessAt} desc nulls last`, desc(machineAccounts.createdAt))
      .limit(OPERATOR_MACHINE_ACCOUNTS),
  ]);
  const cutOff = managed ? lentCutOffSince(rows) : null;
  return rows.map(({ standbyAt, executors, createdAt, egressShareAt, egressVia, ...m }) => ({
    ...m,
    // Only where it lends: a stall mark outlives the switch turned off.
    egressStalledAt: m.kind === "connected" && m.egressShare ? m.egressStalledAt : null,
    egressVia: egressViaNow(egressVia),
    lentCutOffSince: m.id === managed?.id ? cutOff : null,
    managed: m.kind === "managed",
    online: machineOnline(m),
    standby: inStandby({ kind: m.kind, standbyAt }),
    ...(activity && m.id === managed?.id
      ? activity
      : { busy: false, lastUsedAt: null, workedAt: null, routineDueAt: null }),
    executors: executorsOf(executors),
    accounts: accounts.flatMap(({ machineId, ...account }) => (machineId === m.id ? [account] : [])),
  }));
}

/**
 * The workspace's computers still in it, oldest first, and how far its own one is when a provisioner prepares it
 * (null: nothing said). Each: whether it is there, what its runner found on it, its AI accounts, and how many tasks
 * are open on it, how many things an agent keeps running there and how many runs wait for it; the workspace's own
 * one also with whether it sleeps, is in use and when it last was (ADR 0161). Null: no such workspace.
 */
export async function operatorMachines(db: Database, orgId: string) {
  const [org] = await db
    .select({ createdAt: organizations.createdAt })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  if (!org) return null;
  const [listed, said] = await Promise.all([
    machinesWhere(db, and(eq(machines.orgId, orgId), isNull(machines.deletedAt))),
    db.select().from(machineProvisioning).where(eq(machineProvisioning.orgId, orgId)),
  ]);
  return { machines: listed, provisioning: said[0] ? provisioningStatus(said[0], org.createdAt) : null };
}

/** One computer, as `operatorMachines` lists it; a removed one too, since runs outlive it. Null: none with that id. */
export async function operatorMachine(db: Database, machineId: string) {
  const [m] = await machinesWhere(db, eq(machines.id, machineId));
  if (!m?.managed || m.deletedAt) return m ?? null;
  // Its cut-off is its workspace's lenders', which a list of one doesn't hold.
  const lenders = await db
    .select(machineColumns)
    .from(machines)
    .where(and(eq(machines.orgId, m.orgId), eq(machines.kind, "connected"), isNull(machines.deletedAt)));
  return { ...m, lentCutOffSince: lentCutOffSince(lenders) };
}

/** How far back `machineNetworkFailures` may look. */
export const NETWORK_FAILURES_MINUTES_MAX = 24 * 60;

const atOrNull = (v: Date | string | null) => (v === null ? null : new Date(v));

/**
 * The workspaces' own computers whose agents can't get out now, by their AI sign-ins' turns: one's latest turn failed
 * for want of a network (`network`: the CLI's DNS or connection errors, which the run reads as the provider's outage)
 * since `since`, later than any turn on any of the computer's sign-ins succeeded. `lastSuccessAt`: that last success,
 * null for none. `lentOnly`: the workspace uses only the internet of the people's computers listed (ADR 0237,
 * amendment 2026-11-27 c), each online or not, paused or not and stalled (online, its lent connections failing) or not,
 * so its agents' way out is theirs, which no restart of the workspace's own computer changes; `lending` whether one of
 * them carries now. Null where it doesn't.
 */
export async function machineNetworkFailures(db: Database, since: Date, now = new Date()) {
  // The sign-ins' last workspace turns, never a personal agent's (`turnActivity`'s workspace projections, ADR 0283).
  const lastNetworkFailure = sql<
    Date | string | null
  >`max(${workspaceAccountFailureAt}) filter (where ${workspaceAccountFailureCause} = 'network')`;
  const lastSuccess = sql<Date | string | null>`max(${workspaceAccountSuccessAt})`;
  const failing = await db
    .select({
      machineId: machineAccounts.machineId,
      orgId: machineAccounts.orgId,
      lastNetworkFailureAt: lastNetworkFailure,
      lastSuccessAt: lastSuccess,
    })
    .from(machineAccounts)
    .innerJoin(
      machines,
      and(
        eq(machines.orgId, machineAccounts.orgId),
        eq(machines.id, machineAccounts.machineId),
        eq(machines.kind, "managed"),
        isNull(machines.deletedAt),
      ),
    )
    .groupBy(machineAccounts.orgId, machineAccounts.machineId)
    .having(
      sql`${lastNetworkFailure} >= ${since} and (${lastSuccess} is null or ${lastSuccess} < ${lastNetworkFailure})`,
    );
  if (failing.length === 0) return [];
  const lenders = await db
    .select({
      id: machines.id,
      orgId: machines.orgId,
      online: machines.online,
      lastSeenAt: machines.lastSeenAt,
      deletedAt: machines.deletedAt,
      paused: machines.paused,
      pausedUntil: machines.pausedUntil,
      stalledAt: machines.egressStalledAt,
    })
    .from(machines)
    .where(
      and(
        inArray(machines.orgId, [...new Set(failing.map((m) => m.orgId))]),
        eq(machines.kind, "connected"),
        eq(machines.egressShare, true),
        eq(machines.egressOnly, true),
        gte(machines.protocol, EGRESS_SHARE_PROTOCOL),
        isNull(machines.deletedAt),
      ),
    );
  return failing.map((m) => {
    const own = lenders
      .filter((l) => l.orgId === m.orgId)
      .map((l) => ({
        machineId: l.id,
        online: machineOnline(l, now),
        paused: machinePause(l, now) !== null,
        stalled: l.stalledAt !== null,
      }));
    return {
      machineId: m.machineId,
      orgId: m.orgId,
      lastNetworkFailureAt: atOrNull(m.lastNetworkFailureAt) as Date,
      lastSuccessAt: atOrNull(m.lastSuccessAt),
      lentOnly: own.length > 0 ? { lending: own.some((l) => l.online && !l.paused && !l.stalled), lenders: own } : null,
    };
  });
}
