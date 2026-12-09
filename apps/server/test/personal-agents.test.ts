import { afterEach, beforeEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { mentionTarget } from "@agenteschat/client/lib/directory";
import { eq, schema } from "@agenteschat/db";
import { indexSource, insertMessage, openDm } from "@agenteschat/engine";
import { provePrivacy } from "../../../packages/engine/test/personal-privacy";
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
  });
  expect((mine.runsByDay as unknown[]).length).toBe(1);
  const administrator = await activity(await w.owner(path));
  compare(mine, administrator, '"tokensThisMonth":420');
  // Absent, not zero: an admin's page says nothing of its activity, only when it last worked (ADR 0283 §9).
  expect(administrator).toMatchObject({ lastActivityAt: run.createdAt.toISOString() });
  for (const field of [
    "runsThisMonth",
    "failuresThisMonth",
    "runsByDay",
    "pendingApprovals",
    "tokensThisMonth",
    "budgetUsedPercent",
  ])
    expect(administrator).not.toHaveProperty(field);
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
        personalCostUsd?: number;
        agents: { agentId: string }[];
        byKind: unknown[];
      }>;
    };
    const before = await report(w.owner);
    for (const agentId of [w.agentId, id]) await seedUsage(w.orgId, agentId, "claude-sonnet-5-5");
    const mine = await report(w.bruno);
    const other = await report(w.owner);
    expect(mine).toEqual(other);
    expect(other).toMatchObject({ agents: [], byKind: [] });
    expect(other.personalCostUsd).toBeUndefined();
    expect(other.totalUsd).toBe(mine.totalUsd);
    expect(other.totalUsd - before.totalUsd).toBeCloseTo(0.05, 8);

    const plans = async (viewer: typeof w.owner) => {
      const res = await viewer("/usage/plans");
      expect(res.status).toBe(200);
      return res.json() as Promise<{ api: { agentId: string }[]; personalCostUsd?: number; apiTotalUsd?: number }>;
    };
    const pooled = await plans(w.owner);
    expect(pooled).toMatchObject({ api: [], apiTotalUsd: other.totalUsd });
    expect(pooled.personalCostUsd).toBeUndefined();
    expect(await plans(w.bruno)).toEqual(pooled);
    const narrowed = await w.owner(`/usage/report?since=${encodeURIComponent(new Date().toISOString())}`);
    expect(await narrowed.json()).toEqual(other);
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

    const next = await w.bruno("/agents", { json: { name: "Two", handle: "two", scope: "personal" } });
    const { id: secondId } = (await next.json()) as Row;
    await seedUsage(w.orgId, secondId, "claude-sonnet-5-5");
    const breakdown = await report(w.owner);
    expect(breakdown.personalCostUsd).toBe(0.05);
    expect(breakdown.byKind.length).toBeGreaterThan(0);
    expect(breakdown.agents.map((row) => row.agentId)).toContain(w.agentId);
    for (const personalId of [id, secondId])
      expect(breakdown.agents.map((row) => row.agentId)).not.toContain(personalId);
    expect(await plans(w.owner)).toMatchObject({ personalCostUsd: 0.05 });
  },
);

privacy("person usage dashboards and CSV omit personal work for admins", async (compare) => {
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
  expect(owner).toMatchObject({ limit: { monthUsd: 0.123 }, agents: [{ agentId: id, amount: 0.123 }] });
  expect(administrator).toMatchObject({ limit: { monthUsd: 0 }, agents: [], created: [] });
  compare(owner, administrator, id);
  compare(owner, list, "0.123");
  const exported = await csv.text();
  expect(exported).not.toContain(privateName);
  compare(owner, exported, "0.123");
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

  const listedTo = async (as: typeof w.owner) =>
    (await agentsOf(await as("/agents?personal=1"))).find((a) => a.id === dot.id);
  // Its owner: the plan, its account and its windows.
  expect((await listedTo(w.bruno))?.brain).toMatchObject({ kind: "claude_code", usage });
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
