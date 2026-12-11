import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, type Database, eq, inArray, rowsOf, schema, sql } from "@agenteschat/db";
import {
  addPersonSpend,
  addRunStep,
  deliverPush,
  enableOperatorEvents,
  enqueue,
  forgetAgents,
  getAgentCached,
  indexSource,
  insertMessage,
  machineActivity,
  markThreadConfidential,
  noteAccountFailure,
  noteWakeIntent,
  openDm,
  recordAudit,
  recordRunFinished,
  registerPushDevice,
  setPersonLimits,
  setWakeAtRunStart,
  standingRefusal,
  touchMachineAccount,
  wakeForRuns,
  wantMachine,
} from "@agenteschat/engine";
import { analyticsRange, productDaysQuery } from "../../../packages/engine/src/connector-usage";
import { provePrivacy } from "../../../packages/engine/test/personal-privacy";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

const privacy = provePrivacy(import.meta.path);

/**
 * The reveal door's investigation reads: a conversation's messages, a run's transcript, an agent's settings. Only
 * the reveal token opens them, each is on record (feed and workspace audit log) before any text, and the door's
 * bounds hold: credentials masked, confidential threads and what two people said to each other kept out.
 */

const TOKEN = "operator-test-token-".padEnd(48, "x");
const READ = "operator-read-token-".padEnd(48, "x");
const REVEAL = "operator-reveal-token-".padEnd(48, "x");
const UNKNOWN = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
const FAKE_KEY = "sk-ant-FAKEFAKEFAKEFAKE0000";
const WHY = { reason: "Find why the agent answered the wrong channel", caseRef: "case-42", operator: "ops:ana" };
const HOUR = 3600_000;

let t: TestServer;
let db: Database;
let app: ReturnType<typeof createOperatorApp>;
let owner: ReturnType<typeof browser>;
const w = {} as Record<
  "orgId" | "generalId" | "agentId" | "dmId" | "runId" | "dmRunId" | "sealedRunId" | "otherOrgId" | "ownerId",
  string
>;

const post = (path: string, json: unknown, token = REVEAL) =>
  app.request(`/api/operator/v1/reveal/orgs/${w.orgId}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...WHY, assistedByAi: true, ...(json as object) }),
  });
const window = () => ({
  from: new Date(Date.now() - HOUR).toISOString(),
  to: new Date(Date.now() + HOUR).toISOString(),
});
const events = () => db.select().from(schema.operatorEvents).where(eq(schema.operatorEvents.type, "content.viewed"));
const entries = () =>
  db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.action, "operator.content_read"))
    .then((rows) => rows.filter((r) => r.orgId === w.orgId));

beforeAll(async () => {
  t = await createTestServer({
    env: {
      OPERATOR_API_TOKEN: TOKEN,
      OPERATOR_API_READ_TOKEN: READ,
      OPERATOR_API_REVEAL_TOKEN: REVEAL,
      ALLOW_SIGNUP: "true",
    },
  });
  db = t.db;
  const unlimited = {
    consume: async () => ({ allowed: true, remaining: 1, resetAt: new Date(0) }),
    release: async () => {},
  };
  app = createOperatorApp(
    { db, config: t.config, version: "test", log: createLogger("error"), rateLimiter: unlimited },
    TOKEN,
    READ,
    REVEAL,
  );
  owner = browser(t);
  await signUp(owner, "owner@example.com");
  const org = await seedOrg(owner);
  const other = browser(t);
  await signUp(other, "other@example.com");
  Object.assign(w, {
    orgId: org.orgId,
    generalId: org.channelId,
    agentId: org.agentId,
    otherOrgId: (await seedOrg(other)).orgId,
  });
  const [ownerUser] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "owner@example.com"));
  const ownerId = ownerUser?.id ?? "";
  w.ownerId = ownerId;
  await db
    .update(schema.agents)
    .set({ instructions: `Answer in rhyme. Deploy key ${FAKE_KEY}`, role: "Support" })
    .where(eq(schema.agents.id, w.agentId));

  const [dm] = await db
    .insert(schema.channels)
    .values({ orgId: w.orgId, name: "dm-two-people", kind: "dm", visibility: "private", dmKey: "dm-two-people" })
    .returning({ id: schema.channels.id });
  w.dmId = dm?.id ?? "";

  const say = async (channelId: string, body: string, over: Partial<typeof schema.messages.$inferInsert> = {}) => {
    const [m] = await db
      .insert(schema.messages)
      .values({ orgId: w.orgId, channelId, authorType: "person", authorUserId: ownerId, body, ...over })
      .returning({ id: schema.messages.id });
    return m?.id ?? "";
  };
  const asked = await say(w.generalId, `@dev deploy with ${FAKE_KEY}`);
  await say(w.generalId, "a second message");
  await say(w.generalId, "deleted words", { deletedAt: new Date() });
  const sealed = await say(w.generalId, "sealed words");
  await markThreadConfidential(db, { orgId: w.orgId, channelId: w.generalId, rootId: sealed });
  await say(w.dmId, "what two people said");
  const dmAsk = await say(w.dmId, "@dev what did we agree on?");

  const run = async (trigger: string, channelId = w.generalId) => {
    const [r] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: w.orgId,
        agentId: w.agentId,
        channelId,
        threadRootId: trigger,
        triggerMessageId: trigger,
        trigger: "mention",
        hop: 1,
        status: "done",
        brain: "model",
      })
      .returning({ id: schema.agentRuns.id });
    return r?.id ?? "";
  };
  w.runId = await run(asked);
  w.sealedRunId = await run(sealed);
  const reply = await say(w.generalId, "Deployed.", {
    authorType: "agent",
    authorUserId: null,
    authorAgentId: w.agentId,
    agentRunId: w.runId,
  });
  const step = (kind: Parameters<typeof addRunStep>[2], data: Record<string, unknown>) =>
    addRunStep(db, { id: w.runId, orgId: w.orgId }, kind, data);
  await step("model_call", { model: "fake-model", narration: "Looking it up." });
  await step("tool_call", { toolUseId: "u1", name: "deploy", input: { target: "prod", password: "hunter2-fake" } });
  await step("tool_result", { toolUseId: "u1", name: "deploy", content: "x".repeat(5000), isError: true });
  await step("message", { messageId: reply });

  w.dmRunId = await run(dmAsk, w.dmId);
  const dmStep = (kind: Parameters<typeof addRunStep>[2], data: Record<string, unknown>) =>
    addRunStep(db, { id: w.dmRunId, orgId: w.orgId }, kind, data);
  await dmStep("tool_call", { toolUseId: "d1", name: "read_conversation", input: { channel_id: w.dmId } });
  await dmStep("tool_result", { toolUseId: "d1", name: "read_conversation", content: "Ana: what two people said" });
  await dmStep("tool_result", { toolUseId: "d2", name: "search_context", content: "what two people said" });
  await dmStep("tool_result", { toolUseId: "d3", name: "web_search", content: "a page of the web" });
});

privacy("operator lists, review and reveal keep personal run details and DMs private", async (compare) => {
  const [agent] = await db
    .insert(schema.agents)
    .values({
      orgId: w.orgId,
      name: "Personal",
      handle: "personal-private",
      model: "claude-sonnet-5-5",
      scope: "personal",
      ownerUserId: w.ownerId,
      audienceMode: "owner",
      consultable: false,
      planForOthers: false,
    })
    .returning();
  if (!agent) throw new Error("Expected a personal agent");
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId: agent.id });
  const m = await insertMessage(db, {
    orgId: w.orgId,
    channelId: dm.id,
    author: { type: "person", userId: w.ownerId },
    body: "Private request",
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId: agent.id,
      channelId: dm.id,
      threadRootId: m.id,
      triggerMessageId: m.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("Expected a personal run");
  await addRunStep(db, run, "tool_call", { toolUseId: "private", name: "command", input: { target: "private" } });
  await db.insert(schema.approvalRules).values({ orgId: w.orgId, agentId: agent.id, tool: "command" });
  const get = (path: string) =>
    app.request(`/api/operator/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const ownRun = await ownerGet(`/runs/${run.id}`);
  const opRun = await get(`/runs/${run.id}/trace`);
  expect(ownRun.status).toBe(200);
  expect(opRun.status).toBe(404);
  compare(await ownRun.json(), await opRun.json(), run.id);
  expect((await get(`/review/run/${run.id}?reason=privacy&operator=ops`)).status).toBe(404);
  expect((await get(`/messages/${m.id}/explain`)).status).toBe(404);
  expect(await (await get(`/orgs/${w.orgId}/runs`)).text()).not.toContain(run.id);
  expect((await post(`/runs/${run.id}/transcript`, {})).status).toBe(404);
  expect((await post(`/conversations/${dm.id}/messages`, window())).status).toBe(404);
  expect((await post(`/agents/${agent.id}/settings`, {})).status).toBe(404);
  expect((await post(`/agents/${agent.id}/approval-rules`, {})).status).toBe(404);
  expect(
    (
      await post("", {
        kind: "run_step",
        id: run.id,
        seq: 1,
        field: "input",
        purpose: "trust_safety",
        caseRef: undefined,
      })
    ).status,
  ).toBe(404);
  const [mine, theirs, channels] = await Promise.all([
    ownerGet("/agents"),
    get(`/orgs/${w.orgId}/agents`),
    get(`/orgs/${w.orgId}/channels`),
  ]);
  for (const response of [mine, theirs, channels]) expect(response.status).toBe(200);
  compare(await mine.json(), await theirs.json(), agent.id);
  const ownerChannels = await ownerGet("/dms");
  expect(ownerChannels.status).toBe(200);
  compare(await ownerChannels.json(), await channels.json(), dm.id);
  expect((await get(`/agents/${agent.id}`)).status).toBe(404);
  for (const [targetKind, targetId] of [
    ["agent", agent.id],
    ["channel", dm.id],
  ]) {
    const access = await get(
      `/orgs/${w.orgId}/access?userId=${w.ownerId}&targetKind=${targetKind}&targetId=${targetId}`,
    );
    expect(access.status).toBe(404);
  }
  const resolved = await get(`/resolve?orgId=${w.orgId}&ref=${agent.id}`);
  expect(resolved.status).toBe(200);
  expect(await resolved.json()).toMatchObject({ matches: [] });
  expect((await get(`/runs/${w.runId}/trace`)).status).toBe(200);
  expect((await post(`/runs/${w.runId}/transcript`, {})).status).toBe(200);
});

privacy("operator audit omits personal targets, actors and conversations without a run", async (compare) => {
  const make = await owner(`/api/app/organizations/${w.orgId}/agents`, {
    json: { name: "Ceded", handle: "ceded", scope: "personal" },
  });
  expect(make.status).toBe(201);
  const { id } = (await make.json()) as { id: string };
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId: id });
  await recordAudit(db, {
    orgId: w.orgId,
    actor: { type: "person", id: w.ownerId },
    action: "agent.audit_shared_test",
    target: { type: "agent", id: w.agentId },
  });
  const team = await owner(`/api/app/organizations/${w.orgId}/agents`, {
    json: { name: "Ceded", handle: "ceded", model: "claude-sonnet-5-5" },
  });
  expect(team.status).toBe(201);
  await recordAudit(db, {
    orgId: w.orgId,
    actor: { type: "agent", id },
    action: "agent.audit_actor_test",
    target: { type: "tool", id: "non-uuid" },
  });
  await recordAudit(db, {
    orgId: w.orgId,
    actor: { type: "person", id: w.ownerId },
    action: "agent.audit_conversation_test",
    target: { type: "conversation", id: dm.id },
  });
  await recordAudit(db, {
    orgId: w.orgId,
    actor: { type: "person", id: w.ownerId },
    action: "agent.audit_channel_test",
    target: { type: "setting", id: "non-uuid" },
    channelId: dm.id,
  });

  const path = `/api/app/organizations/${w.orgId}/audit`;
  const visible = await owner(path);
  expect(visible.status).toBe(200);
  const { rows } = (await visible.json()) as { rows: { action: string; id: string }[] };
  const privateActions = [
    "agent.handle_ceded",
    "agent.audit_actor_test",
    "agent.audit_conversation_test",
    "agent.audit_channel_test",
  ];
  const privateIds = rows.filter((r) => privateActions.includes(r.action)).map((r) => r.id);
  expect(privateIds).toHaveLength(privateActions.length);

  const read = async (limit: number) => {
    const query = new URLSearchParams({ action: "agent.", limit: String(limit), ...window() });
    const res = await app.request(`/api/operator/v1/orgs/${w.orgId}/audit?${query}`, {
      headers: { authorization: `Bearer ${READ}` },
    });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ events: { action: string; id: string }[]; next: string | null }>;
  };
  const full = await read(100);
  expect(full.events.map((r) => r.action)).toContain("agent.audit_shared_test");
  for (const privateId of privateIds) compare(rows, full.events, privateId);
  expect((await read(1)).events).toEqual(full.events.slice(0, 1));
});

const operatorGet = (path: string) =>
  app.request(`/api/operator/v1${path}`, { headers: { authorization: `Bearer ${READ}` } });
const ownerGet = (path: string, init?: Parameters<typeof owner>[1]) =>
  owner(`/api/app/organizations/${w.orgId}${path}`, init);

privacy("personal agent events stay out of the operator feed and work counts", async (compare) => {
  enableOperatorEvents();
  const feed = async (suffix = "") => {
    const res = await operatorGet(`/events?limit=1000${suffix}`);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ events: { data: Record<string, unknown> }[]; next: string | null }>;
  };
  try {
    const made = await owner(`/api/app/organizations/${w.orgId}/agents`, {
      json: { scope: "personal", name: "Feed personal", handle: "feed-personal" },
    });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const dm = await openDm(db, w.ownerId, w.orgId, { agentId: id });
    const root = await insertMessage(db, {
      orgId: w.orgId,
      channelId: dm.id,
      author: { type: "person", userId: w.ownerId },
      body: "Personal run",
    });
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: w.orgId,
        agentId: id,
        channelId: dm.id,
        triggerMessageId: root.id,
        threadRootId: root.id,
        status: "done",
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!run) throw new Error("Expected a personal run");
    const [shared] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, w.runId));
    if (!shared) throw new Error("Expected a workspace run");
    const today = new Date().toISOString().slice(0, 10);
    const nextDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const query = `from=${today}&to=${nextDay}`;
    const ownRuns = await ownerGet("/runs");
    const operatorWork = await operatorGet(`/analytics/work/orgs/${w.orgId}?${query}`);
    expect(ownRuns.status).toBe(200);
    expect(operatorWork.status).toBe(200);
    const work = await operatorWork.json();
    compare(await ownRuns.json(), work, id);
    expect(work).toMatchObject({
      agents: expect.arrayContaining([expect.objectContaining({ agentId: shared.agentId })]),
    });
    await db.insert(schema.usageRecords).values({
      orgId: w.orgId,
      agentId: id,
      runId: run.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 2345,
      outputTokens: 0,
      costNanoUsd: 123_000_000,
    });
    const ownUsage = await ownerGet(`/agents/${id}/usage`);
    const operatorUsage = await operatorGet(`/usage?orgId=${w.orgId}&groupBy=agent`);
    expect(ownUsage.status).toBe(200);
    expect(operatorUsage.status).toBe(200);
    compare(await ownUsage.json(), await operatorUsage.json(), "2345");
    expect((await operatorGet(`/usage?agentId=${id}`)).status).toBe(404);
    expect((await operatorGet(`/usage?runId=${run.id}`)).status).toBe(404);
    await recordRunFinished(db, run);
    expect((await ownerGet(`/agents/${id}?purge=true`, { method: "DELETE" })).status).toBe(204);
    const written = await db.select().from(schema.operatorEvents);
    expect(JSON.stringify(written)).not.toContain(id);

    const start = (await feed()).next;
    const privateDay = new Date(Date.now() - 86_400_000);
    await db.insert(schema.operatorEvents).values([
      { type: "agent.created", orgId: w.orgId, userId: w.ownerId, data: { agentId: id } },
      { type: "run.finished", orgId: w.orgId, data: { agentId: id, runId: run.id, toolCalls: 8 } },
      { type: "task.finished", orgId: w.orgId, data: { agentId: id, taskId: crypto.randomUUID() } },
      { type: "run.finished", orgId: w.orgId, data: { runId: run.id }, createdAt: privateDay },
    ]);
    await recordRunFinished(db, shared);
    const page = await feed(start ? `&after=${encodeURIComponent(start)}` : "");
    const ownerAudit = await (await ownerGet("/audit")).json();
    compare(ownerAudit, page.events, id);
    expect(page.events.some((event) => event.data.runId === shared.id)).toBe(true);
    const previousDay = privateDay.toISOString().slice(0, 10);
    const monthly = rowsOf<{ day: string | null; runs: number; tasks: number }>(
      await db.execute(productDaysQuery(db, analyticsRange(previousDay, nextDay))),
    );
    expect(monthly.map((row) => row.day)).not.toContain(previousDay);
    expect(monthly.find((row) => row.day === today)).toMatchObject({ runs: 1, tasks: 0 });
  } finally {
    enableOperatorEvents(false);
  }
});

privacy("operator diagnostics omit personal inbox and push jobs while the owner receives them", async (compare) => {
  const made = await owner(`/api/app/organizations/${w.orgId}/agents`, {
    json: { scope: "personal", name: "Inbox personal", handle: "inbox-personal" },
  });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId: id });
  const root = await insertMessage(db, {
    orgId: w.orgId,
    channelId: dm.id,
    author: { type: "person", userId: w.ownerId },
    body: "Personal notification",
  });
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      orgId: w.orgId,
      agentId: id,
      channelId: dm.id,
      threadRootId: root.id,
      ownerUserId: w.ownerId,
      toolUseId: "personal",
      tool: "command",
      scope: "command",
      params: {},
      actionHash: "personal",
      title: "Personal approval",
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning({ id: schema.approvals.id });
  if (!approval) throw new Error("Expected the personal approval");
  const add = async (
    group: string,
    source: Record<string, unknown>,
    actors: { type: "agent"; id: string }[] = [],
    userId = w.ownerId,
  ) => {
    const [row] = await db
      .insert(schema.notifications)
      .values({
        orgId: w.orgId,
        userId,
        kind: "run_failed",
        groupKey: group,
        source,
        actors,
        waiting: true,
      })
      .returning({ id: schema.notifications.id });
    if (!row) throw new Error("Expected a notification");
    const [job] = await db
      .insert(schema.outbox)
      .values({
        orgId: w.orgId,
        kind: "push.send",
        dedupeKey: `push.send:${row.id}`,
        payload: {},
      })
      .returning({ id: schema.outbox.id });
    if (!job) throw new Error("Expected a push job");
    return { id: row.id, job: job.id };
  };
  const shared = await add("shared-approval", { channelId: w.generalId });
  const privateRows = [
    await add("private-actor", {}, [{ type: "agent", id }]),
    await add("private-dm", { channelId: dm.id }),
    await add("private-origin", { messageId: root.id }),
    await add("private-approval", { approvalId: approval.id }),
  ];
  const [inbox, diagnostic, jobList] = await Promise.all([
    ownerGet("/notifications"),
    operatorGet(`/orgs/${w.orgId}/notifications?userId=${w.ownerId}&limit=1`),
    operatorGet(`/jobs?orgId=${w.orgId}&kind=push.send&limit=1`),
  ]);
  for (const res of [inbox, diagnostic, jobList]) expect(res.status).toBe(200);
  const mine = await inbox.json();
  const other = await diagnostic.json();
  const jobs = await jobList.json();
  expect(other).toMatchObject({ notifications: [{ id: shared.id }], next: null });
  expect(jobs).toMatchObject({ jobs: [{ id: shared.job }], next: null });
  for (const row of privateRows) compare(mine, other, row.id);
  for (const row of privateRows) expect(JSON.stringify(jobs)).not.toContain(row.job);

  await registerPushDevice(db, w.ownerId, { token: "d4da".repeat(16), platform: "ios", locale: "en" });
  await joinByInvitation(t, owner, w.orgId, "push-peer@example.test");
  const [peer] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "push-peer@example.test"));
  if (!peer) throw new Error("Expected a peer");
  await registerPushDevice(db, peer.id, { token: "d4db".repeat(16), platform: "ios", locale: "en" });
  const privatePush = privateRows[0];
  if (!privatePush) throw new Error("Expected a personal push");
  await db
    .update(schema.notifications)
    .set({ source: { agentId: id } })
    .where(eq(schema.notifications.id, privatePush.id));
  await deliverPush({ db, push: t.push }, privatePush.id, { held: true });
  const leaked = await add("legacy-peer-push", { agentId: id }, [{ type: "agent", id }], peer.id);
  expect(await deliverPush({ db, push: t.push }, leaked.id, { held: true })).toMatchObject({ sent: 0 });
  const myPushes = t.push.sent.filter((push) => push.data.user === w.ownerId);
  const otherPushes = t.push.sent.filter((push) => push.data.user !== w.ownerId);
  compare(myPushes, otherPushes, id);
});

afterAll(() => t.close());

beforeEach(async () => {
  await db.delete(schema.operatorEvents);
  await db.delete(schema.auditLog).where(eq(schema.auditLog.action, "operator.content_read"));
});

test("only the reveal token opens the reads", async () => {
  const paths = [
    [`/conversations/${w.generalId}/messages`, window()],
    [`/runs/${w.runId}/transcript`, {}],
    [`/agents/${w.agentId}/settings`, {}],
  ] as const;
  for (const [path, json] of paths) {
    expect((await post(path, json, TOKEN)).status).toBe(403);
    expect((await post(path, json, READ)).status).toBe(403);
    expect((await post(path, json, "wrong")).status).toBe(401);
    expect((await post(path, json)).status).toBe(200);
  }
});

test("a conversation's messages, masked, with what is kept out saying why", async () => {
  const res = await post(`/conversations/${w.generalId}/messages`, window());
  expect(res.status).toBe(200);
  const read = (await res.json()) as {
    messages: { text: string | null; withheld: string | null }[];
    next: string | null;
  };
  const texts = read.messages.map((m) => [m.text, m.withheld]);
  expect(texts).toEqual([
    ["@dev deploy with ••••", null],
    ["a second message", null],
    [null, "deleted"],
    [null, "confidential"],
    ["Deployed.", null],
  ]);
  expect(JSON.stringify(read)).not.toContain(FAKE_KEY);
  expect(read.next).toBeNull();

  const dm = (await (await post(`/conversations/${w.dmId}/messages`, window())).json()) as typeof read;
  // What a person said that started a run is the run's request; what they said to each other is not read.
  expect(dm.messages.map((m) => [m.text, m.withheld])).toEqual([
    [null, "direct_conversation"],
    ["@dev what did we agree on?", null],
  ]);
});

test("the read is on record: the reason in the feed, never in the workspace's audit log", async () => {
  await post(`/conversations/${w.generalId}/messages`, window());
  await post(`/conversations/${w.dmId}/messages`, window());
  const [first, second] = await events();
  expect(first?.data).toMatchObject({
    ref: `reveal:conversation:${w.generalId}`,
    purpose: "investigation",
    field: "messages",
    reason: WHY.reason,
    caseRef: WHY.caseRef,
    operator: WHY.operator,
    assistedByAi: true,
    channelId: w.generalId,
  });
  expect(second?.data).toMatchObject({ direct: true, channelId: w.dmId });
  const audit = await entries();
  expect(audit.map((a) => [a.targetType, a.targetId])).toEqual(
    expect.arrayContaining([
      ["conversation", w.generalId],
      ["conversation", null],
    ]),
  );
  // A direct conversation's entry names none: its ids are in the operator's feed alone.
  expect(JSON.stringify(audit)).not.toContain(w.dmId);
  expect(audit.find((a) => a.targetId === null)?.details).toMatchObject({ direct: true });
  expect(JSON.stringify(audit)).not.toContain(WHY.reason);
  expect(JSON.stringify(audit)).not.toContain(WHY.caseRef);
  expect(audit.every((a) => a.details.purpose === "investigation" && a.actorType === "system")).toBe(true);
});

test("pages follow the cursor, and the window and the reason are bounded", async () => {
  const first = (await (await post(`/conversations/${w.generalId}/messages`, { ...window(), limit: 2 })).json()) as {
    messages: { id: string }[];
    next: string;
  };
  expect(first.messages).toHaveLength(2);
  const rest = (await (
    await post(`/conversations/${w.generalId}/messages`, { ...window(), limit: 200, cursor: first.next })
  ).json()) as typeof first;
  expect(rest.messages).toHaveLength(3);
  expect(rest.messages.map((m) => m.id)).not.toContain(first.messages[0]?.id);

  const wide = { from: new Date(Date.now() - 49 * HOUR).toISOString(), to: new Date().toISOString() };
  expect((await post(`/conversations/${w.generalId}/messages`, wide)).status).toBe(400);
  expect((await post(`/conversations/${w.generalId}/messages`, { ...window(), limit: 201 })).status).toBe(400);
  expect((await post(`/conversations/${w.generalId}/messages`, { ...window(), reason: "too short" })).status).toBe(400);
  expect(
    (await post(`/conversations/${w.generalId}/messages`, { ...window(), reason: "See https://example.com/x now" }))
      .status,
  ).toBe(400);
  expect((await post(`/conversations/${UNKNOWN}/messages`, window())).status).toBe(404);
  // Nothing refused is on record.
  expect(await events()).toHaveLength(2);
});

test("another workspace's records answer 404 and leave no record", async () => {
  const [foreign] = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(eq(schema.channels.orgId, w.otherOrgId));
  expect((await post(`/conversations/${foreign?.id}/messages`, window())).status).toBe(404);
  expect((await post(`/runs/${UNKNOWN}/transcript`, {})).status).toBe(404);
  expect((await post(`/agents/${UNKNOWN}/settings`, {})).status).toBe(404);
  expect(await events()).toHaveLength(0);
});

test("a run's transcript: the model's words, calls and results masked and cut, what it posted", async () => {
  const res = await post(`/runs/${w.runId}/transcript`, {});
  expect(res.status).toBe(200);
  const read = (await res.json()) as {
    request: { text: string };
    steps: { kind: string; name: string | null; text: string | null; chars: number; cut: boolean; isError: boolean }[];
    nextSeq: number | null;
  };
  expect(read.request.text).toBe("@dev deploy with ••••");
  expect(read.steps.map((s) => [s.kind, s.name])).toEqual([
    ["model_call", "fake-model"],
    ["tool_call", "deploy"],
    ["tool_result", "deploy"],
    ["message", null],
  ]);
  expect(read.steps[0]?.text).toBe("Looking it up.");
  expect(read.steps[1]?.text).toContain("target: prod");
  expect(read.steps[1]?.text).not.toContain("hunter2-fake");
  expect(read.steps[2]).toMatchObject({ isError: true, chars: 5000, cut: true });
  expect(read.steps[2]?.text).toHaveLength(4000);
  expect(read.steps[3]?.text).toBe("Deployed.");
  expect(read.nextSeq).toBeNull();

  const paged = (await (await post(`/runs/${w.runId}/transcript`, { limit: 2 })).json()) as typeof read;
  expect(paged.nextSeq).toBe(2);
  const after = (await (await post(`/runs/${w.runId}/transcript`, { afterSeq: 2 })).json()) as typeof read;
  expect(after.steps.map((s) => s.kind)).toEqual(["tool_result", "message"]);

  const [event] = await events();
  expect(event?.data).toMatchObject({ ref: `reveal:run:${w.runId}`, field: "transcript", runId: w.runId });
  expect((await entries()).map((a) => [a.targetType, a.targetId])).toContainEqual(["run_step", w.runId]);
});

test("a run of a confidential thread is refused, and leaves no record", async () => {
  const res = await post(`/runs/${w.sealedRunId}/transcript`, {});
  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("reveal.confidential");
  expect(await events()).toHaveLength(0);
});

test("an agent's instructions and settings, masked", async () => {
  const res = await post(`/agents/${w.agentId}/settings`, {});
  expect(res.status).toBe(200);
  const read = (await res.json()) as { instructions: string; role: string; model: string };
  expect(read.instructions).toBe("Answer in rhyme. Deploy key ••••");
  expect(read.role).toBe("Support");
  expect(typeof read.model).toBe("string");
  const [entry] = await entries();
  expect(entry).toMatchObject({ targetType: "agent", targetId: w.agentId });
  expect(entry?.details).toMatchObject({ field: "settings", purpose: "investigation", agentId: w.agentId });
});

privacy("operator webhook diagnostics cannot open personal routine calls", async (compare) => {
  const made = await ownerGet("/agents", {
    json: { scope: "personal", name: "Webhook fixture", handle: "webhook-private" },
  });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  const [routine] = await db
    .insert(schema.routines)
    .values({
      orgId: w.orgId,
      agentId: id,
      name: "Private webhook",
      prompt: "Read my webhook",
      target: { type: "channel", channelId: w.generalId },
      triggerType: "event",
      event: "webhook.received",
      timezone: "UTC",
      createdByUserId: w.ownerId,
    })
    .returning({ id: schema.routines.id });
  if (!routine) throw new Error("Expected a routine");
  const [run] = await db
    .insert(schema.routineRuns)
    .values({
      orgId: w.orgId,
      routineId: routine.id,
      at: new Date(),
      trigger: "event",
      status: "reported",
      // A call to its own address names it (ADR 0283 §13): one naming no source is shown to nobody.
      event: { type: "webhook.received", calls: [{ body: "private webhook body", origin: "raw" }] },
    })
    .returning({ id: schema.routineRuns.id });
  if (!run) throw new Error("Expected a routine run");
  const own = await ownerGet(`/routines/${routine.id}/runs/${run.id}/calls`);
  const response = await post(`/routine-runs/${run.id}/calls`, {});
  expect(own.status).toBe(200);
  expect(response.status).toBe(404);
  compare(await own.json(), await response.json(), "private webhook body");
  const [ownHistory, diagnostic] = await Promise.all([
    ownerGet(`/routines/${routine.id}/runs`),
    operatorGet(`/orgs/${w.orgId}/routines`),
  ]);
  expect(ownHistory.status).toBe(200);
  expect(diagnostic.status).toBe(200);
  compare(await ownHistory.json(), await diagnostic.json(), run.id);
});

test("a webhook routine run's kept calls: headers and bodies, masked, each from offset", async () => {
  const [routine] = await db
    .insert(schema.routines)
    .values({
      orgId: w.orgId,
      agentId: w.agentId,
      name: "Linear hook",
      prompt: "Triage it.",
      target: { type: "channel", channelId: w.generalId },
      triggerType: "event",
      event: "webhook.received",
      timezone: "UTC",
      createdByUserId: w.ownerId,
    })
    .returning({ id: schema.routines.id });
  const body = JSON.stringify({ data: { id: "ISS-7", note: `token ${FAKE_KEY}` }, pad: "y".repeat(5000) });
  const [run] = await db
    .insert(schema.routineRuns)
    .values({
      orgId: w.orgId,
      routineId: routine?.id ?? "",
      at: new Date(),
      trigger: "event",
      status: "reported",
      event: {
        type: "webhook.received",
        summary: "1 webhook call",
        calls: [
          {
            at: new Date().toISOString(),
            headers: { "linear-delivery": "del-9" },
            bytes: body.length,
            body,
            origin: "raw",
          },
        ],
      },
    })
    .returning({ id: schema.routineRuns.id });
  const res = await post(`/routine-runs/${run?.id}/calls`, {});
  expect(res.status).toBe(200);
  const read = (await res.json()) as {
    calls: { n: number; headers: Record<string, string>; text: string; chars: number; more: boolean }[];
  };
  expect(read.calls).toHaveLength(1);
  expect(read.calls[0]).toMatchObject({ n: 1, headers: { "linear-delivery": "del-9" }, more: true });
  expect(read.calls[0]?.text).toContain('"id":"ISS-7"');
  expect(read.calls[0]?.text).not.toContain(FAKE_KEY);
  const next = (await (await post(`/routine-runs/${run?.id}/calls`, { offset: 4000 })).json()) as typeof read;
  expect(next.calls[0]?.more).toBe(false);
  const [entry] = await entries();
  expect(entry).toMatchObject({ targetType: "routine", targetId: routine?.id });
  expect(entry?.details).toMatchObject({ field: "calls", purpose: "investigation", routineRunId: run?.id });
  expect((await post(`/routine-runs/${UNKNOWN}/calls`, {})).status).toBe(404);
});

test("twenty-fourth round: a connected app's call, or one naming no source, keeps only its number, time and size", async () => {
  const [connection] = await db
    .insert(schema.connectorConnections)
    .values({
      orgId: w.orgId,
      connector: "telegram",
      label: "Bot",
      serverUrl: "https://example.invalid",
      authType: "none",
      toolPrefix: `t${crypto.randomUUID().slice(0, 6)}`,
      ownerUserId: null,
    })
    .returning({ id: schema.connectorConnections.id });
  const [routine] = await db
    .insert(schema.routines)
    .values({
      orgId: w.orgId,
      agentId: w.agentId,
      name: "Hook",
      prompt: "Triage it.",
      target: { type: "channel", channelId: w.generalId },
      triggerType: "event",
      event: "webhook.received",
      timezone: "UTC",
      createdByUserId: w.ownerId,
    })
    .returning({ id: schema.routines.id });
  const at = new Date().toISOString();
  const [run] = await db
    .insert(schema.routineRuns)
    .values({
      orgId: w.orgId,
      routineId: routine?.id ?? "",
      at: new Date(),
      trigger: "event",
      status: "reported",
      event: {
        type: "webhook.received",
        summary: "3 webhook calls",
        calls: [
          { at, headers: { "x-app": "segredo-301" }, bytes: 11, body: "segredo-301", connectionId: connection?.id },
          { at, headers: {}, bytes: 11, body: "segredo-302" },
          { at, headers: {}, bytes: 10, body: "publico-303", origin: "raw" },
        ],
      },
    })
    .returning({ id: schema.routineRuns.id });
  const res = await post(`/routine-runs/${run?.id}/calls`, {});
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain("segredo-301");
  expect(text).not.toContain("segredo-302");
  expect(text).toContain("publico-303");
  const read = JSON.parse(text) as { calls: { n: number; at: string | null; bytes: number; withheld?: true }[] };
  expect(read.calls.map((c) => [c.n, c.at, c.bytes, c.withheld ?? false])).toEqual([
    [1, at, 11, true],
    [2, at, 11, true],
    [3, at, 10, false],
  ]);
});

test("an agent's Always approve rules, and the calls of a run they let run", async () => {
  const [rule] = await db
    .insert(schema.approvalRules)
    .values({ orgId: w.orgId, agentId: w.agentId, tool: "save_issue", action: "", createdByUserId: w.ownerId })
    .returning({ id: schema.approvalRules.id });
  await db.insert(schema.auditLog).values({
    orgId: w.orgId,
    actorType: "agent",
    actorId: w.agentId,
    action: "tool.call",
    targetType: "tool",
    targetId: "save_issue",
    runId: w.runId,
    outcome: "done",
    details: { approvalRules: [rule?.id] },
  });
  const res = await post(`/agents/${w.agentId}/approval-rules`, { runId: w.runId });
  expect(res.status).toBe(200);
  const read = (await res.json()) as {
    rules: { id: string; tool: string; action: string }[];
    calls: { tool: string; approvalRules: string[] }[];
  };
  expect(read.rules).toEqual([expect.objectContaining({ id: rule?.id, tool: "save_issue", action: "" })]);
  expect(read.calls).toEqual([expect.objectContaining({ tool: "save_issue", approvalRules: [rule?.id] })]);
  const [entry] = await entries();
  expect(entry?.details).toMatchObject({ field: "approval_rules", agentId: w.agentId });
});

test("a page ends at its last message to the microsecond: messages a microsecond apart are each read once", async () => {
  const [room] = await db
    .insert(schema.channels)
    .values({ orgId: w.orgId, name: "same-millisecond", kind: "channel", visibility: "public" })
    .returning({ id: schema.channels.id });
  const base = new Date(Date.now() - 60_000).toISOString();
  for (const n of [1, 2, 3]) {
    await db.insert(schema.messages).values({
      orgId: w.orgId,
      channelId: room?.id ?? "",
      authorType: "person",
      authorUserId: w.ownerId,
      body: `message ${n}`,
      createdAt: sql`${base}::timestamptz + ${n} * interval '1 microsecond'`,
    });
  }
  type Page = { messages: { text: string; after: string }[]; next: string | null };
  const read = async (cursor?: string) =>
    (await (
      await post(`/conversations/${room?.id}/messages`, { ...window(), limit: 1, ...(cursor ? { cursor } : {}) })
    ).json()) as Page;
  const texts: string[] = [];
  let page = await read();
  for (let calls = 0; calls < 5; calls++) {
    texts.push(...page.messages.map((m) => m.text));
    if (!page.next) break;
    expect(page.next).toBe(page.messages.at(-1)?.after ?? "");
    page = await read(page.next);
  }
  expect(texts).toEqual(["message 1", "message 2", "message 3"]);
  // Each message's own `after` goes on from it: a caller that gives fewer than a page says where it stopped.
  const all = await read();
  expect((await read(all.messages[0]?.after)).messages.map((m) => m.text)).toEqual(["message 2"]);
});

test("a direct conversation's run: results of tools that read conversations are withheld, its entry names no run", async () => {
  const res = await post(`/runs/${w.dmRunId}/transcript`, {});
  expect(res.status).toBe(200);
  const read = (await res.json()) as {
    request: { text: string | null };
    steps: { kind: string; name: string | null; text: string | null; withheld: string | null }[];
  };
  expect(read.request.text).toBe("@dev what did we agree on?");
  expect(read.steps.map((s) => [s.kind, s.name, s.text, s.withheld])).toEqual([
    ["tool_call", "read_conversation", `channel_id: ${w.dmId}`, null],
    ["tool_result", "read_conversation", null, "direct_conversation"],
    ["tool_result", "search_context", null, "direct_conversation"],
    ["tool_result", "web_search", "a page of the web", null],
  ]);
  expect(JSON.stringify(read)).not.toContain("what two people said");

  const [event] = await events();
  expect(event?.data).toMatchObject({ direct: true, runId: w.dmRunId });
  const audit = await entries();
  expect(audit.map((a) => [a.targetType, a.targetId])).toEqual([["run_step", null]]);
  expect(JSON.stringify(audit)).not.toContain(w.dmRunId);
});

privacy("operator job pages and summaries exclude personal work even after payload cleanup", async (compare) => {
  const made = await ownerGet("/agents", {
    json: { name: "Queue personal", handle: "queue-private", scope: "personal" },
  });
  expect(made.status).toBe(201);
  const { id: agentId } = (await made.json()) as { id: string };
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId });
  const text = "privatesearchjobfixture";
  const message = await insertMessage(db, {
    orgId: w.orgId,
    channelId: dm.id,
    author: { type: "person", userId: w.ownerId },
    body: text,
  });
  const source = { orgId: w.orgId, kind: "message" as const, sourceId: message.id };
  await indexSource({ db, search: t.adapters.search, gateway: t.engine.gateway }, source);
  const mine = await (await ownerGet(`/search?q=${text}`)).json();
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: w.orgId,
      agentId,
      channelId: dm.id,
      threadRootId: message.id,
      triggerMessageId: message.id,
      status: "done",
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw new Error("Missing personal run");
  const owningRun = await (await ownerGet(`/runs/${run.id}`)).json();

  const sharedMessage = await insertMessage(db, {
    orgId: w.orgId,
    channelId: w.generalId,
    author: { type: "person", userId: w.ownerId },
    body: "sharedsearchjobfixture",
  });
  const runKey = (id: string) => `agent_run.execute:${id}:privacy-test`;
  const searchKey = (id: string) => `search.index:message:${id}`;
  for (const id of [w.runId, run.id])
    await enqueue(db, {
      orgId: w.orgId,
      kind: "agent_run.execute",
      payload: { runId: id },
      dedupeKey: runKey(id),
    });
  const keys = [runKey(w.runId), runKey(run.id), searchKey(sharedMessage.id), searchKey(message.id)];
  const rows = await db.select().from(schema.outbox).where(inArray(schema.outbox.dedupeKey, keys));
  const privacyByKey = Object.fromEntries(rows.map((row) => [row.dedupeKey, row.operatorPrivate]));
  expect(privacyByKey).toEqual(Object.fromEntries(keys.map((key, i) => [key, i % 2 === 1])));
  const before = await (await operatorGet(`/jobs?orgId=${w.orgId}&summary=true`)).json();
  const hidden = rows.filter((row) => row.operatorPrivate).map((row) => row.id);
  await db.update(schema.outbox).set({ payload: {}, lastError: text }).where(inArray(schema.outbox.id, hidden));
  await db.delete(schema.messages).where(and(eq(schema.messages.orgId, w.orgId), eq(schema.messages.id, message.id)));
  for (const kind of ["agent_run.execute", "search.index"]) {
    const response = await operatorGet(`/jobs?orgId=${w.orgId}&kind=${kind}&limit=100`);
    expect(response.status).toBe(200);
    const output = await response.json();
    compare(owningRun, output, run.id);
    compare(mine, output, text);
    expect(output).toMatchObject({
      jobs: expect.arrayContaining([
        expect.objectContaining({ id: rows.find((row) => row.kind === kind && !row.operatorPrivate)?.id }),
      ]),
    });
    expect(hidden.every((id) => !JSON.stringify(output).includes(id))).toBe(true);
  }
  const after = (await (await operatorGet(`/jobs?orgId=${w.orgId}&summary=true`)).json()) as { counts: unknown };
  // How many jobs of each kind and state, not when the oldest is due: another job (a `channel.joined`) may come due
  // between the two snapshots, and a due time is no content.
  const tally = (summary: unknown) =>
    ((summary as { counts: { kind: string; status: string; jobs: number }[] }).counts ?? []).map(
      ({ kind, status, jobs }) => ({ kind, status, jobs }),
    );
  expect(tally(after)).toEqual(tally(before));
  // Deleting the private rows cannot change the operator's job counts, due times or run-specific job list.
  await db.delete(schema.outbox).where(inArray(schema.outbox.id, hidden));
  const withoutPrivate = (await (await operatorGet(`/jobs?orgId=${w.orgId}&summary=true`)).json()) as {
    counts: unknown;
  };
  expect(after.counts).toEqual(withoutPrivate.counts);
  const filtered = await operatorGet(`/jobs?runId=${run.id}`);
  expect(await filtered.json()).toEqual({ jobs: [], next: null });
});

privacy(
  "computer and account diagnostics project workspace activity and preserve internal turn state",
  async (compare) => {
    const made = await ownerGet("/agents", {
      json: { name: "Private computer", handle: "private-computer", scope: "personal" },
    });
    expect(made.status).toBe(201);
    const { id: agentId } = (await made.json()) as { id: string };
    const [machine] = await db
      .insert(schema.machines)
      .values({ orgId: w.orgId, name: "Diagnostics", kind: "managed" })
      .returning();
    if (!machine) throw new Error("Missing computer");
    const accountId = crypto.randomUUID();
    await db.insert(schema.machineAccounts).values({
      orgId: w.orgId,
      machineId: machine.id,
      id: accountId,
      kind: "claude_code",
      label: "Diagnostic plan",
    });
    const read = async (path: string) => {
      const response = await operatorGet(path);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as Record<string, unknown>;
      const { generatedAt: _, ...diagnostic } = payload;
      return diagnostic;
    };
    const paths = [
      `/machines/${machine.id}`,
      `/orgs/${w.orgId}/machines`,
      `/agents/${w.agentId}`,
      `/ai-accounts?orgId=${w.orgId}`,
      `/analytics/ai-accounts?from=${new Date().toISOString().slice(0, 10)}&to=${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}`,
    ];
    await db
      .update(schema.agents)
      .set({ machineId: machine.id, brainAccountId: accountId })
      .where(eq(schema.agents.id, w.agentId));
    const shared = { runId: w.runId, agentId: w.agentId };
    const failure = { orgId: w.orgId, accountId, code: "plan_limit", cause: "quota" as const };
    enableOperatorEvents();
    try {
      await touchMachineAccount(db, w.orgId, accountId, shared);
      await noteAccountFailure(db, { ...failure, origin: shared });
      const sharedMachine = await read(`/machines/${machine.id}`);
      expect(sharedMachine).toMatchObject({
        accounts: [{ id: accountId, lastSuccessAt: expect.any(String), lastFailureCause: "quota" }],
      });
      const before = await Promise.all(paths.map(read));
      const dm = await openDm(db, w.ownerId, w.orgId, { agentId });
      const message = await insertMessage(db, {
        orgId: w.orgId,
        channelId: dm.id,
        author: { type: "person", userId: w.ownerId },
        body: "Private diagnostics",
      });
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: w.orgId,
          agentId,
          channelId: dm.id,
          threadRootId: message.id,
          triggerMessageId: message.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          waitingMachineId: machine.id,
        })
        .returning();
      if (!run) throw new Error("Missing personal run");
      await db
        .update(schema.agents)
        .set({ machineId: machine.id, brainAccountId: accountId })
        .where(eq(schema.agents.id, agentId));
      const origin = { runId: run.id, agentId };
      await touchMachineAccount(db, w.orgId, accountId, origin);
      await noteAccountFailure(db, { ...failure, code: "not_logged_in", cause: "auth_rejected", origin });
      // Both a legacy unclassified event and a previously persisted personal event fail closed.
      await db.insert(schema.operatorEvents).values([
        { orgId: w.orgId, type: "account.failure", data: { code: "unclassified-fixture" } },
        { orgId: w.orgId, type: "account.failure", data: { ...origin, code: "historic-personal-fixture" } },
      ]);
      const [raw] = await db.select().from(schema.machineAccounts).where(eq(schema.machineAccounts.id, accountId));
      expect(raw).toMatchObject({
        lastFailureCause: "auth_rejected",
        turnActivity: {
          success: origin,
          failure: origin,
          workspaceSuccess: shared,
          workspaceFailure: shared,
        },
      });
      expect((await machineActivity(db, machine)).busy).toBe(true);
      const mine = await (await ownerGet(`/runs/${run.id}`)).json();
      const after = await Promise.all(paths.map(read));
      expect(after).toEqual(before);
      for (const diagnostic of after) compare(mine, diagnostic, run.id);
      const feed = await read("/events?limit=1000");
      compare(mine, feed, run.id);
      expect(feed).toMatchObject({
        events: expect.arrayContaining([
          expect.objectContaining({ type: "account.failure", data: expect.objectContaining(shared) }),
        ]),
      });
      expect(JSON.stringify(feed)).not.toContain("unclassified-fixture");
      expect(
        (await db.select().from(schema.operatorEvents)).filter(
          (row) => row.type === "account.failure" && (row.data as { cause?: string }).cause === "auth_rejected",
        ),
      ).toEqual([]);
    } finally {
      enableOperatorEvents(false);
    }
  },
);

privacy("agents-reach and machine-network count workspace waits and read workspace turns only", async (compare) => {
  const made = await ownerGet("/agents", {
    json: { name: "Private reach", handle: "private-reach", scope: "personal" },
  });
  expect(made.status).toBe(201);
  const { id: agentId } = (await made.json()) as { id: string };
  // A workspace has one managed computer: the earlier diagnostics test may have made it.
  const [found] =
    (await db
      .select()
      .from(schema.machines)
      .where(and(eq(schema.machines.orgId, w.orgId), eq(schema.machines.kind, "managed")))) ?? [];
  const reachMachine =
    found ??
    (await db.insert(schema.machines).values({ orgId: w.orgId, name: "Reach", kind: "managed" }).returning())[0];
  if (!reachMachine) throw new Error("Missing computer");
  const accountId = crypto.randomUUID();
  await db.insert(schema.machineAccounts).values({
    orgId: w.orgId,
    machineId: reachMachine.id,
    id: accountId,
    kind: "claude_code",
    label: "Reach plan",
  });
  await db
    .update(schema.agents)
    .set({ machineId: reachMachine.id, brainAccountId: accountId })
    .where(inArray(schema.agents.id, [w.agentId, agentId]));
  const since = new Date().toISOString();
  const cut = { cause: "ours", since, key: "" };
  const waitOn = async (
    agent: string,
    channelId: string,
    author: { type: "person"; userId: string },
    on = reachMachine.id,
  ) => {
    const message = await insertMessage(db, { orgId: w.orgId, channelId, author, body: "Reach wait" });
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: w.orgId,
        agentId: agent,
        channelId,
        threadRootId: message.id,
        triggerMessageId: message.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
        waitingMachineId: on,
        transcript: {
          waitingForBrain: {
            kind: "claude_code",
            machineId: on,
            code: "no_internet",
            waitId: crypto.randomUUID(),
            at: Date.now(),
            noInternet: { ...cut, cause: on === reachMachine.id ? "ours" : "own", key: `x:${on}:${since}` },
          },
        },
      })
      .returning();
    if (!run) throw new Error("Missing run");
    return run;
  };
  const read = async (path: string) => {
    const response = await operatorGet(path);
    expect(response.status).toBe(200);
    const { generatedAt: _, ...diagnostic } = (await response.json()) as Record<string, unknown>;
    return diagnostic;
  };
  // A second computer only the personal agent waits on: it reads as reaching the internet.
  const [alone] = await db
    .insert(schema.machines)
    .values({ orgId: w.orgId, name: "Reach alone", kind: "connected" })
    .returning();
  if (!alone) throw new Error("Missing computer");
  const paths = [`/orgs/${w.orgId}/agents-reach`, "/machine-network?minutes=60"];
  const shared = { runId: w.runId, agentId: w.agentId };
  await touchMachineAccount(db, w.orgId, accountId, shared);
  await Bun.sleep(5);
  await noteAccountFailure(db, { orgId: w.orgId, accountId, code: "network", cause: "network", origin: shared });
  await waitOn(w.agentId, w.generalId, { type: "person", userId: w.ownerId });
  const before = await Promise.all(paths.map(read));
  const computers = (before[0] as { computers: { machineId: string; ok: boolean; waitingRuns: number }[] }).computers;
  expect(computers.find((c) => c.machineId === reachMachine.id)).toMatchObject({ ok: false, waitingRuns: 1 });
  expect(computers.find((c) => c.machineId === alone.id)).toMatchObject({ ok: true, waitingRuns: 0 });
  expect(JSON.stringify(before[1])).toContain(reachMachine.id);
  // The personal agent waits on the same computer, and its turns there succeed and fail after the workspace's.
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId });
  const run = await waitOn(agentId, dm.id, { type: "person", userId: w.ownerId });
  await waitOn(agentId, dm.id, { type: "person", userId: w.ownerId }, alone.id);
  const origin = { runId: run.id, agentId };
  await Bun.sleep(5);
  await touchMachineAccount(db, w.orgId, accountId, origin);
  const afterSuccess = await Promise.all(paths.map(read));
  await Bun.sleep(5);
  await noteAccountFailure(db, { orgId: w.orgId, accountId, code: "network", cause: "network", origin });
  const afterFailure = await Promise.all(paths.map(read));
  expect(afterSuccess).toEqual(before);
  expect(afterFailure).toEqual(before);
  const mine = await (await ownerGet(`/runs/${run.id}`)).json();
  for (const diagnostic of [...afterSuccess, ...afterFailure]) compare(mine, diagnostic, run.id);
});

privacy(
  "automatic limit jobs leave their recipients an inbox notice and stay outside operator diagnostics",
  async (compare) => {
    const member = await joinByInvitation(t, owner, w.orgId, "limit-member@example.test");
    const [recipient] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, "limit-member@example.test"));
    if (!recipient) throw new Error("Missing limit recipient");
    await setPersonLimits(db, w.ownerId, w.orgId, {
      default: 20_000_000,
      roles: {},
      people: {},
      onLimit: "notify",
      warn: true,
    });
    const limitJobCounts = async () => {
      const response = await operatorGet(`/jobs?orgId=${w.orgId}&summary=true`);
      expect(response.status).toBe(200);
      const { counts } = (await response.json()) as { counts: { kind: string; status: string; jobs: number }[] };
      // A pending job can become due between reads without changing the visible job counts.
      return counts
        .filter(({ kind }) => kind === "usage.person_limit" || kind === "push.send")
        .map(({ kind, status, jobs }) => ({ kind, status, jobs }));
    };
    const before = await limitJobCounts();
    await addPersonSpend(db, { orgId: w.orgId, personId: recipient.id, amountNanoUsd: 25_000_000 });
    const [job] = await db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, w.orgId), eq(schema.outbox.kind, "usage.person_limit")));
    const handler = t.engine.handlers["usage.person_limit"];
    if (!job || !handler) throw new Error("Missing automatic limit job");
    await handler(job, { finalAttempt: false });
    const diagnostic = await operatorGet(`/jobs?orgId=${w.orgId}&kind=usage.person_limit`);
    expect(diagnostic.status).toBe(200);
    expect(await diagnostic.json()).toEqual({ jobs: [], next: null });
    const after = await limitJobCounts();
    expect(after).toEqual(before);
    const inbox = await (await member(`/api/app/organizations/${w.orgId}/notifications`)).json();
    compare(inbox, after, "usage_limit");
  },
);

privacy("automatic limit notices and their push jobs stay outside operator diagnostics", async (compare) => {
  const member = await joinByInvitation(t, owner, w.orgId, "auto-limit-member@example.test");
  const [person] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "auto-limit-member@example.test"));
  if (!person) throw new Error("Missing limit recipient");
  await setPersonLimits(db, w.ownerId, w.orgId, {
    default: 20_000_000,
    roles: {},
    people: {},
    onLimit: "notify",
    warn: true,
  });
  await addPersonSpend(db, { orgId: w.orgId, personId: person.id, amountNanoUsd: 25_000_000 });
  const [job] = await db
    .select()
    .from(schema.outbox)
    .where(
      and(
        eq(schema.outbox.orgId, w.orgId),
        eq(schema.outbox.kind, "usage.person_limit"),
        sql`${schema.outbox.payload}->>'personId' = ${person.id}`,
      ),
    );
  const handler = t.engine.handlers["usage.person_limit"];
  if (!job || !handler) throw new Error("Missing automatic limit worker");
  await handler(job, { finalAttempt: false });
  const memberRoute = (path: string) => `/api/app/organizations/${w.orgId}${path}`;
  const [mineInbox, adminInbox] = await Promise.all([
    member(memberRoute("/notifications")),
    ownerGet("/notifications"),
  ]);
  expect((await member(memberRoute("/usage/limits/request"), { method: "POST", json: {} })).ok).toBe(true);
  const notices = await db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.orgId, w.orgId), eq(schema.notifications.kind, "usage_limit")));
  const own = notices.find((n) => n.groupKey.startsWith(`usage_limit:mine:${person.id}:`));
  const reached = notices.find(
    (n) => n.groupKey.startsWith(`usage_limit:reached:${person.id}:`) && n.userId === w.ownerId,
  );
  const manual = notices.find(
    (n) => n.groupKey.startsWith(`usage_limit:request:${person.id}:`) && n.userId === w.ownerId,
  );
  if (!own || !reached || !manual) throw new Error("Missing usage notices");
  // Automatic notices are silent. Also check a legacy or already queued push for each notice.
  const pushes = await db
    .insert(schema.outbox)
    .values(
      [own, reached, manual].map((n) => ({
        orgId: w.orgId,
        kind: "push.send",
        dedupeKey: `push.send:${n.id}:held`,
        payload: {},
      })),
    )
    .returning({ id: schema.outbox.id });
  const diagnostic = (userId: string) =>
    operatorGet(`/orgs/${w.orgId}/notifications?userId=${userId}&kind=usage_limit&limit=1`);
  const [mineDiagnostic, adminDiagnostic, jobs] = await Promise.all([
    diagnostic(person.id),
    diagnostic(w.ownerId),
    operatorGet(`/jobs?orgId=${w.orgId}&kind=push.send&limit=200`),
  ]);
  for (const response of [mineInbox, adminInbox, mineDiagnostic, adminDiagnostic, jobs])
    expect(response.status).toBe(200);
  const jobList = await jobs.json();
  compare(await mineInbox.json(), [await mineDiagnostic.json(), jobList], own.id);
  compare(await adminInbox.json(), [await adminDiagnostic.clone().json(), jobList], reached.id);
  expect(await adminDiagnostic.json()).toMatchObject({ notifications: [{ id: manual.id }], next: null });
  for (const push of pushes.slice(0, 2)) expect(JSON.stringify(jobList)).not.toContain(push.id);
  expect(jobList).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining({ id: pushes[2]?.id })]) });
});

privacy("operator wake events require visible provenance while personal wakes still operate", async (compare) => {
  const made = await ownerGet("/agents", {
    json: { scope: "personal", name: "Private wake", handle: "private-wake" },
  });
  expect(made.status).toBe(201);
  const personal = (await made.json()) as { id: string };
  await db
    .update(schema.machines)
    .set({ kind: "connected" })
    .where(and(eq(schema.machines.orgId, w.orgId), eq(schema.machines.kind, "managed")));
  const standby = async (name: string) => {
    const [machine] = await db
      .insert(schema.machines)
      .values({ orgId: w.orgId, name, kind: "managed", standbyAt: new Date() })
      .returning();
    if (!machine) throw new Error("Missing standby computer");
    return machine;
  };
  const privateMachine = await standby("Private wake");
  await db
    .update(schema.agents)
    .set({ machineId: privateMachine.id, brain: "claude_code" })
    .where(eq(schema.agents.id, personal.id));
  forgetAgents(w.orgId, [personal.id]);
  const dm = await openDm(db, w.ownerId, w.orgId, { agentId: personal.id });
  enableOperatorEvents();
  setWakeAtRunStart(true);
  try {
    const wake = (id: string, why: "intent" | "run", visible?: boolean) =>
      wantMachine(db, id, why, Date.now(), visible);
    expect(
      await noteWakeIntent({ db, machines: { wake } }, "mention", {
        orgId: w.orgId,
        userId: w.ownerId,
        channelId: dm.id,
        agentId: personal.id,
      }),
    ).toEqual([privateMachine.id]);
    expect(await getAgentCached(db, w.orgId, personal.id)).toMatchObject({
      machineId: privateMachine.id,
      brain: "claude_code",
    });
    expect(await standingRefusal(db, w.orgId, personal.id)).toBeNull();
    await wakeForRuns(db, w.orgId, [personal.id], dm.id);
    const [state] = await db.select().from(schema.machines).where(eq(schema.machines.id, privateMachine.id));
    expect(state?.wakeWantedAt).toBeInstanceOf(Date);
    const ownerView = await ownerGet(`/agents/${personal.id}/computer`);
    expect(ownerView.status).toBe(200);
    const ownerComputer = await ownerView.json();
    await db.update(schema.machines).set({ kind: "connected" }).where(eq(schema.machines.id, privateMachine.id));
    const sharedMachine = await standby("Shared wake");
    await db
      .update(schema.agents)
      .set({ machineId: sharedMachine.id, brain: "claude_code" })
      .where(eq(schema.agents.id, w.agentId));
    forgetAgents(w.orgId, [w.agentId]);
    expect(
      await noteWakeIntent({ db, machines: { wake } }, "mention", {
        orgId: w.orgId,
        userId: w.ownerId,
        channelId: w.generalId,
        agentId: w.agentId,
      }),
    ).toEqual([sharedMachine.id]);
    await wakeForRuns(db, w.orgId, [w.agentId], w.generalId);
    const raw = await db
      .select()
      .from(schema.operatorEvents)
      .where(and(eq(schema.operatorEvents.orgId, w.orgId), eq(schema.operatorEvents.type, "machine.wake_wanted")));
    const [legacy, visible] = await db
      .insert(schema.operatorEvents)
      .values([
        { orgId: w.orgId, type: "machine.wake_overdue", data: { machineId: privateMachine.id } },
        { orgId: w.orgId, type: "machine.wake_overdue", data: { machineId: sharedMachine.id, workspaceWake: true } },
      ])
      .returning();
    const response = await operatorGet("/events?limit=1000");
    expect(response.status).toBe(200);
    const feed = await response.json();
    compare(ownerComputer, feed, privateMachine.id);
    expect(raw.map((event) => event.data)).toEqual(
      expect.arrayContaining([
        { why: "intent", machineId: privateMachine.id },
        { why: "run", machineId: privateMachine.id },
        { why: "intent", machineId: sharedMachine.id, workspaceWake: true },
        { why: "run", machineId: sharedMachine.id, workspaceWake: true },
      ]),
    );
    expect(JSON.stringify(feed)).not.toContain(legacy?.id);
    expect(feed).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({ type: "machine.wake_wanted", data: { why: "run", machineId: sharedMachine.id } }),
        expect.objectContaining({ type: "machine.wake_wanted", data: { why: "intent", machineId: sharedMachine.id } }),
        expect.objectContaining({ id: visible?.id, type: "machine.wake_overdue" }),
      ]),
    });
    expect(JSON.stringify(feed)).not.toContain("workspaceWake");
  } finally {
    setWakeAtRunStart(false);
    enableOperatorEvents(false);
  }
});
