import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { and, countQueries, eq, inArray, schema, sql } from "@agenteschat/db";
import {
  COMPUTER_BACK_JOB,
  COMPUTER_DOWN_JOB,
  createAgent,
  createJobHandlers,
  createMachineHub,
  createRoutine,
  DOWN_JOIN_MS,
  DOWN_NOTICE_MS,
  downGroup,
  issueManagedMachine,
  type MachineHub,
  noticeComputerDown,
  noticeOn,
  notificationAlertsOn,
  openComputerReconnectWindow,
  outageStart,
  pollDeviceToken,
  reconnectComputer,
  setMachineMoving,
  setMachineStandby,
  setNoticePref,
  sweepConnectedComputerOutages,
} from "../src";
import { personalNotificationVisibleSql } from "../src/personal-agents/operator";
import { addMember, type Fixture, SECRET, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { provePrivacy } from "./personal-privacy";

/** "Computer down" and "back" (ADR 0241): who hears it, when, only in the inbox, and never for a computer away by plan. */

let f: Fixture;
let hub: MachineHub | null = null;
afterEach(async () => {
  await hub?.stop();
  hub = null;
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const MIN = 60_000;
const T0 = Date.parse("2026-11-23T22:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const close = (connectedAt: number, closedAt: number) => ({
  connectedAt: at(connectedAt),
  at: at(closedAt),
  code: 1006,
  reason: "",
});

describe("outageStart", () => {
  test("the last close, joined with the closes before it the computer came back from for under 30 minutes", () => {
    expect(outageStart([])).toBeNull();
    // Up for an hour before it went: an outage of its own.
    expect(outageStart([close(-60 * MIN, 0)])?.toISOString()).toBe(at(0));
    // Back 5 minutes, gone again: one outage since the first close.
    expect(outageStart([close(5 * MIN, 10 * MIN), close(-60 * MIN, 0)])?.toISOString()).toBe(at(0));
    // Back for 30 minutes or more: a new outage.
    expect(outageStart([close(5 * MIN, 5 * MIN + DOWN_JOIN_MS), close(-60 * MIN, 0)])?.toISOString()).toBe(
      at(5 * MIN + DOWN_JOIN_MS),
    );
    // A "back" told at minute 6: what came before it is over.
    expect(outageStart([close(5 * MIN, 10 * MIN), close(-60 * MIN, 0)], T0 + 6 * MIN)?.toISOString()).toBe(
      at(10 * MIN),
    );
    // No close since then: no outage.
    expect(outageStart([close(-60 * MIN, 0)], T0 + MIN)).toBeNull();
  });
});

/** The workspace's own computer, redeemed, that went away at T0 after an hour up. */
async function managedComputer() {
  const issued = await issueManagedMachine({ db: f.db }, f.org.id);
  if (!issued) throw new Error("no org");
  const token = await pollDeviceToken({ db: f.db }, issued.enrollCode);
  if (!token.ok) throw new Error(`enroll failed: ${token.error}`);
  await wentAway(issued.machineId);
  return { machineId: issued.machineId, token: token.token };
}

async function wentAway(machineId: string, disconnects = [close(-60 * MIN, 0)]) {
  await f.db
    .update(schema.machines)
    .set({ online: false, lastSeenAt: new Date(disconnects[0]?.at ?? at(0)), disconnects })
    .where(eq(schema.machines.id, machineId));
}

const deps = (ms: number) => ({ db: f.db, pubsub: f.pubsub, now: () => new Date(T0 + ms) });

/** An hour away: past every wait the notices ever had. */
const HOUR = 60 * MIN;

const notices = (kind: string) =>
  f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, kind)));

/** What left for an inbox or a device: emails and pushes. */
const sent = async () =>
  (
    await f.db
      .select()
      .from(schema.outbox)
      .where(inArray(schema.outbox.kind, ["email.send", "push.send"]))
  ).map((j) => j.kind);

const recoveryJobs = () => f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, COMPUTER_BACK_JOB));
const reconnect = (ms: number, id: string) =>
  reconnectComputer(deps(ms), { id }, async (tx) => {
    await tx
      .update(schema.machines)
      .set({ online: true, lastSeenAt: new Date(at(ms)) })
      .where(eq(schema.machines.id, id));
  });
const recover = async () => {
  const handler = createJobHandlers(f.jobDeps)[COMPUTER_BACK_JOB];
  if (!handler) throw new Error("no recovery handler");
  for (const job of await recoveryJobs()) await handler(job, { finalAttempt: false });
};

/** The owner has a phone, so a notice that pushes would queue `push.send`. */
const ownerPhone = () =>
  f.db
    .insert(schema.pushDevices)
    .values({ userId: f.owner.id, token: "ExponentPushToken[fake-owner]", platform: "ios", locale: "en" });

describe("computer down", () => {
  test("after 10 minutes who configures the workspace hears it once, in the inbox only; members never", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "Bruno");
    const { machineId } = await managedComputer();
    await ownerPhone();

    await noticeComputerDown(deps(DOWN_NOTICE_MS - MIN), machineId);
    expect(await notices("computer_down")).toHaveLength(0);

    await noticeComputerDown(deps(DOWN_NOTICE_MS), machineId);
    await noticeComputerDown(deps(DOWN_NOTICE_MS + MIN), machineId);
    const down = await notices("computer_down");
    expect(down.map((n) => n.userId)).toEqual([f.owner.id]);
    expect(down.map((n) => n.userId)).not.toContain(member.id);
    expect(down[0]).toMatchObject({
      groupKey: downGroup(machineId, new Date(T0)),
      source: { machineId },
      latest: { since: at(0), runs: 0, calls: 0 },
    });
    // Away an hour: still one row, and no email or push ever, nor a desktop banner.
    await noticeComputerDown(deps(HOUR), machineId);
    expect(await notices("computer_down")).toHaveLength(1);
    expect(await sent()).toEqual([]);
    expect(noticeOn({}, "computer_down", false)).toBe(false);
  });

  test("never for a computer in standby, one moving hosts, or a workspace on hold", async () => {
    f = await setup();
    const { machineId } = await managedComputer();

    await setMachineStandby({ db: f.db, pubsub: f.pubsub }, f.org.id, machineId, true);
    await noticeComputerDown(deps(HOUR), machineId);
    await setMachineStandby({ db: f.db, pubsub: f.pubsub }, f.org.id, machineId, false);
    // Taken out of standby it is waking: what this test's clock calls the past, so it is cleared here.
    await f.db.update(schema.machines).set({ wakeWantedAt: null }).where(eq(schema.machines.id, machineId));

    expect(await setMachineMoving({ db: f.db, pubsub: f.pubsub }, f.org.id, machineId, true)).toEqual({ moving: true });
    await noticeComputerDown(deps(HOUR), machineId);
    expect(await notices("computer_down")).toHaveLength(0);
    expect(await sent()).toEqual([]);

    // A move nobody ended hours ago no longer covers it.
    await f.db
      .update(schema.machines)
      .set({ movingAt: new Date(T0 - 3 * 3600_000) })
      .where(eq(schema.machines.id, machineId));
    await noticeComputerDown(deps(DOWN_NOTICE_MS), machineId);
    expect(await notices("computer_down")).toHaveLength(1);
  });

  test("a computer someone brought counts only while work waits for it", async () => {
    f = await setup();
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Laptop" });
    await wentAway(paired.machineId);

    await noticeComputerDown(deps(DOWN_NOTICE_MS), paired.machineId);
    expect(await notices("computer_down")).toHaveLength(0);

    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
        waitingMachineId: paired.machineId,
      })
      .returning();
    expect(run).toBeDefined();
    await noticeComputerDown(deps(DOWN_NOTICE_MS), paired.machineId);
    expect((await notices("computer_down")).map((n) => n.latest)).toEqual([expect.objectContaining({ runs: 1 })]);
  });
  test("a stale heartbeat with no close tells the owner and admins after boot, honoring device preferences", async () => {
    f = await setup();
    const pairer = await addMember(f.db, f.org.id, "member", "Alex");
    const outsider = await addMember(f.db, f.org.id, "member", "Sam");
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, pairer.id, f.org.id, { name: "Laptop" });
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
    await wentAway(machineId, []);
    await f.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));
    await ownerPhone();
    await f.db.insert(schema.pushDevices).values({
      userId: pairer.id,
      token: "ExponentPushToken[fake-pairer]",
      platform: "ios",
      locale: "en",
    });
    await setNoticePref(f.db, f.org.id, f.owner.id, "computers", false);
    await openComputerReconnectWindow(f.db, new Date(T0 + HOUR));
    await noticeComputerDown(deps(HOUR + DOWN_NOTICE_MS - 1), machineId);
    await sweepConnectedComputerOutages(deps(HOUR + DOWN_NOTICE_MS - 1));
    expect(await notices("computer_down")).toHaveLength(0);

    const due = deps(HOUR + DOWN_NOTICE_MS);
    await Promise.all([sweepConnectedComputerOutages(due), noticeComputerDown(due, machineId)]);
    const noCheck = new Proxy(f.db, {
      get(target, key) {
        if (key === "transaction") throw new Error("the sweep checked an already reported heartbeat");
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await sweepConnectedComputerOutages({ ...deps(HOUR + DOWN_NOTICE_MS + MIN), db: noCheck });
    const down = await notices("computer_down");
    expect(new Set(down.map((n) => n.userId))).toEqual(new Set([pairer.id, f.owner.id]));
    expect(down).toHaveLength(2);
    expect(down.map((n) => n.userId)).not.toContain(outsider.id);
    expect(down[0]?.latest).toMatchObject({ title: "Laptop", since: at(0), reason: "machine_offline" });
    const outage = { kind: "computer_down", waiting: false, latest: { reason: "machine_offline" } };
    expect(notificationAlertsOn({ computers: true }, outage)).toBe(true);
    expect(notificationAlertsOn({ computers: true, mentionsAndRequestsOnly: true }, outage)).toBe(false);
    expect(await sent()).toEqual(["push.send"]);

    await reconnect(HOUR + DOWN_NOTICE_MS + 2 * MIN, machineId);
    await recover();
    expect(await notices("computer_back")).toHaveLength(2);
    expect((await notices("computer_down")).every((n) => n.doneAt !== null)).toBe(true);
    expect(await sent()).toEqual(["push.send"]);
  });
  test("a pairer cannot infer work by an agent whose details they cannot see", async () => {
    f = await setup();
    const pairer = await addMember(f.db, f.org.id, "member", "Computer owner");
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, pairer.id, f.org.id, { name: "Laptop" });
    await wentAway(machineId, []);
    await f.db
      .update(schema.agents)
      .set({ machineId, audienceMode: "owner", ownerUserId: f.owner.id })
      .where(eq(schema.agents.id, f.agent.id));
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      waitingMachineId: machineId,
    });
    await noticeComputerDown(deps(HOUR), machineId);
    expect((await notices("computer_down")).map((n) => [n.userId, n.latest.runs])).toEqual([[f.owner.id, 1]]);

    const shared = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Shared agent",
        handle: "shared-agent",
        role: "Tests",
        credentialId: f.credential.id,
        audienceMode: "everyone",
      },
      { model: "claude-sonnet-5-5" },
    );
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, shared.id));
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: shared.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      waitingMachineId: machineId,
    });
    const routineDeps = {
      db: f.db,
      pubsub: f.pubsub,
      hooks: { publicUrl: "https://agentes.test", secret: SECRET },
    };
    for (const agentId of [f.agent.id, shared.id]) {
      await f.db
        .insert(schema.channelMembers)
        .values({ orgId: f.org.id, channelId: f.general.id, agentId })
        .onConflictDoNothing();
      const routine = await createRoutine(routineDeps, f.owner.id, f.org.id, {
        name: "Runner hook",
        agentId,
        prompt: "Check the request.",
        target: { type: "channel", channelId: f.general.id },
        trigger: { type: "webhook" },
      });
      await f.db.insert(schema.routineHookCalls).values({
        orgId: f.org.id,
        routineId: routine.id,
        outcome: "accepted",
        status: 202,
        createdAt: new Date(at(MIN)),
      });
    }
    await f.db
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "computer_down")));
    const totals = async (kind: string) =>
      new Map((await notices(kind)).map((n) => [n.userId, [n.latest.runs, n.latest.calls]]));
    const expected = new Map([
      [f.owner.id, [2, 2]],
      [pairer.id, [1, 1]],
    ]);
    const { queries } = await countQueries(() => noticeComputerDown({ ...deps(HOUR), pubsub: undefined }, machineId));
    expect(queries).toBeLessThanOrEqual(17);
    expect(await totals("computer_down")).toEqual(expected);
    await reconnect(HOUR + MIN, machineId);
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", waitingMachineId: null })
      .where(eq(schema.agentRuns.orgId, f.org.id));
    await recover();
    expect(await totals("computer_back")).toEqual(expected);
  });

  test("when a hello has taken the machine, a concurrent down check re-reads it before writing", async () => {
    f = await setup();
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Laptop" });
    await wentAway(machineId, []);
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
    await ownerPhone();
    const locked = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hello = reconnectComputer(deps(HOUR), { id: machineId }, async (tx) => {
      locked.resolve();
      await resume.promise;
      await tx
        .update(schema.machines)
        .set({ online: true, lastSeenAt: new Date(at(HOUR)) })
        .where(eq(schema.machines.id, machineId));
    });
    await locked.promise;
    const check = noticeComputerDown(deps(HOUR + 1), machineId);
    resume.resolve();
    await Promise.all([hello, check]);
    expect(await notices("computer_down")).toEqual([]);
    expect(await sent()).toEqual([]);
  });
});

describe("computer back", () => {
  test("only after a down was told: to the same people, with how long and what waited; the down is done", async () => {
    f = await setup();
    const { machineId } = await managedComputer();
    // Back after 5 minutes: nobody was told it went, nobody hears it is back.
    await reconnect(5 * MIN, machineId);
    expect(await recoveryJobs()).toEqual([]);

    await wentAway(machineId);
    await noticeComputerDown(deps(HOUR), machineId);
    await ownerPhone();
    await reconnect(HOUR + 2 * MIN, machineId);
    await reconnect(HOUR + 3 * MIN, machineId);
    expect(await recoveryJobs()).toHaveLength(1);
    await recover();
    await recover();
    const back = await notices("computer_back");
    expect(back.map((n) => [n.userId, n.latest])).toEqual([[f.owner.id, expect.objectContaining({ since: at(0) })]]);
    expect((await notices("computer_down")).every((n) => n.doneAt !== null)).toBe(true);
    // Inbox only: no email or push that it is back either.
    expect(await sent()).toEqual([]);
    expect(noticeOn({}, "computer_back", false)).toBe(false);

    // It goes again 10 minutes after the back: a new outage, told again after its own 10 minutes.
    const back3 = HOUR + 3 * MIN;
    await wentAway(machineId, [close(back3, back3 + 10 * MIN), close(-60 * MIN, 0)]);
    await noticeComputerDown(deps(back3 + 10 * MIN + DOWN_NOTICE_MS), machineId);
    expect((await notices("computer_down")).map((n) => n.latest.since).sort()).toEqual([at(0), at(back3 + 10 * MIN)]);
  });

  test("a recovery queued before the next close only resolves the outage it captured", async () => {
    f = await setup();
    const { machineId } = await managedComputer();
    await noticeComputerDown(deps(HOUR), machineId);
    const backAt = HOUR + MIN;
    await reconnect(backAt, machineId);
    const closesAgain = backAt + 2 * MIN;
    await wentAway(machineId, [close(backAt, closesAgain), close(-60 * MIN, 0)]);
    await noticeComputerDown(deps(closesAgain + DOWN_NOTICE_MS), machineId);

    expect(await notices("computer_down")).toHaveLength(2);
    await recover();
    const down = await notices("computer_down");
    expect(down.find((notice) => notice.latest.since === at(0))?.doneAt).not.toBeNull();
    expect(down.find((notice) => notice.latest.since === at(closesAgain))?.doneAt).toBeNull();
  });

  test("hello welcomes the runner and persists recovery even when a recovery notification write fails", async () => {
    f = await setup();
    const { machineId, token } = await managedComputer();
    hub = createMachineHub({ db: f.db, pubsub: f.pubsub, replicaId: "replica-a" });
    const frames: string[] = [];
    const hello = async () => {
      const conn = hub?.open({ send: (frame) => frames.push(frame), close: () => {} });
      if (!conn || !hub) throw new Error("no hub");
      await hub.message(
        conn,
        JSON.stringify({
          type: "hello",
          token,
          hostname: "vm-7f3a",
          os: "linux",
          arch: "x64",
          version: "1.0.0",
          protocol: MACHINE_PROTOCOL_VERSION,
          workspace: "/var/lib/agentes-runner/work",
          exec: true,
        }),
      );
      return conn;
    };
    const conn = await hello();
    await hub.close(conn);
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, COMPUTER_DOWN_JOB));
    // One check, the notice's: no second one for an email.
    expect(jobs.map((j) => j.payload)).toEqual([{ machineId, stage: "down" }]);

    // Away long enough and told: its next hello says it is back.
    await wentAway(machineId, [close(-60 * MIN, -20 * MIN)]);
    await noticeComputerDown(deps(0), machineId);
    expect(await notices("computer_down")).toHaveLength(1);
    await f.db.execute(sql`create function refuse_recovery() returns trigger language plpgsql as $$
      begin if new.kind = 'computer_back' then raise exception 'inbox unavailable'; end if; return new; end $$`);
    await f.db.execute(sql`create trigger refuse_recovery before insert on notifications
      for each row execute function refuse_recovery()`);
    frames.length = 0;
    await hello();
    expect(frames.some((frame) => JSON.parse(frame).type === "welcome")).toBe(true);
    expect(await recoveryJobs()).toHaveLength(1);
    await expect(recover()).rejects.toThrow();
    expect((await f.db.select().from(schema.machines).where(eq(schema.machines.id, machineId)))[0]?.online).toBe(true);
    expect(await notices("computer_back")).toEqual([]);
    expect((await notices("computer_down"))[0]?.doneAt).toBeNull();

    await f.db.execute(sql`drop trigger refuse_recovery on notifications`);
    await recover();
    await recover();
    expect(await notices("computer_back")).toHaveLength(1);
    expect((await notices("computer_down"))[0]?.doneAt).not.toBeNull();
  });

  test("a connected runner with a pre-deploy close key is told once and its old notice is resolved", async () => {
    f = await setup();
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Laptop" });
    await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, f.agent.id));
    await wentAway(machineId, [close(-60 * MIN, MIN)]);
    await f.db
      .update(schema.machines)
      .set({ lastSeenAt: new Date(at(0)) })
      .where(eq(schema.machines.id, machineId));
    const legacyKey = downGroup(machineId, new Date(at(MIN)));
    await f.db.insert(schema.notifications).values({
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "computer_down",
      groupKey: legacyKey,
      source: { machineId, label: "Laptop" },
      latest: { title: "Laptop", since: at(MIN) },
    });
    await ownerPhone();
    await noticeComputerDown(deps(HOUR), machineId);
    await sweepConnectedComputerOutages(deps(HOUR));
    expect((await notices("computer_down")).map((notice) => notice.groupKey)).toEqual([legacyKey]);
    expect(await sent()).toEqual([]);

    await reconnect(HOUR + MIN, machineId);
    await recover();
    expect((await notices("computer_down"))[0]?.doneAt).not.toBeNull();
    expect((await notices("computer_back"))[0]?.latest.since).toBe(at(MIN));
  });
});

provePrivacy(import.meta.path)("computer down and recovery hide personal counters in diagnostics", async (compare) => {
  f = await setup();
  const { machineId } = await managedComputer();
  const agent = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Personal", handle: "personal", scope: "personal" },
    { model: f.agent.model },
  );
  await f.db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, agent.id));
  await f.db.insert(schema.agentRuns).values({
    orgId: f.org.id,
    agentId: agent.id,
    channelId: f.general.id,
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
    trigger: "mention",
    hop: 1,
    status: "waiting_input",
    waitingMachineId: machineId,
  });
  await noticeComputerDown(deps(HOUR), machineId);
  await reconnect(HOUR + MIN, machineId);
  await recover();
  for (const kind of ["computer_down", "computer_back"]) {
    const [owner] = await notices(kind);
    expect(owner?.latest.runs).toBe(1);
    const diagnostic = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.id, owner?.id ?? crypto.randomUUID()), personalNotificationVisibleSql()));
    compare(owner, diagnostic, owner?.id ?? "missing owner notice");
  }
});
