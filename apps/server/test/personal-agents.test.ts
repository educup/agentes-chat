import { afterEach, beforeEach, expect, test } from "bun:test";
import { mentionTarget } from "@agenteschat/client/lib/directory";
import { eq, schema } from "@agenteschat/db";
import { insertMessage } from "@agenteschat/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

type Row = Record<string, unknown> & { id: string; handle: string; cededHandles?: string[] };

/** The owner (an admin) with @dev, and two members who joined by invitation: Bruno and Carla. */
async function workspace() {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seeded = await seedOrg(owner);
  const join = async (email: string) => {
    const b = browser(t);
    await signUp(b, email);
    const { url } = (await (
      await owner(`/api/app/organizations/${seeded.orgId}/invitations`, { json: { email, role: "member" } })
    ).json()) as { url: string };
    await b(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
    return b;
  };
  const bruno = await join("bruno@example.com");
  const carla = await join("carla@example.com");
  const api = (b: typeof owner) => (path: string, init?: Parameters<typeof owner>[1]) =>
    b(`/api/app/organizations/${seeded.orgId}${path}`, init);
  return { ...seeded, owner: api(owner), bruno: api(bruno), carla: api(carla) };
}

const agentsOf = async (res: Response) => ((await res.json()) as { agents: Row[] }).agents;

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

test("personal activity counts and approval rules are owner-only", async () => {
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
  expect(mine).toMatchObject({ runsThisMonth: 1, failuresThisMonth: 1, pendingApprovals: 1 });
  expect((mine.runsByDay as unknown[]).length).toBe(1);
  expect(await activity(await w.owner(path))).toMatchObject({
    runsThisMonth: 0,
    failuresThisMonth: 0,
    runsByDay: [],
    pendingApprovals: 0,
    lastActivityAt: run.createdAt.toISOString(),
  });
  expect((await w.carla(path)).status).toBe(404);
  const rules = `${path}/approval-rules`;
  expect((await w.owner(rules)).status).toBe(404);
  expect((await w.owner(`${rules}/${rule.id}`, { method: "DELETE" })).status).toBe(404);
  expect(await activity(await w.bruno(rules))).toMatchObject({ rules: [{ id: rule.id }] });
  expect((await w.bruno(`${rules}/${rule.id}`, { method: "DELETE" })).ok).toBe(true);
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
