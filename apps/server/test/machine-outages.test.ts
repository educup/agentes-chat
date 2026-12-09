import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { provePrivacy } from "../../../packages/engine/test/personal-privacy";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

const RUNNER = {
  hostname: "mac",
  os: "darwin",
  arch: "arm64",
  version: "0.8.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/Users/w/agentes",
  exec: true,
};
// Claude Code installed; the runner fetches the Antigravity CLI itself when Gemini needs it (ADR 0228 §6).
const CLAUDE = {
  claude: { version: "2.1.300", loggedIn: true },
  detectedAt: new Date().toISOString(),
  copies: { fetchable: ["antigravity" as const] },
};

async function start() {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["ok"] }) });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seeded = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${seeded.orgId}${path}`, init);
  const pair = async (name: string, online: boolean, ip: string) => {
    const { machineId } = await pairComputer(t, api, RUNNER, { name, ip });
    await t.db
      .update(schema.machines)
      .set({ online, lastSeenAt: online ? new Date() : new Date(Date.now() - 600_000), executors: CLAUDE })
      .where(eq(schema.machines.id, machineId));
    return machineId;
  };
  return { api, owner, pair, ...seeded };
}

test("outages and move-agents over HTTP: the contract the apps read", async () => {
  const { api, pair, agentId, orgId, channelId } = await start();
  const air = await pair("MacBook Air", false, "203.0.113.21");
  const pro = await pair("MacBook Pro", true, "203.0.113.22");
  const off = await pair("PC", false, "203.0.113.23");

  let res = await api("/machines/outages");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ outages: [], targets: expect.any(Array) });

  await t.db.update(schema.agents).set({ machineId: air, brain: "claude_code" }).where(eq(schema.agents.id, agentId));
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      waitingMachineId: air,
      transcript: {
        messages: [],
        waitingForBrain: { kind: "claude_code", machineId: air, code: "machine_offline", waitId: "w1" },
      },
    })
    .returning();

  res = await api("/machines/outages");
  const body = (await res.json()) as { outages: unknown[]; targets: unknown[] };
  expect(body.outages).toEqual([
    {
      machineId: air,
      name: "MacBook Air",
      platform: "mac",
      managed: false,
      offlineSince: expect.any(String),
      moving: false,
      maintenance: null,
      agents: [{ agentId, name: "Dev", brain: "claude_code", waiting: { routines: 0, conversations: 1 } }],
      waitingRuns: 1,
    },
  ]);
  // Both Macs' runners fetch the Antigravity CLI themselves: Gemini thinks there once an account signs in.
  expect(body.targets).toEqual([
    {
      kind: "machine",
      machineId: pro,
      name: "MacBook Pro",
      platform: "mac",
      managed: false,
      online: true,
      brains: ["claude_code", "antigravity"],
      reasonOff: null,
    },
    {
      kind: "machine",
      machineId: off,
      name: "PC",
      platform: "mac",
      managed: false,
      online: false,
      brains: ["claude_code", "antigravity"],
      reasonOff: "offline",
    },
  ]);

  // A bad body, an offline target.
  res = await api(`/machines/${air}/move-agents`, {
    json: { agentIds: [], target: { kind: "machine", machineId: off } },
  });
  expect(res.status).toBe(400);
  res = await api(`/machines/${air}/move-agents`, {
    json: { agentIds: [agentId], target: { kind: "machine", machineId: off } },
  });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("machine.target_offline");

  res = await api(`/machines/${air}/move-agents`, {
    json: { agentIds: [agentId], target: { kind: "machine", machineId: pro } },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ moved: [agentId], skipped: [], resumed: 1, stillWaiting: 0, planDropped: [] });
  const [moved] = await t.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, run?.id ?? ""));
  expect(moved?.waitingMachineId).toBe(pro);
  expect(((await (await api("/machines/outages")).json()) as { outages: unknown[] }).outages).toEqual([]);

  // Only this org's members.
  const stranger = browser(t);
  await signUp(stranger, "x@example.com");
  expect((await stranger(`/api/app/organizations/${orgId}/machines/outages`)).status).toBe(403);
});

test("a computer's queue over HTTP: every member reads it, only the org's own computers", async () => {
  const { api, pair, agentId, orgId, channelId } = await start();
  const pro = await pair("MacBook Pro", true, "203.0.113.22");
  const trigger = crypto.randomUUID();
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId,
      threadRootId: trigger,
      triggerMessageId: trigger,
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      waitingMachineId: pro,
      transcript: {
        messages: [],
        waitingForBrain: { kind: "claude_code", machineId: pro, code: "busy", waitId: "w1" },
        roomWaitSince: Date.now(),
      },
    })
    .returning();

  const res = await api(`/machines/${pro}/queue`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    machineId: pro,
    name: "MacBook Pro",
    moving: false,
    maintenance: null,
    working: [],
    waiting: [
      {
        runId: run?.id,
        agentId,
        purpose: { kind: "person", userId: null },
        where: { channelId, threadId: null, agents: false },
        people: false,
        position: 1,
        estimatedStartAt: null,
        after: [],
        canOpen: true,
        canStop: true,
      },
    ],
  });
  expect((await api(`/machines/${crypto.randomUUID()}/queue`)).status).toBe(404);
  const stranger = browser(t);
  await signUp(stranger, "x@example.com");
  expect((await stranger(`/api/app/organizations/${orgId}/machines/${pro}/queue`)).status).toBe(403);
});

test("the OpenAPI document lists both routes", async () => {
  await start();
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, unknown> };
  expect(Object.keys(doc.paths)).toContain("/app/organizations/{orgId}/machines/outages");
  expect(Object.keys(doc.paths)).toContain("/app/organizations/{orgId}/machines/{machineId}/move-agents");
  expect(Object.keys(doc.paths)).toContain("/app/organizations/{orgId}/machines/{machineId}/queue");
});

test("the runner snapshot is only returned through the viewer-scoped read and disappears after removal", async () => {
  const { api, pair, orgId, agentId } = await start();
  const channel = await api("/channels", {
    json: { name: "private-work", visibility: "private" },
  });
  expect(channel.status).toBe(201);
  const { id: channelId } = (await channel.json()) as { id: string };
  const id = await pair("Laptop", false, "203.0.113.27");
  const lastSeenAt = "2026-11-23T22:00:00.000Z";
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      channelId,
      agentId,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "failed",
      error: "brain_unavailable: Claude Code on Laptop is offline.",
      transcript: { offlineComputer: { id, lastSeenAt } },
    })
    .returning({ id: schema.agentRuns.id });
  if (!run) throw new Error("no run");

  await t.db.insert(schema.agentRunSteps).values([
    {
      orgId,
      runId: run.id,
      seq: 0,
      kind: "context",
      data: { brainFallback: { from: "claude_code", code: "machine_offline", message: "Laptop was offline" } },
    },
    {
      orgId,
      runId: run.id,
      seq: 1,
      kind: "error",
      data: { reason: "brain_unavailable", code: "machine_offline", message: "Laptop was offline", machineId: id },
    },
  ]);
  await t.db.insert(schema.messages).values({
    orgId,
    channelId,
    authorType: "agent",
    authorAgentId: agentId,
    agentRunId: run.id,
    body: "Laptop was offline",
    meta: {
      bodyCode: "brain_unavailable",
      bodyParams: { brain: "Claude Code", computer: "Laptop" },
      brainUnavailable: { brain: "claude_code", code: "machine_offline", machineId: id, lastSeenAt, agentId },
    },
  });

  const detail = await api(`/runs/${run.id}/computer-outage`);
  expect(detail.status).toBe(200);
  expect(await detail.json()).toEqual({ computer: { id, name: "Laptop", lastSeenAt } });
  const summary = await api(`/runs/${run.id}`);
  expect(summary.status).toBe(200);
  const raw = await summary.text();
  expect(raw).toContain('"errorCode":"run.machine_offline"');
  expect(raw).not.toContain(id);
  expect(raw).not.toContain(lastSeenAt);
  expect(raw).not.toContain("Laptop");
  expect(raw).toContain('"brainFallback":{"code":"machine_offline","from":"claude_code"}');

  const outsider = browser(t);
  const { user } = (await (await signUp(outsider, "outsider@example.com")).json()) as { user: { id: string } };
  // This reader can list the computer, but is outside the run's private conversation.
  await t.db.insert(schema.organizationMembers).values({ orgId, userId: user.id, role: "member" });
  expect((await outsider(`/api/app/organizations/${orgId}/machines`)).status).toBe(200);
  const denied = await outsider(`/api/app/organizations/${orgId}/runs/${run.id}/computer-outage`);
  expect(denied.ok).toBe(false);
  expect(await denied.text()).not.toContain(lastSeenAt);

  await t.db.update(schema.machines).set({ deletedAt: new Date() }).where(eq(schema.machines.id, id));
  expect(await (await api(`/runs/${run.id}/computer-outage`)).json()).toEqual({ computer: null });
  const history = await api(`/channels/${channelId}/messages`);
  expect(history.status).toBe(200);
  const oldNote = await history.text();
  expect(oldNote).toContain('"bodyCode":"brain_unavailable"');
  expect(oldNote).not.toContain("Laptop");
  expect(oldNote).not.toContain(id);
  expect(oldNote).not.toContain(lastSeenAt);
  expect(await (await api(`/runs/${run.id}`)).text()).not.toContain("Laptop");
});

provePrivacy(import.meta.path)(
  "personal run computer details require the owner even in a shared channel",
  async (compare) => {
    const { api, owner, pair, orgId, channelId, agentId } = await start();
    const admin = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
    const made = await api("/agents", { json: { name: "Personal", handle: "personal", scope: "personal" } });
    expect(made.status).toBe(201);
    const dot = (await made.json()) as { id: string };
    const machineId = await pair("Office laptop", false, "203.0.113.43");
    const lastSeenAt = "2026-11-23T22:00:00.000Z";
    const [personal, shared] = await t.db
      .insert(schema.agentRuns)
      .values(
        [dot.id, agentId].map((agentId) => ({
          orgId,
          agentId,
          channelId,
          threadRootId: crypto.randomUUID(),
          triggerMessageId: crypto.randomUUID(),
          trigger: "mention" as const,
          hop: 1,
          status: "failed" as const,
          transcript: { offlineComputer: { id: machineId, lastSeenAt } },
        })),
      )
      .returning({ id: schema.agentRuns.id });
    if (!personal || !shared) throw new Error("Missing runs");
    const path = (id: string) => `/runs/${id}/computer-outage`;
    const other = async (id: string) => (await admin(`/api/app/organizations/${orgId}${path(id)}`)).json();
    const ours = await (await api(path(personal.id))).json();
    const theirs = await other(personal.id);
    compare(ours, theirs, lastSeenAt);
    expect(theirs).toEqual(await other(crypto.randomUUID()));
    expect(await other(shared.id)).toEqual(ours);

    // A fresh disconnect appears early only when a run the viewer can see is visibly waiting.
    await t.db.update(schema.machines).set({ lastSeenAt: new Date() }).where(eq(schema.machines.id, machineId));
    await t.db.update(schema.agents).set({ brain: "claude_code", machineId }).where(eq(schema.agents.id, agentId));
    await t.db
      .update(schema.agentRuns)
      .set({ status: "waiting_input", waitingMachineId: machineId })
      .where(eq(schema.agentRuns.id, personal.id));
    const ownOutages = (await (await api("/machines/outages")).json()) as { outages: unknown };
    const otherOutages = (await (await admin(`/api/app/organizations/${orgId}/machines/outages`)).json()) as {
      outages: unknown;
    };
    compare(ownOutages.outages, otherOutages.outages, machineId);
  },
);
