import { afterEach, expect, test } from "bun:test";
import { EGRESS_ONLY_PROTOCOL, type MachineRequest, STREAM_CLOSE } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  type Brain,
  type BrainEvent,
  createEgressFetch,
  createEgressRelay,
  createJobHandlers,
  drainOutbox,
  issueManagedMachine,
  lentCutOffSince,
  listMachines,
  MachineRequestError,
  type MachineStatus,
  operatorMachine,
  operatorMachines,
  postPersonMessage,
  resolveBrain,
} from "../src";
import type { MachineHub } from "../src/machine-hub";
import { type Fixture, setup } from "./fixtures";
import { connectedComputer, fakeRunner, pairMachine, RUNNER } from "./machine-fixtures";
import { fakeSocket, until } from "./stream-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const pair = async (name: string) =>
  (
    await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name,
      ...RUNNER,
      protocol: EGRESS_ONLY_PROTOCOL,
      exec: true,
    })
  ).machineId;
const stalledAt = async (id: string) =>
  (await f.db.select().from(schema.machines).where(eq(schema.machines.id, id)))[0]?.egressStalledAt ?? null;

test("cut off since: the last lender lent only to stop carrying, never before its sharing went on", () => {
  const at = (iso: string) => new Date(iso);
  const now = at("2026-12-10T12:00:00Z");
  const lender = {
    kind: "connected" as const,
    online: true,
    lastSeenAt: now,
    deletedAt: null,
    createdAt: at("2026-12-01T00:00:00Z"),
    egressShare: true,
    egressShareAt: at("2026-12-10T11:28:00Z"),
    egressOnly: true,
    egressStalledAt: at("2026-12-10T09:03:00Z"),
  };
  expect(lentCutOffSince([lender], now)).toEqual(at("2026-12-10T11:28:00Z"));
  expect(lentCutOffSince([{ ...lender, egressStalledAt: null }], now)).toBeNull();
  expect(lentCutOffSince([{ ...lender, egressOnly: false }], now)).toBeNull();
  const away = { ...lender, online: false, lastSeenAt: at("2026-12-10T11:50:00Z"), egressStalledAt: null };
  expect(lentCutOffSince([lender, away], now)).toEqual(at("2026-12-10T11:50:00Z"));
});

/** A lent computer online whose dials fail or succeed as `carries` says, on a clock the test moves. */
async function lending() {
  const laptop = await pair("Ana's laptop");
  const managed = await issueManagedMachine({ db: f.db }, f.org.id);
  if (!managed) throw new Error("no managed computer");
  const state = {
    carries: false,
    /** A port its network drops while it carries the rest. */
    drops: null as number | null,
    at: Date.parse("2026-12-10T09:00:00Z"),
    asked: 0,
  };
  const relay = createEgressRelay({
    db: f.db,
    now: () => state.at,
    hub: {
      status: async () => ({ online: true }) as never,
      async call(_machineId, request: MachineRequest) {
        if (request.op !== "egress.dial") throw new Error(`unexpected ${request.op}`);
        state.asked++;
        if (!state.carries || request.port === state.drops)
          throw new MachineRequestError("not_found", "The site didn't answer in time");
        relay.claim(
          { type: "stream.hello", token: "agm_unused", streamId: request.streamId },
          laptop,
          fakeSocket().socket,
        );
        return { connected: true } as never;
      },
    },
  });
  const ask = async (host: string, port = 443) => {
    const s = fakeSocket();
    relay.claim(
      { type: "stream.hello", token: "agm_unused", streamId: "s".repeat(43), egress: { host, port } },
      managed.machineId,
      s.socket,
    );
    await until(() => s.closed !== null || s.sent.length > 0, "an answer");
    return s.closed ?? { code: "ready" };
  };
  return { laptop, managed: managed.machineId, relay, state, ask };
}

test("a lent computer online whose connections fail is passed over: the usual way, then it is tried again", async () => {
  f = await setup();
  const { laptop, state, ask } = await lending();

  // One site that doesn't answer says nothing of the computer: it is asked each time.
  for (let i = 0; i < 3; i++) expect((await ask("198.51.100.7", 853))?.code).toBe(STREAM_CLOSE.notFound);
  expect(state.asked).toBe(3);
  expect(await stalledAt(laptop)).toBeNull();
  // A second destination failing too: it carries nothing, so it is passed over like an offline one.
  expect((await ask("203.0.113.9", 853))?.code).toBe(STREAM_CLOSE.notFound);
  expect(await stalledAt(laptop)).toEqual(new Date(state.at));
  expect((await ask("shop.example"))?.code).toBe(STREAM_CLOSE.unreachable);
  expect(state.asked).toBe(4);

  // A minute on, one connection tries it again; still failing, it waits another minute.
  state.at += 60_000;
  expect((await ask("shop.example"))?.code).toBe(STREAM_CLOSE.notFound);
  expect(state.asked).toBe(5);
  expect((await ask("shop.example"))?.code).toBe(STREAM_CLOSE.unreachable);
  expect(state.asked).toBe(5);

  // Carrying again: it is back, and its mark is gone.
  state.at += 60_000;
  state.carries = true;
  expect(await ask("shop.example")).toEqual({ code: "ready" });
  await until(async () => (await stalledAt(laptop)) === null, "stall cleared");
  expect(await ask("shop.example")).toEqual({ code: "ready" });
});

test("a computer that drops one port but carries the web is passed over on that port alone", async () => {
  f = await setup();
  const { laptop, state, ask } = await lending();
  state.carries = true;
  state.drops = 853;
  // The web it carries in between doesn't hide that DNS over TLS never gets through.
  for (const host of ["198.51.100.7", "203.0.113.9", "198.51.100.7"]) {
    expect((await ask(host, 853))?.code).toBe(STREAM_CLOSE.notFound);
    expect(await ask("shop.example")).toEqual({ code: "ready" });
  }
  expect((await ask("203.0.113.9", 853))?.code).toBe(STREAM_CLOSE.unreachable);
  expect(state.asked).toBe(6);
  expect(await ask("shop.example")).toEqual({ code: "ready" });
  // It carries: nothing says otherwise to people.
  expect(await stalledAt(laptop)).toBeNull();
});

test("a stall holds no turn while the workspace's computer sleeps, and a lender back clears it", async () => {
  f = await setup({ machines: true });
  const { paired, runner } = await connectedComputer(f, {}, "Ana's laptop");
  await f.db
    .update(schema.machines)
    .set({ egressOnly: true, egressStalledAt: new Date() })
    .where(eq(schema.machines.id, paired.machineId));
  const own = await pair("Workspace");
  await f.db.update(schema.machines).set({ egressShare: false }).where(eq(schema.machines.id, own));
  await f.db.update(schema.agents).set({ machineId: own, brain: "claude_code" });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!agent || !run) throw new Error("missing rows");
  const machines = (standby: boolean) => ({
    status: async (id: string): Promise<MachineStatus> => ({
      id,
      orgId: f.org.id,
      name: id === paired.machineId ? "Ana's laptop" : "Workspace",
      kind: id === paired.machineId ? "connected" : "managed",
      online: true,
      ...(id === own && standby ? { standby } : {}),
      execAllowed: true,
      os: "linux",
      protocol: EGRESS_ONLY_PROTOCOL,
      executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
    }),
  });
  const code = async (standby: boolean) =>
    (await resolveBrain({ db: f.db, machines: machines(standby) }, agent, run, run.channelId)).unavailable?.code;
  expect(await code(false)).toBe("lent_stalled");
  // Asleep, nothing of its own tries the lender again: the turn wakes it and tries.
  expect(await code(true)).not.toBe("lent_stalled");

  runner.disconnect();
  await fakeRunner(f.machineHub as MachineHub).hello(paired.token);
  expect(await stalledAt(paired.machineId)).toBeNull();
  expect(await code(false)).toBeUndefined();
});

test("lent only and passing nothing on: no internet, said fast and as that computer's, to agents and on its page", async () => {
  f = await setup();
  const { laptop, managed, relay, state, ask } = await lending();
  await f.db.update(schema.machines).set({ egressOnly: true }).where(eq(schema.machines.id, laptop));
  await ask("198.51.100.7", 853);
  await ask("203.0.113.9", 853);
  await ask("198.51.100.7", 853);

  expect(await ask("shop.example")).toEqual({
    code: STREAM_CLOSE.notFound,
    reason: "Ana's laptop doesn't pass its connection on",
  });
  const lent = await createEgressFetch(relay).lentFetch(f.org.id);
  expect(lent?.fetch("https://shop.example/")).rejects.toThrow(
    "No internet: Ana's laptop is online but doesn't pass its connection on",
  );

  // Its page names it; the operator sees since when the agents are cut off.
  const now = new Date();
  await f.db.update(schema.machines).set({ online: true, lastSeenAt: now }).where(eq(schema.machines.id, laptop));
  const view = (await listMachines(f.db, f.owner.id, f.org.id)).find((m) => m.id === managed);
  expect(view?.egressOffline).toMatchObject({ machineId: laptop, name: "Ana's laptop", stalled: true });
  const listed = await operatorMachines(f.db, f.org.id);
  expect(listed?.machines.find((m) => m.id === laptop)?.egressStalledAt).toEqual(new Date(state.at));
  expect(listed?.machines.find((m) => m.id === managed)?.lentCutOffSince).toBeInstanceOf(Date);
  expect((await operatorMachine(f.db, managed))?.lentCutOffSince).toEqual(
    listed?.machines.find((m) => m.id === managed)?.lentCutOffSince ?? null,
  );

  // Its agents wait for it with words of their own, not as their AI provider's outage. The agent's computer stands
  // for the workspace's (its own sign-in is its owner's): it borrows, as `kind` says.
  const own = await pair("Workspace");
  await f.db.update(schema.machines).set({ egressShare: false }).where(eq(schema.machines.id, own));
  await f.db.update(schema.agents).set({ machineId: own, brain: "claude_code" });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!agent || !run) throw new Error("missing rows");
  const machines = {
    status: async (id: string): Promise<MachineStatus> => ({
      id,
      orgId: f.org.id,
      name: id === laptop ? "Ana's laptop" : "Workspace",
      kind: id === laptop ? "connected" : "managed",
      online: true,
      execAllowed: true,
      os: "linux",
      protocol: EGRESS_ONLY_PROTOCOL,
      executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
    }),
  };
  expect((await resolveBrain({ db: f.db, machines }, agent, run, run.channelId)).unavailable).toMatchObject({
    code: "lent_stalled",
    lent: { machineId: laptop, name: "Ana's laptop" },
  });

  // Carrying again, all of it ends.
  state.at += 60_000;
  state.carries = true;
  expect(await ask("shop.example")).toEqual({ code: "ready" });
  await until(async () => (await stalledAt(laptop)) === null, "stall cleared");
  expect((await resolveBrain({ db: f.db, machines }, agent, run, run.channelId)).unavailable).toBeUndefined();
  expect((await operatorMachines(f.db, f.org.id))?.machines.find((m) => m.id === managed)?.lentCutOffSince).toBeNull();
});

for (const retryable of [true, false])
  test(`a turn cut because the computer lent only stopped carrying waits for it, never as an outage (retryable: ${retryable})`, async () => {
    f = await setup();
    const laptop = await pair("Ana's laptop");
    // The agent's computer stands for the workspace's (its own sign-in is its owner's): it borrows, as `kind` says.
    const own = await pair("Workspace");
    await f.db.update(schema.machines).set({ egressShare: false }).where(eq(schema.machines.id, own));
    await f.db.update(schema.machines).set({ egressOnly: true }).where(eq(schema.machines.id, laptop));
    await f.db
      .update(schema.agents)
      .set({ machineId: own, brain: "claude_code" })
      .where(eq(schema.agents.id, f.agent.id));
    const brain: Brain = {
      kind: "claude_code",
      async *run(): AsyncIterable<BrainEvent> {
        // Mid-turn its lent connections began to fail, and the CLI can't resolve its API's name.
        await f.db.update(schema.machines).set({ egressStalledAt: new Date() }).where(eq(schema.machines.id, laptop));
        yield {
          type: "error",
          code: "claude_failed",
          message: "API Error: Can't reach the API server (EAI_AGAIN)",
          retryable,
        };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: {
        status: async (id: string): Promise<MachineStatus> => ({
          id,
          orgId: f.org.id,
          name: id === laptop ? "Ana's laptop" : "Workspace",
          kind: id === laptop ? "connected" : "managed",
          online: true,
          execAllowed: true,
          os: "linux",
          protocol: EGRESS_ONLY_PROTOCOL,
          executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
        }),
      },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
    await drainOutbox(f.db, handlers);

    const [run] = await f.db.select().from(schema.agentRuns);
    expect(run).toMatchObject({ status: "waiting_input", waitingMachineId: laptop });
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run?.id ?? ""));
    const errors = steps.filter((s) => s.kind === "error").map((s) => s.data as { reason?: string; code?: string });
    expect(errors).toContainEqual(expect.objectContaining({ reason: "brain_unavailable", code: "lent_stalled" }));
    expect(errors.map((e) => e.reason)).not.toContain("provider_outage");
  });
