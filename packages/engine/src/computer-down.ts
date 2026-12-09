import { and, count, type Database, eq, gt, gte, isNull, lte, schema, sql } from "@agenteschat/db";
import { listsAgentSql } from "./audience";
import { type MachineRow, shownMoving, shownOnline, shownReconnecting } from "./machines";
import { CONNECTED_COMPUTER_OUTAGE } from "./notice-prefs";
import { adminsOf } from "./notification-producers";
import { type NotificationDeps, notify, resolveNotifications } from "./notifications";
import { getMembership } from "./organizations";
import { enqueue } from "./outbox";
import { orgStanding, workRefusal } from "./standing";

const { agentRuns, agents, machines, notifications, routineHookCalls, routines, serverTasks } = schema;

/*
 * "Computer down" and "back" (ADR 0241): who configures the workspace hears that a computer its agents work on has
 * been away for a while, and again when it is back, with how long and what waited for it. Never for a computer asleep
 * by design (standby, ADR 0161) or one the operator is moving to another host: those are away by plan. A connected
 * runner that agents depend on can also alert devices through the Computers preference (ADR 0025).
 */

/** Away this long before sending a notice, including after this server starts. */
export const DOWN_NOTICE_MS = 10 * 60_000;
/** Back for less than this before it went again: the same outage, told once. */
export const DOWN_JOIN_MS = 30 * 60_000;
const RECONNECT_BOOT = "window:machine-reconnect";
const SWEEP_BATCH = 50;

/** Every socket-serving replica gives its runners a shared reconnect window. Worker-only boots leave it alone. */
export async function openComputerReconnectWindow(db: Database, now = new Date()) {
  await db
    .insert(serverTasks)
    .values({ name: RECONNECT_BOOT, ranAt: now })
    .onConflictDoUpdate({
      target: serverTasks.name,
      set: { ranAt: sql`greatest(${serverTasks.ranAt}, ${now.toISOString()}::timestamptz)` },
    });
}

async function computerReconnectUntil(db: Database, now: Date) {
  const [boot] = await db
    .select({ at: serverTasks.ranAt })
    .from(serverTasks)
    .where(eq(serverTasks.name, RECONNECT_BOOT));
  const until = (boot?.at.getTime() ?? 0) + DOWN_NOTICE_MS;
  return until > now.getTime() ? new Date(until) : null;
}

/** Due a while after a computer's socket closes (`machine-hub`): says it is down if it still is. */
export const COMPUTER_DOWN_JOB = "machine.down_notice";

export const downGroup = (machineId: string, start: Date) => `computer_down:${machineId}:${start.getTime()}`;
export const backGroup = (machineId: string, start: Date) => `computer_back:${machineId}:${start.getTime()}`;

/**
 * When the outage a computer is in began, from its last closes (newest first): the last close, joined with each one
 * before it the computer came back from for less than `DOWN_JOIN_MS`, never one at or before `after` (the outage a
 * "back" was told for is over). Null: no close after `after`.
 */
export function outageStart(disconnects: schema.MachineDisconnect[], after = 0): Date | null {
  const [first] = disconnects;
  if (!first || Date.parse(first.at) <= after) return null;
  let start = Date.parse(first.at);
  for (let i = 0; i + 1 < disconnects.length; i++) {
    const close = disconnects[i] as schema.MachineDisconnect;
    const before = Date.parse((disconnects[i + 1] as schema.MachineDisconnect).at);
    if (Date.parse(close.at) - Date.parse(close.connectedAt) >= DOWN_JOIN_MS || before <= after) break;
    start = before;
  }
  return new Date(start);
}

/** `outageStart`, past every outage a "back" was already told for. */
async function currentOutage(db: Database, m: MachineRow): Promise<Date | null> {
  // A connected runner's last heartbeat identifies the same outage whether or not we saw the socket close.
  if (m.kind === "connected") return m.lastSeenAt;
  let after = 0;
  for (let i = 0; i <= m.disconnects.length; i++) {
    const start = outageStart(m.disconnects, after);
    if (!start) return null;
    const [told] = await db
      .select({ at: sql<Date | null>`max(${notifications.createdAt})`.mapWith(notifications.createdAt) })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), eq(notifications.groupKey, backGroup(m.id, start))));
    if (!told?.at) return start;
    after = told.at.getTime();
  }
  return null;
}

/** Eligibility and counters use the same per-recipient view of agents. */
async function workVisibleTo(db: Database, m: MachineRow, userId: string, since: Date) {
  const member = await getMembership(db, userId, m.orgId);
  if (!member) return null;
  // ADR 0283 integration adds its owner-only work rule here, independent of seeing administrative agent facts.
  const visible = and(
    eq(agents.orgId, m.orgId),
    isNull(agents.archivedAt),
    listsAgentSql("agents", sql`${userId}::text`, member),
  );
  const [runs] = await db
    .select({ n: count() })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(
      and(
        visible,
        eq(agentRuns.orgId, m.orgId),
        eq(agentRuns.status, "waiting_input"),
        eq(agentRuns.waitingMachineId, m.id),
      ),
    );
  const n = Number(runs?.n ?? 0);
  if (m.kind === "connected" && n === 0) {
    const [assigned] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(visible, eq(agents.machineId, m.id)))
      .limit(1);
    if (!assigned) return null;
  }
  const [calls] = await db
    .select({ n: count() })
    .from(routineHookCalls)
    .innerJoin(routines, eq(routines.id, routineHookCalls.routineId))
    .innerJoin(agents, eq(agents.id, routines.agentId))
    .where(
      and(
        visible,
        eq(routineHookCalls.orgId, m.orgId),
        eq(routineHookCalls.outcome, "accepted"),
        eq(routineHookCalls.test, false),
        gte(routineHookCalls.createdAt, since),
        eq(agents.machineId, m.id),
      ),
    );
  return { runs: n, calls: Number(calls?.n ?? 0) };
}

/** Who configures the workspace, and who connected a computer they brought (it is theirs to turn back on). */
async function recipientsOf(deps: NotificationDeps, m: MachineRow) {
  const admins = await adminsOf(deps, m.orgId, "configure");
  return [...new Set([...admins, ...(m.kind === "connected" && m.pairedByUserId ? [m.pairedByUserId] : [])])];
}

/**
 * Away by plan or by its owner's choice: asleep in standby, away for what we do to it (a move, a restart…: ADR 0257),
 * removed, or its workspace not at work.
 */
async function awayByPlan(db: Database, m: MachineRow, now: Date) {
  if (m.deletedAt || m.movedToMachineId || shownOnline(m, now) || shownMoving(m, now) || shownReconnecting(m, now))
    return true;
  return workRefusal(await orgStanding(db, m.orgId)) !== null;
}

/** Schedules the check of the outage a close may start. */
export async function queueDownChecks(db: Database, orgId: string, machineId: string, closedAt: Date) {
  await enqueue(db, {
    orgId,
    kind: COMPUTER_DOWN_JOB,
    payload: { machineId, stage: "down" },
    dedupeKey: `${COMPUTER_DOWN_JOB}:${machineId}:${closedAt.getTime()}:down`,
    runAt: new Date(closedAt.getTime() + DOWN_NOTICE_MS),
  });
}

type NoticeEffect = (committed: NotificationDeps) => Promise<void>;

/** Both the outage check and the hello take the machine row before reading or changing its connection state. */
async function withComputerOutage<T>(
  deps: NotificationDeps,
  machineId: string,
  apply: (locked: NotificationDeps, machine: MachineRow) => Promise<T>,
) {
  const effects: NoticeEffect[] = [];
  const result = await deps.db.transaction(async (tx) => {
    const [machine] = await tx.select().from(machines).where(eq(machines.id, machineId)).for("update");
    if (!machine || machine.deletedAt) return;
    return apply({ ...deps, db: tx, afterCommit: (effect) => effects.push(effect) }, machine);
  });
  for (const effect of effects) await effect(deps).catch(() => undefined);
  return result;
}

/** The delayed job and the sweep agree on the locked connection and the shared socket boot grace. */
export async function noticeComputerDown(deps: NotificationDeps, machineId: string) {
  const now = deps.now?.() ?? new Date();
  return withComputerOutage(deps, machineId, async (locked, m) => {
    const { db } = locked;
    if (shownOnline(m, now)) return;
    const grace = await computerReconnectUntil(db, now);
    if (grace) return grace;
    if (await awayByPlan(db, m, now)) return;
    const start = await currentOutage(db, m);
    if (!start) return;
    const latestLoss = Math.max(
      start.getTime(),
      m.lastSeenAt?.getTime() ?? 0,
      Date.parse(m.disconnects[0]?.at ?? "") || 0,
    );
    if (now.getTime() - latestLoss < DOWN_NOTICE_MS) return;
    const groupKey = downGroup(m.id, start);
    const [told] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), eq(notifications.groupKey, groupKey)))
      .limit(1);
    if (told) return;
    for (const userId of await recipientsOf(locked, m)) {
      const waiting = await workVisibleTo(db, m, userId, start);
      if (!waiting) continue;
      await notify(locked, {
        orgId: m.orgId,
        userIds: [userId],
        kind: "computer_down",
        groupKey,
        source: { machineId: m.id, label: m.name },
        latest: {
          title: m.name,
          since: start.toISOString(),
          ...waiting,
          ...(m.kind === "connected" ? { reason: CONNECTED_COMPUTER_OUTAGE } : {}),
        },
      });
    }
  });
}

/** Keyset batches bound work each minute and skip a heartbeat already reported, including read or dismissed notices. */
export async function sweepConnectedComputerOutages(deps: NotificationDeps, after: string | null = null) {
  const now = deps.now?.() ?? new Date();
  const { db } = deps;
  if (await computerReconnectUntil(db, now)) return after;
  const rows = await db
    .select({ id: machines.id })
    .from(machines)
    .where(
      and(
        eq(machines.kind, "connected"),
        isNull(machines.deletedAt),
        isNull(machines.movedToMachineId),
        lte(machines.lastSeenAt, new Date(now.getTime() - DOWN_NOTICE_MS)),
        after ? gt(machines.id, after) : undefined,
        sql`not exists (select 1 from ${notifications} where ${notifications.orgId} = ${machines.orgId}
      and ${notifications.groupKey} = 'computer_down:' || ${machines.id}::text || ':' ||
        floor(extract(epoch from ${machines.lastSeenAt}) * 1000)::bigint::text)`,
        sql`(exists (select 1 from ${agents} where ${agents.orgId} = ${machines.orgId}
        and ${agents.machineId} = ${machines.id} and ${agents.archivedAt} is null)
      or exists (select 1 from ${agentRuns} where ${agentRuns.orgId} = ${machines.orgId}
        and ${agentRuns.waitingMachineId} = ${machines.id} and ${agentRuns.status} = 'waiting_input'))`,
      ),
    )
    .orderBy(machines.id)
    .limit(SWEEP_BATCH);
  for (const { id } of rows) await noticeComputerDown({ ...deps, now: () => now }, id);
  return rows.length === SWEEP_BATCH ? (rows.at(-1)?.id ?? null) : null;
}

/** Reconnect and close the outage in one transaction, before waiting work is woken. */
export async function noticeComputerBack(
  deps: NotificationDeps,
  machine: Pick<MachineRow, "id">,
  connect?: (db: Database) => Promise<void>,
) {
  const now = deps.now?.() ?? new Date();
  const accepted = await withComputerOutage(deps, machine.id, async (locked, m) => {
    const { db } = locked;
    await connect?.(db);
    // Most hellos follow a blip: no notification could have been sent.
    const earliest = m.kind === "connected" ? m.lastSeenAt : outageStart(m.disconnects);
    if (!earliest || now.getTime() - earliest.getTime() < DOWN_NOTICE_MS) return true;
    const start = await currentOutage(db, m);
    if (!start) return true;
    const groupKey = downGroup(m.id, start);
    const down = await db
      .select({ userId: notifications.userId })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), eq(notifications.groupKey, groupKey)));
    for (const { userId } of down) {
      if (!(await getMembership(db, userId, m.orgId))) continue;
      const waiting = await workVisibleTo(db, m, userId, start);
      await notify(locked, {
        orgId: m.orgId,
        userIds: [userId],
        kind: "computer_back",
        groupKey: backGroup(m.id, start),
        source: { machineId: m.id, label: m.name },
        latest: { title: m.name, since: start.toISOString(), ...waiting },
      });
    }
    if (down.length) await resolveNotifications(locked, m.orgId, { groupKey });
    return true;
  });
  return accepted === true;
}
