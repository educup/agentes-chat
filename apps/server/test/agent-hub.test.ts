import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq, schema } from "@agenteschat/db";
import { mcp } from "./ai-apps";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());
const tool = {
  name: "cases.read",
  title: "Read",
  description: "Read case",
  effect: "read",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const manifest = {
  version: "1",
  revision: 1,
  display_name: "Assistant",
  authorization: "chat-v1",
  delivery: { mode: "poll", events: ["agent.wake"] },
  tools: [tool],
};
async function setup(externalFetch?: typeof fetch) {
  t = await createTestServer({
    reply: () => ({ chunks: ["Hi"] }),
    resolveHost: async () => ["93.184.215.14"],
    externalFetch,
  });
  const b = browser(t);
  await signUp(b, "manager@example.com");
  const { orgId, channelId } = await seedOrg(b);
  const root = `/api/app/organizations/${orgId}`;
  const made = (await (await b(`${root}/external-agents`, { json: { name: "Helper", handle: "helper" } })).json()) as {
    token: string;
    externalAgent: { agent: { id: string } };
  };
  const agentId = made.externalAgent.agent.id;
  const hub = `${root}/agent-hub/${agentId}`;
  const admin = (action: string, json: unknown) => b(`${hub}/${action}`, { json });
  const api = (path: string, json?: unknown, token = made.token) =>
    t.app.request(`/api/external-agents/v1/me/${path}`, {
      method: json === undefined ? "GET" : path === "manifest" ? "PUT" : "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(json),
    });
  return { root, orgId, agentId, channelId, admin, b, hub, api, token: made.token };
}
test("explicit enrollment, atomic snapshots, wake-bound decisions and re-review", async () => {
  const { root, orgId, agentId, channelId, b, hub, admin, api, token } = await setup();
  expect((await api("manifest", manifest, "bad")).status).toBe(401);
  expect((await api("manifest", manifest)).status).toBe(403);
  expect((await admin("enroll", { enabled: true })).status).toBe(200);
  const accepted = { revision: 1, delivery: "poll", tools: { active: [], pending: ["cases.read"] } };
  const published = await mcp(t, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "publish_agent_manifest", arguments: { manifest } },
  });
  expect(await published.json()).toMatchObject({ result: { structuredContent: accepted } });
  expect(await (await api("manifest", manifest)).json()).toEqual(accepted);
  expect((await api("manifest", { ...manifest, display_name: "Conflict" })).status).toBe(409);
  expect((await api("manifest", { ...manifest, revision: 2, tools: [tool, tool] })).status).toBe(422);
  expect(
    (
      await api("manifest", {
        ...manifest,
        revision: 2,
        tools: [{ ...tool, inputSchema: { type: "object", $ref: "https://example.com" } }],
      })
    ).status,
  ).toBe(422);
  expect(await (await api("manifest")).json()).toMatchObject({ ...accepted, manifest });
  const channel = `${root}/channels/${channelId}`;
  await b(`${channel}/members`, { json: { agentId } });
  await b(`${channel}/messages`, { json: { body: "@helper read this case" } });
  await t.drain();
  const [wake] = await t.db
    .select()
    .from(schema.externalAgentWakes)
    .where(eq(schema.externalAgentWakes.agentId, agentId));
  if (!wake) throw new Error("No wake");
  const [source] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, wake.messageId));
  const userId = source?.authorUserId;
  const [role] = await t.db.insert(schema.orgRoles).values({ orgId, name: "Readers" }).returning();
  if (!role || !userId) throw new Error("Missing author");
  await t.db.insert(schema.organizationMemberRoles).values({ orgId, userId, roleId: role.id });
  const request = { message_id: wake.messageId, wake_id: wake.id };
  const available = async () => (await api("tools/available", request)).json();
  expect(await available()).toEqual({ tools: [] });
  const detail = (await (await b(hub)).json()) as { policyVersion: number; tools: { bindingId: string }[] };
  const bindingId = detail.tools[0]?.bindingId;
  const save = {
    policyVersion: detail.policyVersion,
    activeBindingIds: [bindingId],
    rules: [
      { bindingId, roleId: role.id, context: "channel", decision: "allow" },
      { bindingId, roleId: role.id, context: "dm", decision: "deny" },
    ],
  };
  expect((await admin("save", save)).status).toBe(200);
  expect((await admin("save", save)).status).toBe(409);
  expect(
    await (await admin("simulate", { bindingId, userId, channelId, messageId: wake.messageId })).json(),
  ).toMatchObject({ decision: "allow" });
  expect(await available()).toMatchObject({ tools: [{ binding_id: bindingId, requires_approval: false }] });
  expect((await api("tools/available", { ...request, message_id: crypto.randomUUID() })).status).toBe(404);
  const op = {
    ...request,
    operation_id: crypto.randomUUID(),
    binding_id: bindingId,
    tool: tool.name,
    revision: 1,
    arguments: {},
  };
  expect(await (await api("operations", op)).json()).toMatchObject({ state: "ready" });
  await t.db.delete(schema.organizationMemberRoles).where(eq(schema.organizationMemberRoles.roleId, role.id));
  expect(await available()).toEqual({ tools: [] });
  expect((await api(`operations/${op.operation_id}/claim`, {})).ok).toBe(false);
  expect(
    await (await api("manifest", { ...manifest, revision: 2, tools: [{ ...tool, description: "Changed" }] })).json(),
  ).toMatchObject({ tools: accepted.tools });
  expect(await (await b(hub)).json()).toMatchObject({ rules: [], tools: [{ active: false }] });
  expect((await api("manifest", { ...manifest, revision: 3, tools: [] })).status).toBe(200);
  expect(await (await b(hub)).json()).toMatchObject({ tools: [] });
  await admin("enroll", { enabled: false });
  expect((await api("manifest")).status).toBe(403);
}, 30000);

test("A2A discovery sends no credential and signed verification must echo before activation", async () => {
  let echo = false;
  let signature = "",
    body = "",
    id = "",
    time = "";
  const url = "https://bot.example.com/events";
  const fetcher = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(init?.redirect).toBe("error");
      if (String(input).endsWith("agent-card.json"))
        return Response.json({
          capabilities: {
            extensions: [
              {
                uri: "https://agentes.chat/extensions/manifest/v1",
                params: { manifest_url: "https://bot.example.com/manifest" },
              },
            ],
          },
        });
      if (String(input).endsWith("/manifest"))
        return Response.json({
          ...manifest,
          delivery: { mode: "webhook", url, events: ["agent.wake", "approval.decided"] },
        });
      body = String(init?.body);
      signature = headers.get("webhook-signature") ?? "";
      id = headers.get("webhook-id") ?? "";
      time = headers.get("webhook-timestamp") ?? "";
      return Response.json({ challenge: echo ? JSON.parse(body).challenge : "wrong" });
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  const { admin, api } = await setup(fetcher);
  await admin("enroll", { enabled: true });
  expect(
    await (await admin("discover", { url: "https://bot.example.com/.well-known/agent-card.json" })).json(),
  ).toMatchObject({ delivery: "pending_verification", proposedUrl: url });
  expect((await admin("verify", { revision: 1 })).ok).toBe(false);
  expect(await (await api("manifest")).json()).toMatchObject({ delivery: "pending_verification" });
  echo = true;
  const verified = (await (await admin("verify", { revision: 1 })).json()) as { webhookSecret: string };
  expect(verified).toMatchObject({ delivery: "verified" });
  expect(signature).toBe(
    `v1,${createHmac("sha256", Buffer.from(verified.webhookSecret.slice(6), "base64"))
      .update([id, time, body].join("."))
      .digest("base64")}`,
  );
  expect((await admin("verify", { revision: 1 })).status).toBe(409);
  expect(await (await api("manifest")).text()).not.toContain(verified.webhookSecret);
}, 30000);

test("personal enrollment is owner-only and a workspace cannot operate another tenant's installation", async () => {
  const { b, orgId, root, hub, admin } = await setup();
  const owner = await joinByInvitation(t, b, orgId, "member@example.com");
  const personal = (await (
    await owner(`${root}/external-agents`, { json: { name: "Private", handle: "private-helper", scope: "personal" } })
  ).json()) as { externalAgent: { agent: { id: string } } };
  const path = `${root}/agent-hub/${personal.externalAgent.agent.id}`;
  expect((await owner(`${path}/enroll`, { json: { enabled: true } })).status).toBe(200);
  expect((await b(path)).status).toBe(403);
  expect((await b(`${path}/enroll`, { json: { enabled: false } })).status).toBe(403);
  expect((await owner(hub)).status).toBe(403);
  expect((await admin("enroll", { enabled: true })).status).toBe(200);
  const [other] = await t.db.insert(schema.organizations).values({ name: "Other workspace" }).returning();
  if (!other) throw new Error("Missing second tenant");
  const outsider = b;
  expect((await outsider(hub.replace(orgId, other.id))).status).toBe(404);
  expect((await outsider(`${hub.replace(orgId, other.id)}/enroll`, { json: { enabled: false } })).status).toBe(404);
  expect(await (await b(hub)).json()).toMatchObject({ enabled: true });
}, 30000);
