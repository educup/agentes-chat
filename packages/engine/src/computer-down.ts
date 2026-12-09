import { and, count, type Database, eq, gt, gte, inArray, isNull, lte, or, schema, sql } from "@agenteschat/db";
import { listsAgentForMemberSql } from "./audience";
import { type MachineRow, shownMoving, shownOnline, shownReconnecting } from "./machines";
import { CONNECTED_COMPUTER_OUTAGE } from "./notice-prefs";
import { type NotificationDeps, notifyMember, resolveNotifications } from "./notifications";
import { enqueue } from "./outbox";
import { maySql } from "./permissions";
import { accountInUse, orgStanding, workRefusal } from "./standing";

const {
  agentRuns,
  agents,
  machines,
  notifications,
  organizationMembers,
  outbox,
  routineHookCalls,
  routines,
  serverTasks,
  users,
} = schema;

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
export const COMPUTER_BACK_JOB = "machine.back_notice";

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

const recoveryKey = (machineId: string, start: Date) => `${COMPUTER_BACK_JOB}:${machineId}:${start.getTime()}`;

/** Close-based key used by workspace computers and by connected computers before heartbeat detection. */
async function closeBasedOutage(db: Database, m: MachineRow): Promise<Date | null> {
  let after = 0;
  for (let i = 0; i <= m.disconnects.length; i++) {
    const start = outageStart(m.disconnects, after);
    if (!start) return null;
    const [back] = await db
      .select({ at: sql<Date | null>`max(${notifications.createdAt})`.mapWith(notifications.createdAt) })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), eq(notifications.groupKey, backGroup(m.id, start))));
    const [queued] = await db
      .select({ at: sql<string | null>`${outbox.payload}->>'reconnectedAt'` })
      .from(outbox)
      .where(eq(outbox.dedupeKey, recoveryKey(m.id, start)));
    const queuedAt = queued?.at ? Date.parse(queued.at) : 0;
    after = Math.max(back?.at?.getTime() ?? 0, queuedAt);
    if (!after) return start;
  }
  return null;
}

async function currentOutage(db: Database, m: MachineRow) {
  const sawClose = Date.parse(m.disconnects[0]?.at ?? "") >= (m.lastSeenAt?.getTime() ?? 0);
  const close = m.kind !== "connected" || sawClose ? await closeBasedOutage(db, m) : null;
  const start = m.kind === "connected" ? (m.lastSeenAt ?? close) : close;
  if (!start) return null;
  const starts = close && close.getTime() !== start.getTime() ? [close, start] : [start];
  return { start, starts, keys: starts.map((since) => downGroup(m.id, since)) };
}

interface MachineWork {
  agentId: string;
  assigned: boolean;
  runs: number;
  calls: number;
}

/** Count each agent's work once. Recovery takes this snapshot before the hub wakes the runs. */
async function machineWork(db: Database, m: MachineRow, since: Date): Promise<MachineWork[]> {
  const runs = db
    .select({ agentId: agentRuns.agentId, n: count().as("runs") })
    .from(agentRuns)
    .where(
      and(eq(agentRuns.orgId, m.orgId), eq(agentRuns.status, "waiting_input"), eq(agentRuns.waitingMachineId, m.id)),
    )
    .groupBy(agentRuns.agentId)
    .as("waiting_runs");
  const calls = db
    .select({ agentId: routines.agentId, n: count().as("calls") })
    .from(routineHookCalls)
    .innerJoin(routines, eq(routines.id, routineHookCalls.routineId))
    .innerJoin(agents, and(eq(agents.id, routines.agentId), eq(agents.machineId, m.id)))
    .where(
      and(
        eq(routineHookCalls.orgId, m.orgId),
        eq(routineHookCalls.outcome, "accepted"),
        eq(routineHookCalls.test, false),
        gte(routineHookCalls.createdAt, since),
      ),
    )
    .groupBy(routines.agentId)
    .as("waiting_calls");
  return db
    .select({
      agentId: agents.id,
      assigned: sql<boolean>`coalesce(${agents.machineId} = ${m.id}, false)`,
      runs: sql<number>`coalesce(${runs.n}, 0)`.mapWith(Number),
      calls: sql<number>`case when ${agents.machineId} = ${m.id} then coalesce(${calls.n}, 0) else 0 end`.mapWith(
        Number,
      ),
    })
    .from(agents)
    .leftJoin(runs, eq(runs.agentId, agents.id))
    .leftJoin(calls, eq(calls.agentId, agents.id))
    .where(
      and(
        eq(agents.orgId, m.orgId),
        isNull(agents.archivedAt),
        or(eq(agents.machineId, m.id), sql`${runs.n} is not null`),
      ),
    );
}

/** Eligibility and both counters share one visibility predicate and one membership query for all recipients. */
async function workVisibleTo(db: Database, m: MachineRow, work: MachineWork[], recoveryUserIds?: string[]) {
  const { userId, orgId, noticePrefs } = organizationMembers;
  // ADR 0283 adds owner-only access to personal work in this join, for both notices.
  const visible = and(
    eq(agents.orgId, orgId),
    isNull(agents.archivedAt),
    inArray(
      agents.id,
      work.map((item) => item.agentId),
    ),
    listsAgentForMemberSql("agents", sql`${orgId}`, sql`${userId}`),
  );
  const rows = await db
    .select({ userId, prefs: noticePrefs, agentId: agents.id, scope: agents.scope })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, userId))
    .leftJoin(agents, visible)
    .where(
      and(
        eq(orgId, m.orgId),
        accountInUse,
        recoveryUserIds
          ? inArray(userId, recoveryUserIds)
          : or(
              maySql(orgId, userId, "configure"),
              m.kind === "connected" && m.pairedByUserId ? eq(userId, m.pairedByUserId) : undefined,
            ),
      ),
    );
  const byAgent = new Map(work.map((item) => [item.agentId, item]));
  const byRecipient = new Map<
    string,
    {
      prefs: (typeof organizationMembers.$inferSelect)["noticePrefs"];
      assigned: boolean;
      runs: number;
      calls: number;
      personalAgentId?: string;
    }
  >();
  for (const row of rows) {
    const totals = byRecipient.get(row.userId) ?? {
      prefs: row.prefs,
      assigned: false,
      runs: 0,
      calls: 0,
      personalAgentId: undefined,
    };
    const item = row.agentId ? byAgent.get(row.agentId) : undefined;
    if (item) {
      totals.assigned ||= item.assigned;
      totals.runs += item.runs;
      totals.calls += item.calls;
      // Each recipient only counts their own personal agents. Keep one source ID so diagnostic reads hide the notice.
      if (row.scope === "personal") totals.personalAgentId = item.agentId;
    }
    byRecipient.set(row.userId, totals);
  }
  return byRecipient;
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
    const outage = await currentOutage(db, m);
    if (!outage) return;
    const { start, keys } = outage;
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
      .where(and(eq(notifications.orgId, m.orgId), inArray(notifications.groupKey, keys)))
      .limit(1);
    if (told) return;
    const work = await workVisibleTo(db, m, await machineWork(db, m, start));
    for (const [userId, { prefs, assigned, runs, calls, personalAgentId }] of work) {
      if (m.kind === "connected" && !assigned && runs === 0) continue;
      await notifyMember(
        locked,
        {
          orgId: m.orgId,
          kind: "computer_down",
          groupKey,
          source: { machineId: m.id, label: m.name, agentId: personalAgentId },
          latest: {
            title: m.name,
            since: start.toISOString(),
            runs,
            calls,
            ...(m.kind === "connected" ? { reason: CONNECTED_COMPUTER_OUTAGE } : {}),
          },
        },
        { userId, prefs },
      );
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

/** Commit the hello with the recovery intent. Delivery must never hold up the socket. */
export async function reconnectComputer(
  deps: NotificationDeps,
  machine: Pick<MachineRow, "id">,
  connect: (db: Database) => Promise<void>,
) {
  const now = deps.now?.() ?? new Date();
  const accepted = await withComputerOutage(deps, machine.id, async ({ db }, m) => {
    await connect(db);
    const earliest = m.kind === "connected" ? (m.lastSeenAt ?? outageStart(m.disconnects)) : outageStart(m.disconnects);
    if (!earliest || now.getTime() - earliest.getTime() < DOWN_NOTICE_MS) return true;
    const outage = await currentOutage(db, m);
    if (!outage) return true;
    const down = await db
      .selectDistinct({ key: notifications.groupKey })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), inArray(notifications.groupKey, outage.keys)));
    if (!down.length) return true;
    const keys = outage.keys.filter((key) => down.some((notice) => notice.key === key));
    const since = outage.starts.find((start) => downGroup(m.id, start) === keys[0]) ?? outage.start;
    await enqueue(db, {
      orgId: m.orgId,
      kind: COMPUTER_BACK_JOB,
      payload: {
        machineId: m.id,
        since: since.toISOString(),
        reconnectedAt: now.toISOString(),
        keys,
        work: await machineWork(db, m, since),
      },
      dedupeKey: recoveryKey(m.id, since),
    });
    return true;
  });
  return accepted === true;
}

/** The worker retries delivery against the captured outage, even after another connection or outage. */
export async function deliverComputerBack(deps: NotificationDeps, payload: Record<string, unknown>) {
  const { machineId, since, reconnectedAt, keys, work } = payload as {
    machineId: string;
    since: string;
    reconnectedAt: string;
    keys: string[];
    work: MachineWork[];
  };
  await withComputerOutage(deps, machineId, async (locked, m) => {
    const { db } = locked;
    const down = await db
      .select({ id: notifications.id, userId: notifications.userId })
      .from(notifications)
      .where(and(eq(notifications.orgId, m.orgId), inArray(notifications.groupKey, keys)));
    if (!down.length) return;
    const recipients = await workVisibleTo(db, m, work, [...new Set(down.map((notice) => notice.userId))]);
    for (const [userId, { prefs, runs, calls, personalAgentId }] of recipients) {
      await notifyMember(
        { ...locked, now: () => new Date(reconnectedAt) },
        {
          orgId: m.orgId,
          kind: "computer_back",
          groupKey: backGroup(m.id, new Date(since)),
          source: { machineId: m.id, label: m.name, agentId: personalAgentId },
          latest: { title: m.name, since, runs, calls },
        },
        { userId, prefs },
      );
    }
    await resolveNotifications(locked, m.orgId, { ids: down.map((notice) => notice.id) });
  });
}
