import { afterEach, beforeEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION, orgTopic, userTopic } from "@agenteschat/adapters";
import { mentionTarget } from "@agenteschat/client/lib/directory";
import { and, eq, schema } from "@agenteschat/db";
import {
  addPersonSpend,
  deliverPush,
  indexSource,
  insertMessage,
  noteAccountFailure,
  openDm,
  PERSON_LIMIT_JOB,
  publishAccountHoldChanged,
  recordAudit,
  recordPlanUsage,
  registerPushDevice,
  setPersonLimits,
  storeOwnUsage,
  syncMachineAccounts,
} from "@agenteschat/engine";
import { pairMachine } from "../../../packages/engine/test/machine-fixtures";
import { provePrivacy } from "../../../packages/engine/test/personal-privacy";
import { providerLoginIdentity } from "../runner/codex-sign-in";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

const privacy = provePrivacy(import.meta.path);

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

type Row = Record<string, unknown> & { id: string; handle: string; cededHandles?: string[] };

/** The owner (an admin) with @dev, and two members who joined by invitation: Bruno and Carla. */
async function workspace(brunoRole: "admin" | "member" = "member") {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seeded = await seedOrg(owner);
  const bruno = await joinByInvitation(t, owner, seeded.orgId, "bruno@example.com", { role: brunoRole });
  const carla = await joinByInvitation(t, owner, seeded.orgId, "carla@example.com");
  const api = (b: typeof owner) => (path: string, init?: Parameters<typeof owner>[1]) =>
    b(`/api/app/organizations/${seeded.orgId}${path}`, init);
  return { ...seeded, owner: api(owner), bruno: api(bruno), carla: api(carla) };
}

const agentsOf = async (res: Response) => ((await res.json()) as { agents: Row[] }).agents;

async function seedUsage(orgId: string, agentId: string, model: string, runId?: string) {
  const createdAt = new Date();
  await t.db.update(schema.agents).set({ monthlyBudgetNanoUsd: 100_000_000 }).where(eq(schema.agents.id, agentId));
  await t.db.insert(schema.usageRecords).values({
    orgId,
    agentId,
    runId,
    provider: "anthropic",
    model,
    requestedModel: model,
    inputTokens: 400,
    outputTokens: 20,
    costNanoUsd: 25_000_000,
    createdAt,
  });
  await t.db
    .insert(schema.agentBudgetPeriods)
    .values({
      orgId,
      agentId,
      periodStart: `${createdAt.toISOString().slice(0, 7)}-01`,
      spentNanoUsd: 25_000_000,
    })
    .onConflictDoUpdate({
      target: [schema.agentBudgetPeriods.agentId, schema.agentBudgetPeriods.periodStart],
      set: { spentNanoUsd: 25_000_000 },
    });
}

test("a member makes a personal agent; nobody else learns its settings, and older apps don't list it", async () => {
  const w = await workspace();
  const made = await w.bruno("/agents", {
    json: { name: "Dot", handle: "dot", scope: "personal", instructions: "Resuma meus canais." },
  });
  expect(made.status).toBe(201);
  const dot = (await made.json()) as Row;
  expect(dot).toMatchObject({ scope: "personal", audienceMode: "owner", owns: true, canEdit: true, canManage: false });

  // Its owner lists it in full.
  const mine = (await agentsOf(await w.bruno("/agents"))).find((a) => a.id === dot.id);
  expect(mine).toMatchObject({ instructions: "Resuma meus canais.", scope: "personal" });

  // Another member: not at all without `personal=1` (an older app), a name-only row with it.
  expect((await agentsOf(await w.carla("/agents"))).map((a) => a.id)).not.toContain(dot.id);
  const stub = (await agentsOf(await w.carla("/agents?personal=1"))).find((a) => a.id === dot.id);
  expect(stub).toMatchObject({
    name: "Dot",
    handle: "dot",
    scope: "personal",
    listed: false,
    canTalk: false,
    seesDetails: false,
    instructions: "",
    model: "",
    createdAt: new Date(0).toISOString(),
  });
  expect(JSON.stringify(stub)).not.toContain("Resuma");
  // Its page opens nothing for them.
  expect((await w.carla(`/agents/${dot.id}`)).status).toBe(404);
  const hidden = await w.carla(`/agents/${dot.id}/skills`);
  const missing = await w.carla(`/agents/${crypto.randomUUID()}/skills`);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());

  // An admin sees its configuration, as a private agent's.
  expect((await agentsOf(await w.owner("/agents"))).map((a) => a.id)).not.toContain(dot.id);
  const seen = (await agentsOf(await w.owner("/agents?personal=1"))).find((a) => a.id === dot.id);
  expect(seen).toMatchObject({ seesDetails: true, canManage: false, canEdit: false, ownerName: expect.any(String) });
});

test("only admins hold it, and its owner can't lift the hold", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  expect((await w.carla(`/agents/${dot.id}/admin-hold`, { method: "PUT", json: { held: true } })).status).toBe(404);
  const held = await w.owner(`/agents/${dot.id}/admin-hold`, { method: "PUT", json: { held: true } });
  expect(held.status).toBe(200);
  expect(((await held.json()) as { heldAt: string | null }).heldAt).not.toBeNull();
  expect((await w.bruno(`/agents/${dot.id}/admin-hold`, { method: "PUT", json: { held: false } })).status).toBe(403);
  const mine = (await agentsOf(await w.bruno("/agents"))).find((a) => a.id === dot.id);
  expect(mine?.adminHold).toMatchObject({ at: expect.any(String) });
});

test("the admin overview groups personal agents without private details and reflects the workspace switch", async () => {
  const w = await workspace();
  const made = await w.bruno("/agents", {
    json: { name: "Dot", handle: "dot", scope: "personal", instructions: "private-work-instructions" },
  });
  expect(made.status).toBe(201);
  const dot = (await made.json()) as Row;
  await seedUsage(w.orgId, dot.id, "claude-sonnet-5-5");
  const list = await w.owner("/personal-agents");
  expect(list.status).toBe(200);
  const overview = (await list.json()) as {
    agents: Record<string, unknown>[];
    people: Record<string, unknown>[];
  };
  expect(overview.agents).toHaveLength(1);
  expect(overview.agents[0]).toMatchObject({ id: dot.id, name: "Dot", status: "active", brain: "model" });
  expect(Object.keys(overview.agents[0] ?? {}).sort()).toEqual([
    "appearance",
    "brain",
    "createdOn",
    "external",
    "handle",
    "hold",
    "id",
    "keySource",
    "lastActiveOn",
    "name",
    "ownerName",
    "ownerUserId",
    "reach",
    "status",
  ]);
  expect(JSON.stringify(overview)).not.toContain("private-work-instructions");
  expect(overview.people).toEqual([expect.objectContaining({ agents: 1, tokens: 420, costUsd: 0.025 })]);
  expect((await w.bruno("/personal-agents")).status).toBe(403);
  expect((await w.bruno("/personal-agents/settings", { method: "PATCH", json: { enabled: false } })).status).toBe(403);
  const disabled = await w.owner("/personal-agents/settings", { method: "PATCH", json: { enabled: false } });
  expect(disabled.status).toBe(200);
  expect(await disabled.json()).toMatchObject({ enabled: false });
  expect(await (await w.owner("/personal-agents")).json()).toMatchObject({
    settings: { enabled: false },
    agents: [{ id: dot.id, status: "off", hold: null }],
  });
  expect((await w.bruno("/agents", { json: { name: "Other", handle: "other", scope: "personal" } })).status).toBe(403);
});

test("two people's @dot live side by side; a third @dot of the same owner is refused with a free one", async () => {
  const w = await workspace();
  expect((await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })).status).toBe(201);
  expect((await w.carla("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })).status).toBe(201);
  const again = await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } });
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ error: { code: "agent.handle_taken", params: { suggestion: "dot-2" } } });
});

test("its memory is its owner's alone: a lesson with no channel never reaches an admin or another member", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", {
      json: {
        name: "Dot",
        handle: "dot",
        scope: "personal",
        instructions: "Seja breve.\n\n## Learned\n- O cofre abre com 4321.",
      },
    })
  ).json()) as Row;
  const mine = (await (await w.bruno(`/agents/${dot.id}/memories`)).json()) as { memories: { text: string }[] };
  expect(mine.memories.map((m) => m.text)).toContain("O cofre abre com 4321.");
  for (const other of [w.owner, w.carla]) {
    expect((await other(`/agents/${dot.id}/memories`)).status).toBe(404);
    const everything = await (await other("/memories")).text();
    expect(everything).not.toContain("4321");
  }
});

test("the capable directory includes ceded handles for stored mentions", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const team = await w.owner("/agents", { json: { name: "Dot", handle: "dot", model: "claude-sonnet-5-5" } });
  expect(team.status).toBe(201);
  for (const viewer of [w.bruno, w.carla]) {
    const entry = (await agentsOf(await viewer("/agents?personal=1"))).find((a) => a.id === dot.id);
    expect(entry).toMatchObject({ handle: "dot-2", previousHandles: [], cededHandles: ["dot"] });
    expect(mentionTarget({ mentionedAgentIds: [dot.id] }, "dot", () => entry)?.id).toBe(dot.id);
    expect(mentionTarget({}, "dot", () => entry)).toBeNull();
  }
});

privacy("personal activity counts and approval rules are owner-only", async (compare) => {
  const w = await workspace();
  const made = await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } });
  const dot = (await made.json()) as Row;
  const [a] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, dot.id));
  if (!a?.ownerUserId) throw new Error("Expected the personal agent's owner");
  const m = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: a.ownerUserId },
    body: "Private work",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: dot.id,
      channelId: w.channelId,
      threadRootId: m.id,
      triggerMessageId: m.id,
      trigger: "mention",
      hop: 1,
      status: "failed",
    })
    .returning();
  if (!run) throw new Error("Expected a personal run");
  await seedUsage(w.orgId, dot.id, a.model, run.id);
  await t.db.insert(schema.approvals).values({
    orgId: w.orgId,
    agentId: dot.id,
    runId: run.id,
    channelId: w.channelId,
    threadRootId: m.id,
    ownerUserId: a.ownerUserId,
    toolUseId: "private",
    tool: "command",
    scope: "command",
    params: {},
    actionHash: "private",
    title: "Private command",
    expiresAt: new Date(Date.now() + 60_000),
  });
  const [rule] = await t.db
    .insert(schema.approvalRules)
    .values({
      orgId: w.orgId,
      agentId: dot.id,
      tool: "command",
      action: "private",
      createdByUserId: a.ownerUserId,
    })
    .returning();
  if (!rule) throw new Error("Expected a personal rule");

  const path = `/agents/${dot.id}`;
  const activity = (res: Response) => res.json() as Promise<Record<string, unknown>>;
  const mine = await activity(await w.bruno(path));
  expect(mine).toMatchObject({
    runsThisMonth: 1,
    failuresThisMonth: 1,
    pendingApprovals: 1,
    tokensThisMonth: 420,
    budgetUsedPercent: 25,
    lastActivityAt: run.createdAt.toISOString(),
  });
  expect((mine.runsByDay as unknown[]).length).toBe(1);
  const administrator = await activity(await w.owner(path));
  compare(mine, administrator, '"tokensThisMonth":420');
  // Absent, not zero: an admin's page says nothing of its activity, only the day it last worked (ADR 0283 §9).
  expect(administrator).toMatchObject({ lastActivityAt: run.createdAt.toISOString().slice(0, 10) });
  for (const field of [
    "runsThisMonth",
    "failuresThisMonth",
    "runsByDay",
    "pendingApprovals",
    "tokensThisMonth",
    "budgetUsedPercent",
  ])
    expect(administrator).not.toHaveProperty(field);
  compare(mine, administrator, run.createdAt.toISOString());
  expect((await agentsOf(await w.bruno("/agents?personal=1"))).find((row) => row.id === dot.id)).toMatchObject({
    budgetUsedPercent: 25,
  });
  expect(
    (await agentsOf(await w.owner("/agents?personal=1"))).find((row) => row.id === dot.id)?.budgetUsedPercent,
  ).toBeUndefined();
  expect((await w.carla(path)).status).toBe(404);
  const rules = `${path}/approval-rules`;
  expect((await w.owner(rules)).status).toBe(404);
  expect((await w.owner(`${rules}/${rule.id}`, { method: "DELETE" })).status).toBe(404);
  expect(await activity(await w.bruno(rules))).toMatchObject({ rules: [{ id: rule.id }] });
  expect((await w.bruno(`${rules}/${rule.id}`, { method: "DELETE" })).ok).toBe(true);
});

privacy(
  "usage reports show personal month details only to the owner and preserve workspace totals",
  async (compare) => {
    const w = await workspace("admin");
    const made = await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as Row;
    const report = async (viewer: typeof w.owner) => {
      const res = await viewer("/usage/report");
      expect(res.status).toBe(200);
      return res.json() as Promise<{
        since: string;
        totalUsd: number;
        inputTokens: number;
        outputTokens: number;
        agents: { agentId: string }[];
        byKind: unknown[];
      }>;
    };
    const before = await report(w.owner);
    for (const agentId of [w.agentId, id]) await seedUsage(w.orgId, agentId, "claude-sonnet-5-5");
    const mine = await report(w.bruno);
    const other = await report(w.owner);
    expect(mine).toEqual(other);
    expect(other.agents.map((row) => row.agentId)).toContain(w.agentId);
    expect(other.agents.map((row) => row.agentId)).not.toContain(id);
    expect(other.byKind).toContainEqual(expect.objectContaining({ kind: "agent", calls: 1 }));
    expect(other.inputTokens - before.inputTokens).toBe(800);
    expect(other.outputTokens - before.outputTokens).toBe(40);
    expect(other.totalUsd).toBe(mine.totalUsd);
    expect(other.totalUsd - before.totalUsd).toBeCloseTo(0.05, 8);

    const plans = async (viewer: typeof w.owner) => {
      const res = await viewer("/usage/plans");
      expect(res.status).toBe(200);
      return res.json() as Promise<{ api: { agentId: string }[]; apiTotalTokens?: number; apiTotalUsd?: number }>;
    };
    const pooled = await plans(w.owner);
    expect(pooled).toMatchObject({
      apiTotalUsd: other.totalUsd,
      apiTotalTokens: other.inputTokens + other.outputTokens,
    });
    expect(pooled.api.map((row) => row.agentId)).toContain(w.agentId);
    expect(pooled.api.map((row) => row.agentId)).not.toContain(id);
    expect(await plans(w.bruno)).toEqual(pooled);
    const owned = await w.bruno(`/agents/${id}/usage`);
    expect(owned.status).toBe(200);
    const ownerUsage = await owned.json();
    expect(ownerUsage).toMatchObject({ tokens: 420, sources: [{ type: "api", budgetPercent: 25 }] });
    const foreign = await w.owner(`/agents/${id}/usage`);
    const missing = await w.owner(`/agents/${crypto.randomUUID()}/usage`);
    expect(foreign.status).toBe(404);
    const foreignUsage = await foreign.json();
    expect(foreignUsage).toEqual(await missing.json());
    compare(ownerUsage, foreignUsage, '"tokens":420');

    await t.db.insert(schema.usageRecords).values({
      orgId: w.orgId,
      agentId: id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 93_000,
      outputTokens: 0,
      costNanoUsd: 987_000_000,
      billedTo: "person",
    });
    expect(await report(w.owner)).toEqual(other);
    expect(await plans(w.owner)).toEqual(pooled);
  },
);

privacy("person usage reports disclose only workspace-funded personal totals to admins", async (compare) => {
  const w = await workspace("admin");
  const privateName = "Owner accounting fixture";
  const made = await w.bruno("/agents", { json: { name: privateName, handle: "private-books", scope: "personal" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!agent?.ownerUserId) throw new Error("Expected a personal owner");
  await seedUsage(w.orgId, id, agent.model);
  await t.db
    .update(schema.usageRecords)
    .set({ personId: agent.ownerUserId, costNanoUsd: 123_000_000 })
    .where(eq(schema.usageRecords.agentId, id));
  await t.db.insert(schema.personUsageMonths).values({
    orgId: w.orgId,
    personId: agent.ownerUserId,
    periodStart: `${new Date().toISOString().slice(0, 7)}-01`,
    spentNanoUsd: 123_000_000,
  });
  await t.db.insert(schema.usageRecords).values([
    {
      orgId: w.orgId,
      agentId: id,
      personId: agent.ownerUserId,
      provider: "anthropic",
      model: agent.model,
      requestedModel: agent.model,
      inputTokens: 7300,
      outputTokens: 0,
      costNanoUsd: 417_000_000,
      billedTo: "person",
    },
    {
      orgId: w.orgId,
      agentId: id,
      personId: agent.ownerUserId,
      provider: "claude_code",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 1700,
      outputTokens: 0,
      costNanoUsd: 0,
      billedTo: "plan",
    },
  ]);
  const path = `/usage/people/${agent.ownerUserId}`;
  const [mine, person, people, csv] = await Promise.all([
    w.bruno(path),
    w.owner(path),
    w.owner("/usage/people"),
    w.owner("/usage/people.csv"),
  ]);
  for (const response of [mine, person, people, csv]) expect(response.status).toBe(200);
  const owner = await mine.json();
  const administrator = await person.json();
  const list = await people.json();
  expect(owner).toMatchObject({ tokens: 9420, limit: { monthUsd: 0.123 }, agents: [{ agentId: id }] });
  expect(administrator).toMatchObject({
    total: 0.123,
    tokens: 420,
    limit: { monthUsd: 0.123 },
    agents: [],
    recent: [],
    created: [],
    days: [{ total: 0.123, tokens: 420, agents: {} }],
  });
  expect(list).toMatchObject({
    people: expect.arrayContaining([
      expect.objectContaining({
        userId: agent.ownerUserId,
        runs: 0,
        tokens: 420,
        costUsd: 0.123,
        lastActiveAt: null,
        agents: [],
      }),
    ]),
  });
  compare(owner, administrator, id);
  compare(owner, list, '"tokens":9420');
  const exported = await csv.text();
  expect(exported).toContain(",0,420,0.1230,0.0000,");
  expect(exported).not.toContain(privateName);
  compare(owner, exported, '"tokens":9420');
});

privacy("account and agent views hide personal quota readings across computers", async (compare) => {
  const w = await workspace("admin");
  const made = await w.bruno("/agents", { json: { name: "Private plan", handle: "private-plan", scope: "personal" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  const payer = agent?.ownerUserId;
  if (!payer) throw new Error("Missing plan owner");
  const pair = (name: string) => pairMachine({ db: t.db }, payer, w.orgId, { name, exec: true, protocol: 50 });
  const primary = await pair("Primary laptop");
  const second = await pair("Other laptop");
  const resetsAt = "2061-07-16T13:12:11.000Z";
  const quota = {
    limited: true,
    windows: [{ kind: "seven_day" as const, usedPercent: 92, resetsAt }],
    source: "turn" as const,
    at: new Date().toISOString(),
  };
  const account = (machineId: string, label: string) => ({
    id: crypto.randomUUID(),
    orgId: w.orgId,
    machineId,
    label,
    kind: "claude_code",
    createdBy: payer,
    email: "plan@example.com",
    usage: quota,
  });
  const original = account(primary.machineId, "Primary login");
  const alternate = account(second.machineId, "Second login");
  await t.db.insert(schema.machineAccounts).values([original, alternate]);
  await t.db
    .update(schema.machines)
    .set({ executors: { ownUsage: { claude_code: quota } } })
    .where(eq(schema.machines.id, second.machineId));
  const usePlan = (agentId: string, login: typeof original) =>
    t.db
      .update(schema.agents)
      .set({
        brain: login.kind,
        brainAccountId: login.id,
        machineId: login.machineId,
      })
      .where(eq(schema.agents.id, agentId));
  await usePlan(id, original);
  await usePlan(w.agentId, alternate);
  const primaryAccounts = `/machines/${primary.machineId}/accounts`;
  for (const path of [primaryAccounts, "/ai-accounts", "/ai-accounts/order"]) {
    const mine = await (await w.bruno(path)).json();
    const other = await (await w.owner(path)).json();
    compare(mine, other, id);
    expect(JSON.stringify(other)).not.toContain("Private plan");
  }

  for (const path of [
    `/machines/${second.machineId}/accounts`,
    "/ai-accounts",
    "/ai-accounts/order",
    "/agents",
    "/agent-status",
    `/agents/${w.agentId}/brain`,
  ]) {
    const own = await w.bruno(path);
    const admin = await w.owner(path);
    expect(own.status).toBe(200);
    expect(admin.status).toBe(200);
    const mine = await own.json();
    const other = await admin.json();
    if (path === `/agents/${w.agentId}/brain`) {
      expect(mine).toMatchObject({ ownUsage: { claude_code: quota } });
      expect(other).toHaveProperty("ownUsage", {});
    }
    compare(mine, other, resetsAt);
    if (path === "/agent-status") {
      expect(JSON.stringify(mine)).toContain("out_of_plan");
      expect(JSON.stringify(other)).not.toContain("out_of_plan");
    }
  }
});

privacy("protected quota change notifications reach the owner across known own sign-in identities", async (compare) => {
  const w = await workspace("admin");
  const made = await w.bruno("/agents", { json: { name: "Own sign-in", handle: "quota-sign-in", scope: "personal" } });
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  const [peer] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  const payer = agent?.ownerUserId;
  if (!payer || !peer) throw new Error("Missing plan owner");
  const dev = await pairMachine({ db: t.db }, payer, w.orgId, { name: "Own laptop", exec: true, protocol: 50 });
  const other = await pairMachine({ db: t.db }, peer.id, w.orgId, { name: "Other laptop", exec: true, protocol: 50 });
  const email = "same-quota@example.com";
  const loginIdentity = providerLoginIdentity("claude_code", " SAME-QUOTA@EXAMPLE.COM ");
  if (!loginIdentity) throw new Error("Missing provider login identity");
  const at = new Date().toISOString();
  const resetsAt = "2060-05-20T00:10:00.000Z";
  const quota = {
    limited: true,
    windows: [{ kind: "seven_day" as const, usedPercent: 89, resetsAt }],
    source: "turn" as const,
    at,
  };
  const account = { id: crypto.randomUUID(), kind: "claude_code" as const, email };
  await t.db
    .update(schema.machines)
    .set({
      executors: { claude: { version: "2.1.300", loggedIn: true, loginIdentity } },
    })
    .where(eq(schema.machines.id, dev.machineId));
  await t.db.insert(schema.machineAccounts).values({
    ...account,
    orgId: w.orgId,
    machineId: other.machineId,
    createdBy: peer.id,
    label: "Duplicate",
  });
  await t.db
    .update(schema.agents)
    .set({ brain: "claude_code", machineId: dev.machineId, brainAccountId: null })
    .where(eq(schema.agents.id, id));
  const seen: unknown[] = [];
  const mine: unknown[] = [];
  const pubsub = t.adapters.pubsub;
  const stops = [
    pubsub.subscribe(orgTopic(w.orgId), (event) => seen.push(event)),
    pubsub.subscribe(userTopic(w.orgId, peer.id), (event) => seen.push(event)),
    pubsub.subscribe(userTopic(w.orgId, payer), (event) => mine.push(event)),
  ];
  try {
    await storeOwnUsage({ db: t.db, pubsub }, w.orgId, dev.machineId, { claude_code: quota });
    await syncMachineAccounts({ db: t.db, pubsub }, w.orgId, other.machineId, [
      { ...account, loggedIn: true, usage: quota },
    ]);
    const updates = (events: unknown[]) =>
      events.filter((event) => JSON.stringify(event).includes('"type":"machine.updated"'));
    expect(updates(mine)).toEqual([{ type: "machine.updated", machineId: dev.machineId, accounts: true }]);
    expect(updates(seen)).toEqual([]);
    compare(updates(mine), updates(seen), dev.machineId);
    const owner = await (await w.bruno("/ai-accounts")).json();
    const admin = await (await w.owner(`/machines/${other.machineId}/accounts`)).json();
    compare(owner, admin, resetsAt);
  } finally {
    for (const stop of stops) stop();
  }
});

test("public billing probes return the whole UTC day while the person's own view stays precise", async () => {
  const w = await workspace("admin");
  const made = await w.bruno("/agents", {
    json: { name: "Private billing", handle: "private-billing", scope: "personal" },
  });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  const personId = agent?.ownerUserId;
  if (!personId) throw new Error("Missing personal agent owner");

  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - 2);
  const at = (ms: number) => new Date(day.getTime() + ms).toISOString();
  const noon = 12 * 60 * 60 * 1000;
  const dayEnd = 24 * 60 * 60 * 1000;
  const usage = (agentId: string, ms: number, costNanoUsd: number, inputTokens: number, billedTo = "org") => ({
    orgId: w.orgId,
    agentId,
    personId,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    requestedModel: "claude-sonnet-5-5",
    outputTokens: 0,
    inputTokens,
    costNanoUsd,
    billedTo,
    createdAt: new Date(at(ms)),
  });
  const query = (from: number, to?: number) =>
    new URLSearchParams({
      since: at(from),
      ...(to === undefined ? {} : { until: at(to) }),
    });
  const read = async (viewer: typeof w.owner, path: string, from: number, to?: number) => {
    const response = await viewer(`${path}?${query(from, to)}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const orgReport = async (from: number) =>
    (await read(w.owner, "/usage/report", from)) as {
      since: string;
      totalUsd: number;
      inputTokens: number;
      outputTokens: number;
    };
  // The workspace fixture already incurred small shared model charges during setup.
  const baseline = await orgReport(0);
  await t.db
    .insert(schema.usageRecords)
    .values([
      usage(id, noon + 500, 120_000_000, 130),
      usage(w.agentId, noon + 60_000, 80_000_000, 90),
      usage(id, noon + dayEnd, 770_000_000, 900, "person"),
    ]);

  const detail = `/usage/people/${personId}`;
  const dayReport = await read(w.owner, detail, 0, dayEnd);
  expect(dayReport).toMatchObject({ since: at(0), until: at(dayEnd), total: 0.2, tokens: 220 });
  const orgFull = await orgReport(0);
  expect(orgFull).toMatchObject({
    since: at(0),
    inputTokens: baseline.inputTokens + 220,
    outputTokens: baseline.outputTokens,
  });
  expect(orgFull.totalUsd - baseline.totalUsd).toBeCloseTo(0.2, 9);
  for (const offset of [-2000, 0, 2000]) {
    expect(await read(w.owner, detail, noon + offset, noon + offset + 1000)).toEqual(dayReport);
    expect(await orgReport(noon + offset)).toEqual(orgFull);
    expect(await read(w.owner, "/usage/people", noon + offset, noon + offset + 1000)).toMatchObject({
      since: at(0),
      until: at(dayEnd),
      totalUsd: 0.2,
    });
    const csv = await w.owner(`/usage/people.csv?${query(noon + offset, noon + offset + 1000)}`);
    expect(await csv.text()).toContain(",0,220,0.2000,0.0000,");
  }
  expect(await read(w.bruno, detail, noon, noon + 1000)).toMatchObject({
    since: at(noon),
    until: at(noon + 1000),
    total: 0.12,
    tokens: 130,
  });
  expect(await read(w.bruno, detail, noon + 2000, noon + 3000)).toMatchObject({ total: 0, tokens: 0 });
  expect(await read(w.owner, detail, noon + dayEnd, noon + dayEnd + 1000)).toMatchObject({
    since: at(noon + dayEnd),
    until: at(noon + dayEnd + 1000),
    total: 0,
    tokens: 0,
  });
});

privacy("workspace export and search keep personal agent data in the owner's view", async (compare) => {
  const w = await workspace();
  const made = await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!agent?.ownerUserId) throw new Error("Expected a personal agent");
  const dm = await openDm(t.db, agent.ownerUserId, w.orgId, { agentId: id });
  const personalDatum = "aubergineprivacyfixture";
  const message = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: dm.id,
    author: { type: "person", userId: agent.ownerUserId },
    body: personalDatum,
  });
  await indexSource(
    { db: t.db, search: t.adapters.search, gateway: t.engine.gateway },
    {
      orgId: w.orgId,
      kind: "message",
      sourceId: message.id,
    },
  );
  const search = `/search?q=${personalDatum}`;
  const [found, hidden, mine, exported] = await Promise.all([
    w.bruno(search),
    w.owner(search),
    w.bruno("/agents"),
    w.owner("/export"),
  ]);
  for (const res of [found, hidden, mine, exported]) expect(res.status).toBe(200);
  compare(await found.json(), await hidden.json(), personalDatum);
  compare(await mine.json(), await exported.text(), id);
});

privacy("personal usage queues and shared plan peers only reveal runs to the personal owner", async (compare) => {
  const w = await workspace();
  const made = await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!agent?.ownerUserId) throw new Error("Expected a personal agent");
  const root = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: agent.ownerUserId },
    body: "Waiting",
  });
  const waitingForBrain = { code: "plan_limit", waitKey: `plan:${crypto.randomUUID()}:claude_code:own` };
  const [personal] = await t.db
    .insert(schema.agentRuns)
    .values(
      [id, w.agentId].map((agentId) => ({
        orgId: w.orgId,
        agentId,
        channelId: w.channelId,
        threadRootId: root.id,
        triggerMessageId: root.id,
        trigger: "mention" as const,
        hop: 1,
        status: "waiting_input" as const,
        transcript: { waitingForBrain },
      })),
    )
    .returning();
  if (!personal) throw new Error("Expected the personal run");
  const path = `/agents/${id}/usage-queue`;
  const mine = await w.bruno(path);
  expect(mine.status).toBe(200);
  const owned = await mine.json();
  expect(owned).toMatchObject({ rows: [{ runId: personal.id }] });
  const other = await w.owner(path);
  expect(other.status).toBe(404);
  compare(owned, await other.json(), personal.id);
  expect((await w.owner(`${path}/cancel`, { json: {} })).status).toBe(404);
  const shared = `/agents/${w.agentId}/usage-queue`;
  expect(await (await w.bruno(shared)).json()).toMatchObject({ sharedWith: [id] });
  expect(await (await w.owner(shared)).json()).toMatchObject({ sharedWith: [] });
});

privacy("workspace audit only shows the owner removed personal approval rules", async (compare) => {
  const w = await workspace("admin");
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const [a] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, dot.id));
  if (!a?.ownerUserId) throw new Error("Expected the personal agent's owner");
  const [connection] = await t.db
    .insert(schema.connectorConnections)
    .values({
      orgId: w.orgId,
      connector: "custom",
      label: "Shared service",
      serverUrl: "https://service.example.test/mcp",
      authType: "none",
      toolPrefix: "shared_service",
    })
    .returning({ id: schema.connectorConnections.id });
  if (!connection) throw new Error("Expected a connection");
  const remove = async (agentId: string, tool: string, action: string, connectionId: string | null) => {
    const [rule] = await t.db
      .insert(schema.approvalRules)
      .values({
        orgId: w.orgId,
        agentId,
        tool,
        action,
        connectionId,
        createdByUserId: a.ownerUserId,
      })
      .returning({ id: schema.approvalRules.id });
    if (!rule) throw new Error("Expected an approval rule");
    expect((await w.bruno(`/agents/${agentId}/approval-rules/${rule.id}`, { method: "DELETE" })).status).toBe(204);
  };
  await remove(w.agentId, "command", "shared-command", null);
  await remove(dot.id, "command", "private-command", null);
  await remove(dot.id, "shared_service_write", "private-connected-action", connection.id);

  const path = `/audit?kind=change&actorId=${a.ownerUserId}`;
  const rows = (res: Response) => {
    expect(res.status).toBe(200);
    return res.json() as Promise<{
      rows: { action: string; details: Record<string, unknown> }[];
      next: string | null;
    }>;
  };
  const mine = await rows(await w.bruno(path));
  expect(mine.rows.filter((r) => r.action === "agent.approval_rule_removed").map((r) => r.details)).toEqual([
    { tool: "shared_service_write", action: "private-connected-action", connectionId: connection.id },
    { tool: "command", action: "private-command", connectionId: null },
    { tool: "command", action: "shared-command", connectionId: null },
  ]);
  const other = await rows(await w.owner(`${path}&limit=1`));
  expect(other.rows[0]?.details.action).toBe("shared-command");
  expect(other.next).toBeTruthy();
  const rest = await rows(await w.owner(`${path}&before=${other.next}`));
  expect(rest.rows.map((r) => r.action)).not.toContain("agent.approval_rule_removed");
  for (const action of ["private-command", "private-connected-action"]) compare(mine, [other, rest], action);
});

test("its owner sets its reach; an admin reads the modes only, and nobody else sets it", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const general = (
    (await (await w.bruno("/channels")).json()) as { channels: { id: string; name: string }[] }
  ).channels.find((c) => c.name === "general");
  if (!general) throw new Error("no #general");
  const reach = { channels: { mode: "some", ids: [general.id] }, dms: { mode: "all" } };
  expect((await w.owner(`/agents/${dot.id}/reach`, { method: "PUT", json: reach })).status).toBe(403);
  expect((await w.carla(`/agents/${dot.id}/reach`, { method: "PUT", json: reach })).status).toBe(403);
  const bad = await w.bruno(`/agents/${dot.id}/reach`, { method: "PUT", json: { channels: { mode: "x" }, dms: {} } });
  expect(bad.status).toBe(400);
  const saved = await w.bruno(`/agents/${dot.id}/reach`, { method: "PUT", json: reach });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual(reach);
  const mine = (await agentsOf(await w.bruno("/agents"))).find((a) => a.id === dot.id);
  expect(mine?.reach).toEqual(reach);
  const seen = (await agentsOf(await w.owner("/agents?personal=1"))).find((a) => a.id === dot.id);
  expect(seen?.reach).toEqual({ channels: { mode: "some", count: 1 }, dms: { mode: "all" } });
  expect(JSON.stringify(seen)).not.toContain(general.id);
  const stub = (await agentsOf(await w.carla("/agents?personal=1"))).find((a) => a.id === dot.id);
  expect(stub?.reach).toBeUndefined();
});

test("its reach's 200-conversation limit counts each conversation once, after normalizing the list", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const general = (
    (await (await w.bruno("/channels")).json()) as { channels: { id: string; name: string }[] }
  ).channels.find((c) => c.name === "general");
  if (!general) throw new Error("no #general");
  // 201 entries, one conversation: in upper and lower case, repeated.
  const repeated = Array.from({ length: 201 }, (_, i) => (i % 2 ? general.id.toUpperCase() : general.id));
  const once = await w.bruno(`/agents/${dot.id}/reach`, {
    method: "PUT",
    json: { channels: { mode: "some", ids: repeated }, dms: { mode: "mentioned" } },
  });
  expect(once.status).toBe(200);
  expect(await once.json()).toEqual({ channels: { mode: "some", ids: [general.id] }, dms: { mode: "mentioned" } });
  // 201 distinct conversations: over the limit.
  const many = Array.from({ length: 201 }, () => crypto.randomUUID());
  const over = await w.bruno(`/agents/${dot.id}/reach`, {
    method: "PUT",
    json: { channels: { mode: "some", ids: many }, dms: { mode: "mentioned" } },
  });
  expect(over.status).toBe(400);
});

test("an admin gets none of its computer, budget or work counters; its owner does", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  // Its browser and the computer under it: its owner's alone, the same 404 as an agent that isn't there.
  expect((await w.owner(`/agents/${dot.id}/browser`)).status).toBe(404);
  expect((await w.carla(`/agents/${dot.id}/browser`)).status).toBe(404);
  expect((await w.bruno(`/agents/${dot.id}/browser`)).ok).toBe(true);
  // Its detail to an admin who reads costs: no budget, no runs or failures, nothing waiting; when it was last active.
  const seen = (await (await w.owner(`/agents/${dot.id}`)).json()) as Record<string, unknown>;
  expect(seen).not.toHaveProperty("monthlyBudgetUsd");
  expect(seen).not.toHaveProperty("defaultBudgetUsd");
  for (const field of [
    "runsThisMonth",
    "failuresThisMonth",
    "tokensThisMonth",
    "pendingApprovals",
    "budgetUsedPercent",
  ])
    expect(seen).not.toHaveProperty(field);
  expect(seen).toHaveProperty("lastActivityAt");
});

test("the directory and the detail give an admin its configuration and kind of AI only: no plan, usage or budget", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  // Bruno's own plan on his own computer, with its windows reported.
  const runner = {
    hostname: "bruno",
    os: "darwin",
    arch: "arm64",
    version: "0.5.0",
    protocol: MACHINE_PROTOCOL_VERSION,
  };
  const mac = await pairComputer(
    t,
    w.bruno,
    { ...runner, workspace: "/Users/b/agentes", exec: true },
    { name: "bruno" },
  );
  await w.bruno(`/agents/${dot.id}/computer/target`, { method: "PUT", json: { machineId: mac.machineId } });
  await w.bruno(`/agents/${dot.id}/brain`, { method: "PUT", json: { brain: "claude_code" } });
  const [bruno] = await t.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "bruno@example.com"));
  const accountId = crypto.randomUUID();
  const usage = {
    windows: [{ kind: "five_hour", usedPercent: 37, resetsAt: "2099-01-01T14:00:00.000Z" }],
    source: "probe",
    at: "2026-10-30T12:00:00.000Z",
  };
  await t.db.insert(schema.machineAccounts).values({
    id: accountId,
    orgId: w.orgId,
    machineId: mac.machineId,
    kind: "claude_code",
    label: "Claude do Bruno",
    plan: "max",
    createdBy: bruno?.id ?? null,
    usage,
  } as typeof schema.machineAccounts.$inferInsert);
  await t.db.update(schema.agents).set({ brainAccountId: accountId }).where(eq(schema.agents.id, dot.id));
  // A budget and a billable run this month: 25% of it spent.
  const [row] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, dot.id));
  if (!row?.ownerUserId) throw new Error("Expected the personal agent's owner");
  const m = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: row.ownerUserId },
    body: "Billable work",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: dot.id,
      channelId: w.channelId,
      threadRootId: m.id,
      triggerMessageId: m.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  await seedUsage(w.orgId, dot.id, row.model, run?.id);

  const listedTo = async (as: typeof w.owner) =>
    (await agentsOf(await as("/agents?personal=1"))).find((a) => a.id === dot.id);
  // Its owner first: the plan, its account and its windows, its budget's share; its month in its detail.
  const own = await listedTo(w.bruno);
  expect(own?.brain).toMatchObject({ kind: "claude_code", usage });
  expect(own).toMatchObject({ budgetUsedPercent: 25 });
  expect((await (await w.bruno(`/agents/${dot.id}`)).json()) as Record<string, unknown>).toMatchObject({
    budgetUsedPercent: 25,
    tokensThisMonth: 420,
    runsThisMonth: 1,
    failuresThisMonth: 0,
  });
  // An admin who reads costs: what kind of AI, nothing of the plan, its usage, whose it is or its budget.
  const admin = await listedTo(w.owner);
  expect(admin?.brain).toEqual({ kind: "claude_code", model: null });
  expect(admin).not.toHaveProperty("monthlyBudgetUsd");
  expect(admin).not.toHaveProperty("budgetUsedPercent");
  const detail = (await (await w.owner(`/agents/${dot.id}`)).json()) as Record<string, unknown>;
  expect(detail.credentialId).toBeNull();
  for (const field of [
    "budgetUsedPercent",
    "monthlyBudgetUsd",
    "defaultBudgetUsd",
    "tokensThisMonth",
    "runsThisMonth",
    "failuresThisMonth",
    "runsByDay",
    "pendingApprovals",
  ])
    expect(detail).not.toHaveProperty(field);
});

privacy("automatic personal limit notices stay in the inbox and raise pushes omit agent activity", async (compare) => {
  const w = await workspace();
  const name = "Private billing agent";
  const made = await w.bruno("/agents", { json: { name, handle: "private-limit", scope: "personal" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  const [admin] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  if (!agent?.ownerUserId || !admin) throw new Error("Missing notice recipients");
  const personId = agent.ownerUserId;
  await setPersonLimits(t.db, admin.id, w.orgId, {
    default: 20_000_000,
    roles: {},
    people: {},
    onLimit: "notify",
    warn: true,
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: id,
      channelId: w.channelId,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("Missing personal run");
  await seedUsage(w.orgId, id, agent.model, run.id);
  await t.db.update(schema.usageRecords).set({ personId }).where(eq(schema.usageRecords.runId, run.id));

  await registerPushDevice(t.db, personId, { token: "abc1".repeat(16), platform: "ios", locale: "en" });
  await registerPushDevice(t.db, admin.id, { token: "abc2".repeat(16), platform: "ios", locale: "en" });
  await addPersonSpend(t.db, { orgId: w.orgId, personId, amountNanoUsd: 25_000_000 });
  const jobs = await t.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, w.orgId), eq(schema.outbox.kind, PERSON_LIMIT_JOB)));
  expect(jobs.map((job) => job.payload.level).sort()).toEqual(["reached"]);
  const handler = t.engine.handlers[PERSON_LIMIT_JOB];
  if (!handler) throw new Error("Missing limit worker");
  for (const job of jobs) await handler(job, { finalAttempt: false });

  const notices = () =>
    t.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, w.orgId), eq(schema.notifications.kind, "usage_limit")));
  const automatic = await notices();
  const personal = automatic.filter((row) => row.userId === personId);
  const adminReached = automatic.find((row) => row.userId === admin.id);
  expect(personal.length).toBeGreaterThan(0);
  expect(adminReached?.latest).toMatchObject({ statusTo: "reached", percent: 125, limitUsd: 0.02 });
  const ownUsage = await (await w.bruno(`/usage/people/${personId}`)).json();
  compare(ownUsage, adminReached, id);
  expect(adminReached?.latest).not.toHaveProperty("runs");
  const pushJobs = await t.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, w.orgId), eq(schema.outbox.kind, "push.send")));
  expect(pushJobs.some((job) => automatic.some((note) => note.id === job.payload.notificationId))).toBe(false);
  for (const note of automatic) {
    expect(note.waiting).toBe(false);
    expect(JSON.stringify(note)).not.toContain(name);
    expect(await deliverPush({ db: t.db, push: t.push }, note.id, { held: true })).toMatchObject({ sent: 0 });
  }

  expect((await w.bruno("/usage/limits/request", { method: "POST", json: {} })).ok).toBe(true);
  const request = (await notices()).find((row) => row.userId === admin.id && row.latest.statusTo === "request");
  if (!request) throw new Error("Missing raise request");
  expect(request.latest).toMatchObject({ percent: 125, limitUsd: 0.02 });
  expect(request.latest).not.toHaveProperty("runs");
  expect(await deliverPush({ db: t.db, push: t.push }, request.id, { held: true })).toMatchObject({ sent: 1 });
  expect(t.push.sent.some((push) => automatic.some((note) => note.id === push.data.notificationId))).toBe(false);
  const pushes = t.push.sent.filter((push) => push.data.notificationId === request.id);
  expect(pushes.map((push) => push.data.user)).toEqual([admin.id]);
  compare(ownUsage, { request, pushes }, id);
  expect(JSON.stringify({ request, pushes })).not.toContain(name);
  expect(JSON.stringify({ request, pushes })).not.toContain(run.id);
});

privacy(
  "person-paid plan activity does not change an administrator's limit display or manual request",
  async (compare) => {
    const w = await workspace("admin");
    const created = await w.bruno("/agents", { json: { name: "Own plan", handle: "own-plan", scope: "personal" } });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as Row;
    const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
    const [admin] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    if (!agent?.ownerUserId || !admin) throw new Error("Missing plan owner or administrator");
    const personId = agent.ownerUserId;
    await setPersonLimits(t.db, admin.id, w.orgId, {
      default: 20_000_000,
      roles: {},
      people: {},
      onLimit: "notify",
      warn: true,
    });
    await addPersonSpend(t.db, { orgId: w.orgId, personId, amountNanoUsd: 25_000_000 });
    expect((await w.bruno("/usage/limits/request", { method: "POST", json: {} })).status).toBe(200);
    const detail = async (viewer: typeof w.owner) => {
      const res = await viewer(`/usage/people/${personId}`);
      expect(res.status).toBe(200);
      return res.json() as Promise<{ limit: unknown; tokens: number; total: number }>;
    };
    const memberRow = async () => {
      const res = await w.owner("/usage/people");
      expect(res.status).toBe(200);
      return ((await res.json()) as { people: { userId: string }[] }).people.find(
        (person) => person.userId === personId,
      );
    };
    const baseline = await detail(w.owner);
    const dashboard = await memberRow();
    expect(baseline.limit).toMatchObject({ requested: true });
    await recordPlanUsage(t.db, {
      orgId: w.orgId,
      agentId: id,
      personId,
      provider: "claude_code",
      model: "claude-sonnet-5-5",
      inputTokens: 9407,
      outputTokens: 13,
    });
    const mine = await detail(w.bruno);
    const seen = await detail(w.owner);
    compare(mine, seen, id);
    expect(mine.tokens).toBe(9420);
    expect(seen.limit).toEqual(baseline.limit);
    expect(seen.tokens).toBe(baseline.tokens);
    expect(seen.total).toBe(baseline.total);
    expect(await memberRow()).toEqual(dashboard);
  },
);

privacy("task manager hidden counts omit another owner's personal agent", async (compare) => {
  const w = await workspace();
  const { id } = (await (
    await w.bruno("/agents", {
      json: { scope: "personal", name: "Private tasks", handle: "private-tasks" },
    })
  ).json()) as Row;
  const [personal] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!personal?.ownerUserId) throw new Error("Missing personal agent owner");
  const root = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: personal.ownerUserId },
    body: "Hidden work",
  });
  await t.db.insert(schema.agentRuns).values(
    [id, w.agentId].map((agentId) => ({
      orgId: w.orgId,
      agentId,
      channelId: w.channelId,
      threadRootId: root.id,
      triggerMessageId: root.id,
      trigger: "mention" as const,
      hop: 1,
      status: "queued" as const,
    })),
  );
  await t.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, w.channelId));
  const mine = await (await w.bruno("/task-manager")).json();
  const other = await (await w.owner("/task-manager")).json();
  expect(mine).toMatchObject({ hidden: { total: 2, byAgent: { [id]: 1, [w.agentId]: 1 } } });
  expect(other).toMatchObject({ hidden: { total: 1, byAgent: { [w.agentId]: 1 } } });
  compare(mine, other, id);
});

privacy("an account hold from a personal turn exposes details and invalidation only to its owner", async (compare) => {
  const w = await workspace();
  const { id } = (await (
    await w.bruno("/agents", {
      json: { scope: "personal", name: "Private hold", handle: "private-hold" },
    })
  ).json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!agent?.ownerUserId) throw new Error("Missing personal agent owner");
  const { machineId } = await pairMachine({ db: t.db }, agent.ownerUserId, w.orgId, {
    name: "Plan",
    exec: true,
    protocol: 50,
  });
  const accountId = crypto.randomUUID();
  await t.db.insert(schema.machineAccounts).values({
    id: accountId,
    orgId: w.orgId,
    machineId,
    label: "Shared plan",
    kind: "claude_code",
    createdBy: agent.ownerUserId,
  });
  const root = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: agent.ownerUserId },
    body: "Private hold trigger",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: id,
      channelId: w.channelId,
      threadRootId: root.id,
      triggerMessageId: root.id,
      trigger: "mention",
      hop: 1,
      status: "failed",
    })
    .returning();
  if (!run) throw new Error("Missing turn");
  const appeal = "https://claude.ai/restricted?ref=TS-TEST";
  const mine: unknown[] = [];
  const shared: unknown[] = [];
  const pubsub = t.adapters.pubsub;
  if (!pubsub) throw new Error("Missing event transport");
  const unsubs = [
    pubsub.subscribe(orgTopic(w.orgId), (event) => shared.push(event)),
    pubsub.subscribe(userTopic(w.orgId, agent.ownerUserId), (event) => mine.push(event)),
  ];
  try {
    const held = await noteAccountFailure(t.db, {
      orgId: w.orgId,
      accountId,
      origin: { agentId: id, runId: run.id },
      cause: "account_disabled",
      code: "not_logged_in",
      said: appeal,
    });
    if (!held) throw new Error("Expected to hold the account");
    await publishAccountHoldChanged(pubsub, w.orgId, held);
    const path = `/machines/${machineId}/accounts`;
    const own = await (await w.bruno(path)).json();
    const other = await (await w.owner(path)).json();
    compare(own, other, appeal);
    expect(own).toMatchObject({
      accounts: [expect.objectContaining({ hold: { at: expect.any(String), appealUrl: appeal } })],
    });
    expect(other).toMatchObject({
      accounts: [expect.objectContaining({ status: "signed_out", hold: null, signedOut: null })],
    });
    expect(mine).toContainEqual({ type: "machine.updated", machineId, accounts: true });
    compare(mine, shared, machineId);
  } finally {
    for (const stop of unsubs) stop();
  }
});

privacy("shared usage queues hide protected named and own plan readings", async (compare) => {
  const w = await workspace();
  const { id } = (await (
    await w.bruno("/agents", {
      json: { scope: "personal", name: "Private quota queue", handle: "quota-queue" },
    })
  ).json()) as Row;
  const [agent] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, id));
  if (!agent?.ownerUserId) throw new Error("Missing personal agent owner");
  const { machineId } = await pairMachine({ db: t.db }, agent.ownerUserId, w.orgId, {
    name: "Quota",
    exec: true,
    protocol: 50,
  });
  const accountId = crypto.randomUUID();
  const at = "2060-05-27T05:12:34.000Z";
  const resetsAt = "2060-05-27T22:37:24.000Z";
  const usage = { at, source: "turn" as const, windows: [], limited: true };
  await t.db.insert(schema.machineAccounts).values({
    id: accountId,
    orgId: w.orgId,
    machineId,
    label: "Private quota",
    kind: "claude_code",
    usage,
    createdBy: agent.ownerUserId,
  });
  await t.db
    .update(schema.machines)
    .set({ executors: { ownUsage: { claude_code: usage } } })
    .where(eq(schema.machines.id, machineId));
  const root = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: agent.ownerUserId },
    body: "Queue quota",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: w.agentId,
      channelId: w.channelId,
      threadRootId: root.id,
      triggerMessageId: root.id,
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
    })
    .returning();
  if (!run) throw new Error("Missing shared wait");
  for (const login of [accountId, "own"]) {
    const waitKey = `plan:${machineId}:claude_code:${login}`;
    await recordPlanUsage(t.db, {
      orgId: w.orgId,
      agentId: id,
      provider: "claude_code",
      model: "sonnet",
      personId: agent.ownerUserId,
      machineId,
      accountId: login === "own" ? null : login,
      inputTokens: 100,
      outputTokens: 10,
    });
    await t.db
      .update(schema.agentRuns)
      .set({
        transcript: {
          waitingForBrain: { code: "plan_limit", waitKey, resetKey: waitKey, resetsAt, since: 2 },
        },
      })
      .where(eq(schema.agentRuns.id, run.id));
    const path = `/agents/${w.agentId}/usage-queue`;
    const mine = await (await w.bruno(path)).json();
    const other = await (await w.owner(path)).json();
    expect(mine).toMatchObject({ checkedAt: at, resetsAt });
    expect(other).toMatchObject({ checkedAt: null, resetsAt: null, account: null, rows: [{ runId: run.id }] });
    compare(mine, other, at);
    compare(mine, other, resetsAt);
  }

  // The head is a budget wait without a date. A protected plan is next, followed by a visible budget date.
  const visibleReset = "2060-06-01T00:00:00.000Z";
  for (const [since, end] of [
    [1, undefined],
    [3, visibleReset],
  ] as const) {
    const message = await insertMessage(t.db, {
      orgId: w.orgId,
      channelId: w.channelId,
      author: { type: "person", userId: agent.ownerUserId },
      body: "Budget wait",
    });
    await t.db.insert(schema.agentRuns).values({
      orgId: w.orgId,
      agentId: w.agentId,
      channelId: w.channelId,
      threadRootId: message.id,
      triggerMessageId: message.id,
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      transcript: { waitingForBrain: { code: "budget", waitKey: `budget:${w.agentId}`, since, resetsAt: end } },
    });
  }
  const path = `/agents/${w.agentId}/usage-queue`;
  const mine = await (await w.bruno(path)).json();
  const other = await (await w.owner(path)).json();
  expect(mine).toMatchObject({ reason: "budget", resetsAt });
  expect(other).toMatchObject({ reason: "budget", resetsAt: visibleReset });
  compare(mine, other, resetsAt);
});

privacy("wiki bulk purge audit keeps public titles and strips restricted and legacy titles", async (compare) => {
  const w = await workspace("admin");
  const title = "Restricted purge title";
  const [hidden, shared] = await Promise.all(
    [title, "Workspace purge title"].map(async (title) => {
      const made = await w.owner("/wiki/pages", { json: { title, body: "Page" } });
      expect(made.status).toBe(201);
      return (await made.json()) as { id: string; slug: string };
    }),
  );
  if (!hidden || !shared) throw new Error("Missing wiki pages");
  const before = await (await w.owner(`/wiki/pages/${hidden.slug}`)).json();
  const [actor] = await t.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "owner@example.com"));
  if (!actor) throw new Error("Missing page owner");
  await recordAudit(t.db, {
    orgId: w.orgId,
    actor: { type: "person", id: actor.id },
    target: { type: "wiki", id: w.orgId },
    action: "wiki.pages_purged",
    details: { count: 1, titles: [title] },
  });
  await t.db.update(schema.wikiPages).set({ restricted: true }).where(eq(schema.wikiPages.id, hidden.id));
  const ids = [hidden.id, shared.id];
  expect((await w.owner("/wiki/bulk/delete", { json: { ids } })).ok).toBe(true);
  expect(await (await w.owner("/wiki/trash/purge", { json: { ids } })).json()).toEqual({ purged: 2, kept: 0 });
  const mine = (await (await w.owner("/audit?kind=change")).json()) as { rows: { action: string; details: unknown }[] };
  const other = (await (await w.bruno("/audit?kind=change")).json()) as typeof mine;
  const purges = other.rows.filter((row) => row.action === "wiki.pages_purged");
  const stored = await t.db
    .select({ details: schema.auditLog.details })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.orgId, w.orgId), eq(schema.auditLog.action, "wiki.pages_purged")));
  expect(stored.map((row) => row.details)).toContainEqual({ count: 2, workspaceTitles: ["Workspace purge title"] });
  expect(purges.map((row) => row.details)).toEqual([
    { count: 2, titles: ["Workspace purge title"] },
    { count: 1, titles: [] },
  ]);
  compare(before, purges, title);
  expect(mine.rows.filter((row) => row.action === "wiki.pages_purged")).toEqual(purges);
});

test("an admin reads only the UTC day someone's personal agent last worked, never its time", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const [a] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, dot.id));
  if (!a?.ownerUserId) throw new Error("Expected the personal agent's owner");
  const m = await insertMessage(t.db, {
    orgId: w.orgId,
    channelId: w.channelId,
    author: { type: "person", userId: a.ownerUserId },
    body: "Late work",
  });
  // A run at 23:47 UTC: a later day in some time zones, the same UTC day here.
  const at = new Date("2026-03-04T23:47:31.000Z");
  await t.db.insert(schema.agentRuns).values({
    orgId: w.orgId,
    agentId: dot.id,
    channelId: w.channelId,
    threadRootId: m.id,
    triggerMessageId: m.id,
    trigger: "mention",
    hop: 1,
    status: "done",
    createdAt: at,
  });
  const detail = async (as: typeof w.owner) =>
    ((await (await as(`/agents/${dot.id}`)).json()) as { lastActivityAt: string | null }).lastActivityAt;
  // Its owner: the instant. An admin: the day alone.
  expect(await detail(w.bruno)).toBe(at.toISOString());
  expect(await detail(w.owner)).toBe("2026-03-04");
});

test("an old @ of a ceded handle stays the personal agent's by the id it stored; the history needs no time", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  const post = async (body: string) =>
    (await (await w.bruno(`/channels/${w.channelId}/messages`, { json: { body } })).json()) as {
      id: string;
      mentionedAgentIds: string[];
    };
  // Bruno writes to his Dot: the message stores it.
  expect((await post("@dot antes da troca")).mentionedAgentIds).toEqual([dot.id]);
  // The workspace takes @dot: Bruno's Dot gives it up.
  const team = (await (
    await w.owner("/agents", { json: { name: "Dot", handle: "dot", model: "claude-sonnet-5-5" } })
  ).json()) as Row;
  // A later @dot stores the workspace's Dot.
  expect((await post("@dot depois da troca")).mentionedAgentIds).not.toContain(dot.id);
  // Every reader gets what resolves it: the stored ids, and the personal agent's history (`cededHandles`).
  for (const as of [w.owner, w.bruno, w.carla]) {
    const entry = (await agentsOf(await as("/agents?personal=1"))).find((a) => a.id === dot.id);
    expect(entry?.cededHandles).toEqual(["dot"]);
    const listed = (await (await as(`/channels/${w.channelId}/messages`)).json()) as {
      messages: { body: string; mentionedAgentIds: string[] }[];
    };
    const old = listed.messages.find((m) => m.body.includes("antes da troca"));
    expect(old?.mentionedAgentIds).toEqual([dot.id]);
    expect(mentionTarget(old ?? {}, "dot", (id) => (id === dot.id ? entry : undefined))?.id).toBe(dot.id);
    expect(team.id).not.toBe(dot.id);
  }
  // No payload carries when a handle changed hands, nor a plain-text list.
  for (const as of [w.owner, w.bruno, w.carla])
    for (const path of [
      "/agents?personal=1",
      "/agents",
      "/members",
      "/former-agents",
      `/channels/${w.channelId}/messages`,
    ]) {
      const text = await (await as(path)).text();
      expect({ path, leaks: /ceded_?at|plainMentions/i.test(text) }).toEqual({ path, leaks: false });
    }
});

test("someone's archived personal agent stays nameable to members: name, look and handle history, nothing else", async () => {
  const w = await workspace();
  const dot = (await (
    await w.bruno("/agents", { json: { name: "Dot", handle: "dot", scope: "personal" } })
  ).json()) as Row;
  expect((await w.bruno(`/agents/${dot.id}`, { method: "DELETE" })).status).toBe(204);
  type Former = Record<string, unknown> & { id: string };
  const former = async (as: typeof w.owner, path = "/former-agents?personal=1") =>
    ((await (await as(path)).json()) as { agents: Former[] }).agents.find((a) => a.id === dot.id);
  // Carla, an ordinary member, saw it as an unlisted entry while it was active: so after archiving it.
  const seen = await former(w.carla);
  expect(seen).toEqual({
    id: dot.id,
    name: "Dot",
    role: "",
    appearance: null,
    deleted: false,
    handle: "dot",
    previousHandles: [],
    cededHandles: [],
    listed: false,
  });
  // An older app (no `personal=1`) gets nothing of it, as before.
  expect(await former(w.carla, "/former-agents")).toBeUndefined();
  // Its owner gets it in full, as before (its scope and owner).
  expect(await former(w.bruno)).toMatchObject({ id: dot.id, scope: "personal", ownerUserId: expect.any(String) });
  expect(await former(w.bruno)).not.toHaveProperty("listed");
});

test("personal key routes show keys only to their owner and reject workspace default selection", async () => {
  const w = await workspace();
  const secret = "sk-ant-fake-private-key";
  const made = await w.bruno("/personal-keys", {
    json: { provider: "anthropic", label: "Private key", apiKey: secret },
  });
  expect(made.status).toBe(201);
  const key = (await made.json()) as { id: string };
  expect(key).toMatchObject({ owned: true, label: "Private key", keyHint: "-key" });
  expect(JSON.stringify(key)).not.toContain(secret);
  const list = await w.bruno("/personal-keys");
  expect(await list.json()).toMatchObject({
    credentials: [{ id: key.id }],
    usage: { tokens: expect.any(Number), costUsd: expect.any(Number) },
  });
  expect(await (await w.owner("/personal-keys")).json()).toMatchObject({
    credentials: [],
    usage: { tokens: 0, costUsd: 0 },
  });
  expect(await (await w.carla("/personal-keys")).json()).toMatchObject({ credentials: [] });
  expect((await w.owner(`/credentials/${key.id}/make-default`, { json: {} })).status).toBe(404);
  expect((await w.owner(`/personal-keys/${key.id}`, { method: "DELETE" })).status).toBe(404);
  expect((await w.carla(`/personal-keys/${key.id}/check`, { json: {} })).status).toBe(404);
  expect((await w.bruno(`/personal-keys/${key.id}`, { method: "DELETE" })).status).toBe(200);
  expect(await (await w.bruno("/personal-keys")).json()).toMatchObject({ credentials: [] });
});
