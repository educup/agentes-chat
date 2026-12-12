import { afterEach, beforeEach, expect, test } from "bun:test";
import { verifyStandardWebhook } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
const calls: { headers: Headers; body: string }[] = [];
beforeEach(async () => {
  calls.length = 0;
  t = await createTestServer({
    resolveHost: async () => ["93.184.215.14"],
    integrationFetch: Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push({ headers: new Headers(init?.headers), body: String(init?.body) });
        return new Response(null, { status: 204 });
      },
      { preconnect: () => {} },
    ),
  });
});
afterEach(() => t.close());

async function setup() {
  const b = browser(t);
  const { user } = (await (await signUp(b, "owner@example.com")).json()) as { user: { id: string } };
  const { channelId, orgId, agentId } = await seedOrg(b);
  const org = `/api/app/organizations/${orgId}`;
  const path = `${org}/channels/${channelId}/forum`;
  const settings = (json: unknown) => b(`${path}/settings`, { method: "PUT", json });
  const patch = (id: string, json: unknown) => b(`${path}/posts/${id}`, { method: "PATCH", json });
  const posts = async () =>
    (
      (await (await b(`${path}/posts`)).json()) as {
        messages: { id: string; body: string; meta: { forum: Record<string, unknown> } }[];
      }
    ).messages;
  return { b, user, channelId, orgId, agentId, org, path, settings, patch, posts };
}

test("forum layout keeps chat history, validates templates, executes one rule pass and accepts only a reply of this post", async () => {
  const { b, user, channelId, orgId, agentId, org, path, settings, patch, posts } = await setup();
  expect(await (await b(`${path}/settings`)).json()).toMatchObject({ layout: "chat", canManage: true });
  const chat = `${org}/channels/${channelId}/messages`;
  await b(chat, { json: { body: "Earlier chat" } });
  const member = await joinByInvitation(t, b, orgId, "reader@example.com");
  expect((await member(`${path}/settings`, { method: "PUT", json: { layout: "forum" } })).status).toBe(403);
  const config = {
    layout: "forum",
    templates: [{ id: "ask", name: "Question", fields: [{ id: "details", label: "Details", required: true }] }],
    rules: [
      {
        id: "new",
        name: "Start",
        enabled: true,
        event: "created",
        conditions: { tag: "help" },
        actions: [
          { type: "priority", priority: "high" },
          { type: "assign", userId: user.id },
          { type: "ai", agentId },
        ],
      },
      {
        id: "loop",
        name: "No chain",
        enabled: true,
        event: "created",
        conditions: { priority: "high" },
        actions: [{ type: "status", status: "resolved" }],
      },
      {
        id: "reply",
        name: "Seen",
        enabled: true,
        event: "replied",
        conditions: {},
        actions: [{ type: "tag", tag: "seen" }],
      },
    ],
  };
  expect((await settings(config)).status).toBe(200);
  const create = (fields: Record<string, string>) =>
    b(`${path}/posts`, {
      json: { title: "How?", tags: ["help"], content: "Please explain", templateId: "ask", fields },
    });
  expect((await create({ details: " " })).status).toBe(400);
  expect((await create({ unknown: "value" })).status).toBe(400);
  const response = await create({ details: "Example" });
  expect(response.status).toBe(201);
  const { id, mentionedAgentIds } = (await response.json()) as { id: string; mentionedAgentIds: string[] };
  expect(mentionedAgentIds).toContain(agentId);
  const list = await posts();
  expect(list).toHaveLength(1);
  expect(list[0]?.meta.forum).toMatchObject({ status: "open", priority: "high", assigneeId: user.id });
  expect((await patch(id, { solutionId: id })).status).toBe(400);
  expect((await patch(id, { assigneeId: "unknown" })).status).toBe(400);
  expect((await patch(id, { pinned: true, status: "in_progress" })).status).toBe(200);
  const reply = await b(chat, { json: { body: "Try this", threadId: id, openThread: true } });
  const solution = (await reply.json()) as { id: string };
  expect(solution.id).toBeTruthy();
  expect(await (await patch(id, { solutionId: solution.id })).json()).toMatchObject({
    meta: { forum: { pinned: true, status: "resolved", solutionId: solution.id, tags: ["help", "seen"] } },
  });
  expect(await (await patch(id, { status: "open" })).json()).toMatchObject({ meta: { forum: { solutionId: null } } });
  expect((await settings({ layout: "chat" })).status).toBe(200);
  expect(await (await b(chat)).text()).toContain("Earlier chat");
});

test("bearer upsert, durable replies and signed pending resolution stay scoped to the originating app", async () => {
  const { b, user, channelId, org, orgId, settings, patch, posts } = await setup();
  await settings({ layout: "forum" });
  const make = async (name: string, canPost = true) =>
    (await (
      await b(`${org}/integration-apps`, {
        json: { name, color: "teal", channels: [{ channelId, canPost }], webhookUrl: "https://relay.example.com/hook" },
      })
    ).json()) as { token: string; webhookSecret: string };
  const app = await make("Relay");
  const send = (json: unknown, token = app.token, reply = false) =>
    t.app.request(`/api/v1/channels/${channelId}/forum/posts/item-1${reply ? "/replies" : ""}`, {
      method: reply ? "POST" : "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(json),
    });
  const data = {
    title: "Report",
    content: "Details",
    tags: ["issue"],
    priority: "normal",
    status: "open",
    external_url: "https://example.com/item/1",
  };
  expect((await send(data, (await make("Reader", false)).token)).status).toBe(403);
  expect((await send({ ...data, external_url: "javascript:alert(1)" })).status).toBe(400);
  const first = await send(data);
  expect(first.status).toBe(200);
  const { post_id: id } = (await first.json()) as { post_id: string };
  expect(await (await send(data)).json()).toEqual({ post_id: id, channel_id: channelId });
  await patch(id, { status: "in_progress", assigneeId: user.id, priority: "high" });
  await send(data);
  expect((await posts())[0]?.meta.forum.priority).toBe("high");
  await send({ ...data, content: "Edited" });
  expect((await posts())[0]).toMatchObject({
    body: "Edited",
    meta: { forum: { status: "in_progress", assigneeId: user.id } },
  });
  const reply = () => send({ content: "One reply", idempotency_key: "a" }, app.token, true);
  const answers = await Promise.all([reply(), reply()]);
  expect(await answers[0].json()).toEqual(await answers[1].json());
  expect(await t.db.select().from(schema.messages).where(eq(schema.messages.threadId, id))).toHaveLength(1);
  for (let i = 0; i < 2; i++)
    expect(await (await patch(id, { status: "resolved" })).json()).toMatchObject({
      meta: { forum: { status: "in_progress", resolvePending: true } },
    });
  const [role] = await t.db.insert(schema.orgRoles).values({ orgId, name: "Resolver" }).returning();
  if (!role) throw new Error("Missing role");
  await t.db.insert(schema.organizationMemberRoles).values({ orgId, userId: user.id, roleId: role.id });
  await t.drain();
  const events = calls.filter((c) => c.body.includes("forum.resolve_requested"));
  expect(events).toHaveLength(1);
  const event = events[0];
  if (!event) throw new Error("Missing callback");
  expect(verifyStandardWebhook(app.webhookSecret, event.headers, event.body)).toBe(true);
  expect(JSON.parse(event.body)).toEqual({
    type: "forum.resolve_requested",
    channel_id: channelId,
    post_id: id,
    actor_id: user.id,
    actor_role_ids: [role.id],
    external_id: "item-1",
  });
  await send({ ...data, status: "resolved" });
  expect((await posts())[0]?.meta.forum).toMatchObject({ status: "resolved", resolvePending: false });
  expect((await patch(id, { status: "open" })).status).toBe(400);
  await send(data);
  expect((await posts())[0]?.meta.forum.status).toBe("open");
  expect(await (await send(data, (await make("Another")).token)).json()).not.toMatchObject({ post_id: id });
  expect(await posts()).toHaveLength(2);
  await patch(id, { status: "resolved" });
  await t.db.insert(schema.confidentialThreads).values({ orgId, channelId, rootMessageId: id });
  await t.drain();
  expect(calls.filter((c) => c.body.includes("forum.resolve_requested"))).toHaveLength(1);
  expect((await send(data)).status).toBe(404);
  expect((await reply()).status).toBe(404);
  expect((await patch(id, { title: "Changed" })).status).toBe(404);
});

test("private forum checks membership and indexes the edited title with its channel", async () => {
  const { b, org, orgId } = await setup();
  const other = await joinByInvitation(t, b, orgId, "outside@example.com");
  const response = await b(`${org}/channels`, { json: { name: "questions", visibility: "private", layout: "forum" } });
  expect(response.status).toBe(201);
  const channel = (await response.json()) as { id: string; layout: string };
  expect(channel.layout).toBe("forum");
  const base = `${org}/channels/${channel.id}/forum`;
  const input = { title: "Initial", content: "Body" };
  const root = (await (await b(`${base}/posts`, { json: input })).json()) as { id: string };
  expect((await other(`${base}/settings`)).status).toBe(403);
  expect((await other(`${base}/posts`)).status).toBe(403);
  expect((await other(`${base}/posts`, { json: input })).status).toBe(403);
  expect((await other(`${base}/posts/${root.id}`, { method: "PATCH", json: { status: "resolved" } })).status).toBe(403);
  expect((await b(`${base}/posts/${root.id}`, { method: "PATCH", json: { title: "Revised" } })).status).toBe(200);
  await t.drain();
  const [doc] = await t.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, root.id));
  expect(doc).toMatchObject({ title: "Revised", channelIds: [channel.id], body: "Body" });
});
