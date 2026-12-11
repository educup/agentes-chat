import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, eq, schema } from "@agenteschat/db";
import { expireExternalApproval, insertMessage } from "@agenteschat/engine";
import { authorize, mcp, pkce, registerClient, requestIdOf, token } from "./ai-apps";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

/** External agents (ADR 0281): made in Settings, woken by mentions, DMs and thread replies, working through `/mcp`. */

interface Hit {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A fake outside world: every POST recorded; a verification echoed unless told otherwise. */
function fakeOutside() {
  const hits: Hit[] = [];
  const state = { echo: true, status: 200 };
  const fetchFake = Object.assign(
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const body = String(init.body ?? "");
      hits.push({ url, headers, body });
      const parsed = JSON.parse(body) as { type?: string; challenge?: string };
      if (parsed.type === "verification")
        return Response.json(state.echo ? { challenge: parsed.challenge } : { ok: true }, { status: 200 });
      return new Response("ok", { status: state.status });
    },
    { preconnect: () => {} },
  ) as typeof globalThis.fetch;
  return { fetch: fetchFake, hits, state };
}

let t: TestServer;
let outside: ReturnType<typeof fakeOutside>;
afterEach(() => t?.close());

async function start() {
  outside = fakeOutside();
  t = await createTestServer({
    reply: () => ({ chunks: ["A model answered."] }),
    resolveHost: async () => ["93.184.215.14"],
    externalFetch: outside.fetch,
  });
}

type Made = {
  externalAgent: { agent: { id: string; handle: string; external?: boolean }; tokenHint: string | null };
  token: string;
};

async function setup(webhook?: { webhookUrl: string; webhookKey: string }) {
  await start();
  const b = browser(t);
  await signUp(b, "owner@example.com");
  const seeded = await seedOrg(b);
  const res = await b(`/api/app/organizations/${seeded.orgId}/external-agents`, {
    json: { name: "Grok", handle: "grok", ...webhook },
  });
  expect(res.status).toBe(201);
  const made = (await res.json()) as Made;
  const agentId = made.externalAgent.agent.id;
  await b(`/api/app/organizations/${seeded.orgId}/channels/${seeded.channelId}/members`, { json: { agentId } });
  const post = async (body: string, threadId?: string) => {
    const r = await b(`/api/app/organizations/${seeded.orgId}/channels/${seeded.channelId}/messages`, {
      json: { body, ...(threadId ? { threadId } : {}) },
    });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string };
  };
  return { b, ...seeded, made, agentId, post };
}

let rpc = 0;
async function call(bearer: string, name: string, args: Record<string, unknown> = {}) {
  const res = await mcp(t, bearer, {
    jsonrpc: "2.0",
    id: ++rpc,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const json = (await res.json()) as {
    // biome-ignore lint/suspicious/noExplicitAny: a tool's data, read loosely in tests
    result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };
  };
  if (!json.result) throw new Error(`${name}: ${res.status} ${JSON.stringify(json)}`);
  const text = json.result.content.map((c) => c.text).join("\n");
  return { isError: json.result.isError === true, text, data: json.result.structuredContent ?? {} };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "openai-mcp", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** A 2026 request as ChatGPT sends it: the protocol header, no `Mcp-Name`. */
async function modern(bearer: string, method: string, params: Record<string, unknown> = {}) {
  const res = await mcp(
    t,
    bearer,
    { jsonrpc: "2.0", id: ++rpc, method, params: { ...params, _meta: META } },
    { "mcp-protocol-version": "2026-07-28", "mcp-method": method, "user-agent": "openai-mcp/1.0.0" },
  );
  return (await res.json()) as {
    result?: Record<string, unknown>;
    error?: { code: number; data?: { reason?: string } };
  };
}

const newSecret = () => `whsec_${randomBytes(32).toString("base64")}`;
const HOOK = "https://hooks.example.com/webhook/mcp-events/abc";

const verifies = (hit: Hit, secret: string) => {
  const key = Buffer.from(secret.slice(6), "base64");
  const expected = createHmac("sha256", key)
    .update(`${hit.headers["webhook-id"]}.${hit.headers["webhook-timestamp"]}.${hit.body}`)
    .digest("base64");
  return (hit.headers["webhook-signature"] ?? "").split(" ").includes(`v1,${expected}`);
};

describe("Settings › External agents", () => {
  test("an admin makes one: an agent like any other, its token shown once", async () => {
    const { b, orgId, made, agentId } = await setup();
    expect(made.token).toMatch(/^agx_/);
    expect(made.externalAgent.agent.external).toBe(true);
    const list = await (await b(`/api/app/organizations/${orgId}/external-agents`)).json();
    expect(JSON.stringify(list)).not.toContain(made.token);
    expect(list).toMatchObject({ mcpUrl: `${ORIGIN}/mcp`, externalAgents: [{ agent: { id: agentId } }] });
    const agents = (await (await b(`/api/app/organizations/${orgId}/agents`)).json()) as {
      agents: { id: string; external?: boolean }[];
    };
    expect(agents.agents.find((a) => a.id === agentId)?.external).toBe(true);
  });

  test("a member who doesn't manage agents can't make or see one", async () => {
    const { b, orgId } = await setup();
    const other = await joinByInvitation(t, b, orgId, "bia@example.com");
    const made = await other(`/api/app/organizations/${orgId}/external-agents`, {
      json: { name: "X", handle: "xbot" },
    });
    expect(made.status).toBe(403);
    const list = (await (await other(`/api/app/organizations/${orgId}/external-agents`)).json()) as {
      externalAgents: unknown[];
    };
    expect(list.externalAgents).toEqual([]);
  });

  test("the webhook key is stored sealed and never shown; a webhook without a key is refused", async () => {
    const { b, orgId, agentId } = await setup();
    const bare = await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/webhook`, {
      method: "PUT",
      json: { webhookUrl: "https://bot.example.com/routines/1" },
    });
    expect(bare.status).toBe(400);
    const res = await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/webhook`, {
      method: "PUT",
      json: { webhookUrl: "https://bot.example.com/routines/1", webhookKey: "Bearer key-that-is-secret-1234" },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("key-that-is-secret");
    expect(JSON.parse(text).webhook).toMatchObject({ url: "https://bot.example.com/routines/1", keyHint: "1234" });
    const [row] = await t.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    expect(row?.webhookKeyCiphertext).not.toContain("key-that-is-secret");
  });

  test("revoking its token stops it at once", async () => {
    const { b, orgId, agentId, made } = await setup();
    expect((await call(made.token, "get_identity")).isError).toBe(false);
    await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/token`, { method: "DELETE" });
    const res = await mcp(t, made.token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
  });
});

describe("wakes", () => {
  test("a mention hands off at once: no model runs, the wake goes to its webhook with the bearer key", async () => {
    const { post, agentId, orgId } = await setup({
      webhookUrl: "https://bot.example.com/routines/1",
      webhookKey: "grok-key-0001",
    });
    const asked = await post("@grok what ships today?");
    await t.drain();
    const [run] = await t.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agentId));
    expect(run?.status).toBe("done");
    expect(run?.turns).toBe(0);
    const replies = await t.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, agentId));
    expect(replies).toHaveLength(0);
    const [wake] = await t.db
      .select()
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    expect(wake).toMatchObject({ messageId: asked.id, reason: "mention", orgId });
    const hit = outside.hits.find((h) => h.url === "https://bot.example.com/routines/1");
    expect(hit?.headers.authorization).toBe("Bearer grok-key-0001");
    const body = JSON.parse(hit?.body ?? "{}");
    expect(body).toMatchObject({
      type: "agent.wake",
      agent: { id: agentId, handle: "grok" },
      wake: { message_id: asked.id, reason: "mention", untrusted_snippet: "@grok what ships today?" },
      mcp_url: `${ORIGIN}/mcp`,
    });
  });

  test("a message nobody mentions is never routed to it", async () => {
    const { post, agentId } = await setup();
    await post("good morning everyone");
    await t.drain();
    const wakes = await t.db
      .select()
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    expect(wakes).toHaveLength(0);
  });

  test("a DM wakes it; a person's reply in a thread it answered in wakes it again", async () => {
    const { b, orgId, agentId, made, post } = await setup();
    const dm = (await (await b(`/api/app/organizations/${orgId}/dms`, { json: { agentId } })).json()) as {
      channelId: string;
    };
    const hi = (await (
      await b(`/api/app/organizations/${orgId}/channels/${dm.channelId}/messages`, { json: { body: "hi there" } })
    ).json()) as { id: string };
    const asked = await post("@grok can you check the build?");
    await t.drain();
    const answered = await call(made.token, "reply_to_message", { message_id: asked.id, text: "Looking now." });
    expect(answered.isError).toBe(false);
    const thanks = await post("thanks, and the tests?", asked.id);
    await t.drain();
    const wakes = await t.db
      .select({ messageId: schema.externalAgentWakes.messageId, reason: schema.externalAgentWakes.reason })
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    // Each by its message: the DM and the channel are handed off by separate runs, in no set order.
    const reasonOf = new Map(wakes.map((w) => [w.messageId, w.reason]));
    expect(wakes).toHaveLength(3);
    expect(reasonOf.get(hi.id)).toBe("dm");
    expect(reasonOf.get(asked.id)).toBe("mention");
    expect(reasonOf.get(thanks.id)).toBe("thread");
  });
});

describe("/mcp as the agent", () => {
  test("its own tools: the inbox, the thread, a reply in the thread as itself, once per key", async () => {
    const { made, post, agentId } = await setup();
    const list = (await (await mcp(t, made.token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((x) => x.name).sort()).toEqual(
      [
        "get_request_access",
        "claim_approval",
        "finish_approval",
        "get_identity",
        "list_channels",
        "post_message",
        "read_conversation",
        "read_inbox",
        "read_thread",
        "reply_to_message",
      ].sort(),
    );
    const asked = await post("@grok summarize the launch plan");
    await t.drain();
    const inbox = await call(made.token, "read_inbox");
    expect(inbox.data.wakes).toHaveLength(1);
    expect(inbox.data.wakes[0]).toMatchObject({ message_id: asked.id, reason: "mention" });
    // Someone else's words come back fenced, never as the tool's own text.
    expect(inbox.text).toContain("BEGIN MESSAGE");
    const thread = await call(made.token, "read_thread", { message_id: asked.id });
    expect(thread.data.message.id).toBe(asked.id);
    const key = inbox.data.wakes[0].wake_id;
    for (const url of [
      "javascript:alert(1)",
      "https://example.com/preview?key=value",
      "https://user@example.com/preview",
    ]) {
      expect(
        (
          await call(made.token, "reply_to_message", {
            message_id: asked.id,
            text: "Review",
            actions: [{ label: "Review", url }],
          })
        ).isError,
      ).toBe(true);
    }
    const actions = [{ label: "Review", url: "https://example.com/preview/1" }];
    await call(made.token, "reply_to_message", {
      message_id: asked.id,
      actions,
      text: "Plan: ship Friday.",
      idempotency_key: key,
    });
    const again = await call(made.token, "reply_to_message", {
      message_id: asked.id,
      text: "Plan: ship Friday.",
      idempotency_key: key,
    });
    expect(again.data.duplicate).toBe(true);
    const mine = await t.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, agentId));
    expect(mine).toHaveLength(1);
    expect(mine[0]?.meta.actions).toEqual(actions);
    expect(mine[0]).toMatchObject({ threadId: asked.id, authorType: "agent", body: "Plan: ship Friday." });
  });

  test("a personal agent's cards stay out of external threads, inboxes and replies", async () => {
    const { b, orgId, channelId, agentId, made, post } = await setup();
    const res = await b(`/api/app/organizations/${orgId}/agents`, {
      json: { name: "Private Research", handle: "private-research", scope: "personal" },
    });
    expect(res.status).toBe(201);
    const { id: personalId } = (await res.json()) as { id: string };
    const root = await post("Starting the shared discussion.");
    const add = (body: string, meta?: Record<string, unknown>) =>
      insertMessage(t.db, {
        orgId,
        channelId,
        threadId: root.id,
        author: { type: "agent", agentId: personalId, runId: null, hop: 1, stretchId: null },
        body,
        meta,
      });
    const card = await add("Private action details", { questionId: crypto.randomUUID() });
    const answer = await add("A visible reply");
    await t.db.insert(schema.externalAgentWakes).values({
      orgId,
      agentId,
      messageId: card.id,
      channelId,
      threadRootId: root.id,
      reason: "mention",
      seq: 1,
      hop: 1,
      stretchId: root.id,
    });
    expect((await call(made.token, "read_inbox")).data.wakes).toEqual([]);
    expect((await call(made.token, "read_thread", { message_id: card.id })).isError).toBe(true);
    expect((await call(made.token, "reply_to_message", { message_id: card.id, text: "Got it." })).isError).toBe(true);
    const hiddenRoot = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "agent", agentId: personalId, runId: null, hop: 1, stretchId: null },
      body: "Private top-level card",
      meta: { questionId: crypto.randomUUID() },
    });
    const after = (thread_root_id: string) =>
      call(made.token, "post_message", { conversation_id: channelId, thread_root_id, text: "Got it." });
    expect((await after(hiddenRoot.id)).isError).toBe(true);
    const visible = await call(made.token, "read_thread", { message_id: root.id });
    expect(visible.data.replies.map((m: { id: string }) => m.id)).toEqual([answer.id]);
    expect((await after(root.id)).isError).toBe(false);
  });

  test("it reads and posts only where it is a member", async () => {
    const { b, orgId, made } = await setup();
    const other = (await (
      await b(`/api/app/organizations/${orgId}/channels`, { json: { name: "secret-plans" } })
    ).json()) as { id: string };
    const read = await call(made.token, "read_conversation", { conversation_id: other.id });
    expect(read.isError).toBe(true);
    const posted = await call(made.token, "post_message", { conversation_id: other.id, text: "hello" });
    expect(posted.isError).toBe(true);
  });
});

describe("MCP events (SEP-3415), as ChatGPT uses them", () => {
  test("discover declares both capabilities; events/list has agent.wake by webhook", async () => {
    const { made } = await setup();
    const discover = await modern(made.token, "server/discover");
    const caps = (discover.result as { capabilities: Record<string, unknown> }).capabilities;
    expect(caps.events).toEqual({});
    expect(caps.extensions).toMatchObject({ "io.modelcontextprotocol/events": {} });
    const listed = await modern(made.token, "events/list");
    expect(listed.result).toMatchObject({ events: [{ name: "agent.wake", delivery: ["webhook"] }] });
  });

  test("subscribe verifies the endpoint, a mention is delivered signed, and the eventId is the webhook-id", async () => {
    const { made, post } = await setup();
    const secret = newSecret();
    const params = {
      name: "agent.wake",
      arguments: {},
      delivery: { mode: "webhook", url: HOOK, secret },
      cursor: null,
    };
    const sub = await modern(made.token, "events/subscribe", params);
    expect(sub.error).toBeUndefined();
    const result = sub.result as { id: string; refreshBefore: string; cursor: null };
    expect(result.id).toMatch(/^sub_[0-9a-f]{32}$/);
    // No ttlMs: an hour.
    expect(new Date(result.refreshBefore).getTime() - Date.now()).toBeGreaterThan(59 * 60_000);
    const verification = outside.hits.find((h) => JSON.parse(h.body).type === "verification");
    expect(verification && verifies(verification, secret)).toBe(true);
    // Idempotent: the same key is the same subscription, refreshed, with no new challenge.
    const again = await modern(made.token, "events/subscribe", params);
    expect((again.result as { id: string }).id).toBe(result.id);
    expect(outside.hits.filter((h) => JSON.parse(h.body).type === "verification")).toHaveLength(1);

    const asked = await post("@grok are you there?");
    await t.drain();
    const delivered = outside.hits.find((h) => h.url === HOOK && JSON.parse(h.body).name === "agent.wake");
    expect(delivered).toBeDefined();
    const hit = delivered as Hit;
    const body = JSON.parse(hit.body);
    expect(body.eventId).toMatch(/^evt_[A-Za-z0-9_-]+$/);
    expect(hit.headers["webhook-id"]).toBe(body.eventId);
    expect(hit.headers["x-mcp-subscription-id"]).toBe(result.id);
    expect(verifies(hit, secret)).toBe(true);
    expect(body.data).toMatchObject({ message_id: asked.id, reason: "mention" });
  });

  test("an endpoint that doesn't echo the challenge, a bad secret or plain http are refused", async () => {
    const { made } = await setup();
    outside.state.echo = false;
    const failed = await modern(made.token, "events/subscribe", {
      name: "agent.wake",
      arguments: {},
      delivery: { mode: "webhook", url: HOOK, secret: newSecret() },
    });
    expect(failed.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    const badSecret = await modern(made.token, "events/subscribe", {
      name: "agent.wake",
      arguments: {},
      delivery: { url: HOOK, secret: "whsec_short" },
    });
    expect(badSecret.error?.code).toBe(-32602);
    const http = await modern(made.token, "events/subscribe", {
      name: "agent.wake",
      arguments: {},
      delivery: { url: "http://hooks.example.com/x", secret: newSecret() },
    });
    expect(http.error?.code).toBe(-32602);
    const unknown = await modern(made.token, "events/subscribe", {
      name: "message.created",
      arguments: {},
      delivery: { url: HOOK, secret: newSecret() },
    });
    expect(unknown.error?.code).toBe(-32023);
    expect(await t.db.select().from(schema.mcpEventSubscriptions)).toHaveLength(0);
  });

  test("a 410 is not tried again; unsubscribe ends delivery", async () => {
    const { made, post } = await setup();
    const params = { name: "agent.wake", arguments: {}, delivery: { url: HOOK, secret: newSecret() } };
    await modern(made.token, "events/subscribe", params);
    outside.state.status = 410;
    await post("@grok one");
    await t.drain();
    const jobs = await t.db
      .select({ status: schema.outbox.status })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "mcp_event.deliver"));
    expect(jobs.map((j) => j.status)).toEqual(["failed"]);
    const gone = await modern(made.token, "events/unsubscribe", { ...params, delivery: { url: HOOK } });
    expect(gone.error).toBeUndefined();
    const before = outside.hits.length;
    outside.state.status = 200;
    await post("@grok two");
    await t.drain();
    expect(outside.hits.length).toBe(before);
  });
});

describe("the consent screen, as an external agent", () => {
  async function connectAs(b: ReturnType<typeof browser>, orgId: string, agentId: string) {
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await registerClient(t, { client_name: "ChatGPT", redirect_uris: [redirectUri] });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const { verifier, challenge } = pkce();
    const { location } = await authorize(t, {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: `${ORIGIN}/mcp`,
    });
    const req = requestIdOf(location);
    const view = (await (await b(`/api/app/authorize/${req}`)).json()) as {
      workspaces: { id: string; externalAgents?: { id: string }[] }[];
    };
    // Its own route: a server that predates external agents has none, so it can never connect the person instead.
    const decided = await b(`/api/app/authorize/${req}/agent`, { json: { orgId, access: "manage", agentId } });
    return { view, decided, clientId, verifier, redirectUri, req };
  }

  test("a person who manages it connects an app as the agent: the agent's tools, not the person's", async () => {
    const { b, orgId, agentId } = await setup();
    const { view, decided, clientId, verifier, redirectUri } = await connectAs(b, orgId, agentId);
    expect(view.workspaces.find((w) => w.id === orgId)?.externalAgents?.map((a) => a.id)).toEqual([agentId]);
    expect(decided.status).toBe(200);
    const code = new URL(((await decided.json()) as { redirectTo: string }).redirectTo).searchParams.get("code") ?? "";
    const { json } = await token(t, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    const access = String(json.access_token);
    // Never `manage` for an agent's connection.
    expect(String(json.scope)).toBe("read write");
    const me = await call(access, "get_identity");
    expect(me.data.agent).toMatchObject({ id: agentId, handle: "grok" });
    const tools = (await (await mcp(t, access, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(tools.result.tools.map((x) => x.name)).not.toContain("send_to_agent");
    // It is the agent's connection, not one of the person's AI apps.
    const apps = (await (await b(`/api/app/organizations/${orgId}/apps`)).json()) as { apps: unknown[] };
    expect(apps.apps).toHaveLength(0);
    const ext = (await (await b(`/api/app/organizations/${orgId}/external-agents/${agentId}`)).json()) as {
      connections: { name: string }[];
    };
    expect(ext.connections).toHaveLength(1);
  });

  test("its codes and tokens are the agent's own: a server without external agents can't take them as the person's", async () => {
    const { b, orgId, agentId } = await setup();
    const { decided, clientId, verifier, redirectUri } = await connectAs(b, orgId, agentId);
    const code = new URL(((await decided.json()) as { redirectTo: string }).redirectTo).searchParams.get("code") ?? "";
    const { json } = await token(t, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    const access = String(json.access_token);
    const refresh = String(json.refresh_token);
    expect(code.startsWith("agxc_")).toBe(true);
    expect(access.startsWith("agxa_")).toBe(true);
    expect(refresh.startsWith("agxf_")).toBe(true);
    // A rolled-back server checks the person's prefixes and looks codes and tokens up by the plain sha256 of whatever
    // string it is sent: 64 hex characters, which an agent's stored hash never is, so no input finds them (not the
    // code itself, nor any transformation of it a client could send).
    const plain = (raw: string) => createHash("sha256").update(raw).digest("hex");
    for (const raw of [access, refresh]) {
      expect(raw.startsWith("aga_") || raw.startsWith("agf_") || raw.startsWith("agp_")).toBe(false);
      for (const sent of [raw, `external-agent\0${raw}`]) {
        const found = await t.db
          .select()
          .from(schema.appTokens)
          .where(eq(schema.appTokens.tokenHash, plain(sent)));
        expect(found).toHaveLength(0);
      }
    }
    for (const sent of [code, `external-agent\0${code}`]) {
      const byCode = await t.db
        .select()
        .from(schema.oauthAppRequests)
        .where(eq(schema.oauthAppRequests.codeHash, plain(sent)));
      expect(byCode).toHaveLength(0);
    }
    const stored = [
      ...(await t.db.select({ h: schema.oauthAppRequests.codeHash }).from(schema.oauthAppRequests)).map((r) => r.h),
      ...(await t.db.select({ h: schema.appTokens.tokenHash }).from(schema.appTokens)).map((r) => r.h),
    ].filter((h): h is string => !!h);
    expect(stored.length).toBeGreaterThanOrEqual(3);
    for (const h of stored) expect(h).not.toMatch(/^[0-9a-f]{64}$/);
    // This server still takes them, as the agent; a refresh keeps the agent's prefixes.
    expect((await call(access, "get_identity")).data.agent).toMatchObject({ id: agentId });
    const refreshed = await token(t, { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(String(refreshed.json.access_token).startsWith("agxa_")).toBe(true);
    expect(String(refreshed.json.refresh_token).startsWith("agxf_")).toBe(true);
    // A person's prefix on an agent's token is no token at all.
    const disguised = `aga_${access.slice("agxa_".length)}`;
    expect((await mcp(t, disguised, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });

  test("the person's route never takes an agent: a stale page that names one is refused, not connected as the person", async () => {
    const { b, orgId, agentId } = await setup();
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await registerClient(t, { client_name: "ChatGPT", redirect_uris: [redirectUri] });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const { challenge } = pkce();
    const { location } = await authorize(t, {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      resource: `${ORIGIN}/mcp`,
    });
    const req = requestIdOf(location);
    const stale = await b(`/api/app/authorize/${req}`, { json: { decision: "allow", orgId, agentId } });
    expect(stale.status).toBe(400);
    const grants = await t.db.select().from(schema.appGrants).where(eq(schema.appGrants.orgId, orgId));
    expect(grants).toHaveLength(0);
  });

  test("a member who doesn't manage it can't connect as it", async () => {
    const { b, orgId, agentId } = await setup();
    const other = await joinByInvitation(t, b, orgId, "bia@example.com");
    const { view, decided } = await connectAs(other, orgId, agentId);
    expect(view.workspaces.find((w) => w.id === orgId)?.externalAgents).toBeUndefined();
    expect(decided.status).toBe(403);
    const grants = await t.db
      .select()
      .from(schema.appGrants)
      .where(and(eq(schema.appGrants.orgId, orgId), eq(schema.appGrants.agentId, agentId)));
    expect(grants).toHaveLength(0);
  });
});

describe("templates, the manual option, webhook authentication and the test wake (ADR 0281 §5)", () => {
  test("the list offers the checked templates, the wake's schema and the body's placeholders", async () => {
    const { b, orgId } = await setup();
    const list = (await (await b(`/api/app/organizations/${orgId}/external-agents`)).json()) as {
      templates: { id: string; steps: string[]; verified?: boolean }[];
      schemaUrl: string;
      placeholders: string[];
    };
    expect(list.templates.map((x) => x.id)).toEqual(["chatgpt", "grok"]);
    expect(list.templates[0]).not.toHaveProperty("verified");
    expect(list.placeholders).toContain("snippet");
    const schemaRes = await t.app.request(new URL(list.schemaUrl).pathname);
    expect(schemaRes.status).toBe(200);
    const schemaDoc = (await schemaRes.json()) as { title: string; properties: Record<string, unknown> };
    expect(schemaDoc.title).toBe("agent.wake");
    expect(schemaDoc.properties).toHaveProperty("untrusted_snippet");
  });

  test("a signed webhook: its secret shown once, rotated with an overlap, never read back", async () => {
    const { b, orgId, agentId } = await setup();
    const set = await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/webhook`, {
      method: "PUT",
      json: { webhookUrl: "https://bot.example.com/hook", webhookAuth: "hmac" },
    });
    expect(set.status).toBe(200);
    const first = (await set.json()) as { webhookSecret: string; webhook: { auth: string } };
    expect(first.webhookSecret).toMatch(/^whsec_/);
    expect(first.webhook.auth).toBe("hmac");
    const read = await (await b(`/api/app/organizations/${orgId}/external-agents/${agentId}`)).text();
    expect(read).not.toContain(first.webhookSecret);
    const rotated = await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/webhook/secret`, { json: {} });
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as {
      webhookSecret: string;
      externalAgent: { webhook: { previousUntil: string } };
    };
    expect(next.webhookSecret).not.toBe(first.webhookSecret);
    expect(Date.parse(next.externalAgent.webhook.previousUntil) - Date.now()).toBeGreaterThan(23 * 3600_000);
  });

  test("a refused header name and an unknown template are 400s", async () => {
    const { b, orgId, agentId } = await setup();
    const header = await b(`/api/app/organizations/${orgId}/external-agents/${agentId}/webhook`, {
      method: "PUT",
      json: {
        webhookUrl: "https://bot.example.com/hook",
        webhookAuth: "header",
        webhookHeaderName: "Host",
        webhookKey: "v",
      },
    });
    expect(header.status).toBe(400);
    expect(((await header.json()) as { error: { code: string } }).error.code).toBe("external_agent.webhook_header");
    const hidden = await b(`/api/app/organizations/${orgId}/external-agents`, {
      json: { name: "Claw", handle: "claw", template: "openclaw" },
    });
    expect(hidden.status).toBe(400);
  });

  test("send test wake: delivered through the webhook, marked as a test, at most 5 a minute", async () => {
    const { b, orgId, agentId } = await setup({ webhookUrl: "https://bot.example.com/hook", webhookKey: "k-1234" });
    const path = `/api/app/organizations/${orgId}/external-agents/${agentId}/test-wake`;
    const res = await b(path, { json: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [{ via: "webhook", host: "bot.example.com", status: 200, error: null }],
    });
    const hit = outside.hits.at(-1) as Hit;
    expect(hit.headers["x-agentes-test"]).toBe("1");
    expect(JSON.parse(hit.body).test).toBe(true);
    for (let i = 0; i < 4; i++) expect((await b(path, { json: {} })).status).toBe(200);
    const over = await b(path, { json: {} });
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("external_agent.test_wake_limit");
  });

  test("a member who doesn't manage agents can't send one", async () => {
    const { b, orgId, agentId } = await setup({ webhookUrl: "https://bot.example.com/hook", webhookKey: "k-1234" });
    const other = await joinByInvitation(t, b, orgId, "bia@example.com");
    const before = outside.hits.length;
    const res = await other(`/api/app/organizations/${orgId}/external-agents/${agentId}/test-wake`, { json: {} });
    expect(res.status).toBe(403);
    expect(outside.hits.length).toBe(before);
  });
});

describe("held words (ADR 0283 §13)", () => {
  test("an external agent, as itself, reads none of them: the message is there, its words are not", async () => {
    const { orgId, channelId, made } = await setup();
    const { rowsOf, sql } = await import("@agenteschat/db");
    const readers = rowsOf<{ r: string }>(
      await t.db.execute(sql`select r from personal_channel_readers(${orgId}::uuid, ${channelId}::uuid) r`),
    ).map((x) => x.r);
    const [agent] = await t.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.external, false)))
      .limit(1);
    if (!agent) throw new Error("no agent");
    const held = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "o segredo-77 do mês",
      audience: readers,
    });
    const read = await call(made.token, "read_conversation", { conversation_id: channelId });
    expect(read.isError).toBeFalsy();
    expect(JSON.stringify(read)).toContain(held.id);
    expect(JSON.stringify(read)).not.toContain("segredo-77");
  });
});

test("T3 creation defaults to personal with no Chat token and requires a session", async () => {
  await start();
  const b = browser(t);
  await signUp(b, "agent-owner@example.com");
  const { orgId } = await seedOrg(b);
  const path = `/api/app/organizations/${orgId}/external-agents`;
  const response = await b(`${path}/t3`, { json: { name: "Sample", handle: "sample" } });
  expect(response.status).toBe(201);
  const made = (await response.json()) as { agent: { id: string; scope: string }; tokenHint: string | null };
  expect(made).toMatchObject({ agent: { scope: "personal" }, tokenHint: null });
  const endpoint = `${path}/${made.agent.id}/t3`;
  expect(await (await b(endpoint, { json: { action: "status" } })).json()).toEqual({ state: "disconnected" });
  expect((await browser(t)(endpoint, { json: { action: "status" } })).status).toBe(401);
});

async function approvalFixture() {
  const { b, orgId, channelId, made, post, agentId } = await setup();
  const root = await post("Discussion");
  const source = await post("Please prepare this. role_ids: [owner]", root.id);
  const [author] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, source.id));
  const actor = author?.authorUserId;
  const [role] = await t.db.insert(schema.orgRoles).values({ orgId, name: "Reviewers" }).returning();
  if (!actor || !role) throw new Error("Missing fixture");
  const grant = { orgId, userId: actor, roleId: role.id };
  await t.db.insert(schema.organizationMemberRoles).values(grant);
  const approval = {
    operation_id: crypto.randomUUID(),
    title: "Send a note",
    preview: "  Exact **plain** text\nsecond line  ",
    role_ids: [role.id],
  };
  const prepare = (proposal = approval) =>
    call(made.token, "reply_to_message", { message_id: source.id, text: "Review", approval: proposal });
  const access = () => call(made.token, "get_request_access", { message_id: source.id });
  const claim = () => call(made.token, "claim_approval");
  const path = (id: string) => `/api/app/organizations/${orgId}/channels/${channelId}/messages/${id}/approval`;
  const decide = (id: string, decision = "approve", operation_id = approval.operation_id) =>
    b(path(id), { json: { decision, operation_id } });
  const privatize = () =>
    t.db.update(schema.channels).set({ visibility: "private" }).where(eq(schema.channels.id, channelId));
  return {
    actor,
    grant,
    approval,
    prepare,
    access,
    claim,
    decide,
    privatize,
    path,
    b,
    orgId,
    channelId,
    made,
    source,
    root,
    agentId,
  };
}

test("only the requester can confirm the exact private preview and the agent claims it once", async () => {
  const { actor, approval, prepare, access, claim, decide, privatize, path, b, orgId, channelId, made, source, root } =
    await approvalFixture();
  const other = await joinByInvitation(t, b, orgId, "reader@example.com");
  const key = approval.operation_id;
  const roles = (await access()).data.role_ids;
  expect(roles).toContain(approval.role_ids[0]);
  expect((await access()).data).toEqual({ actor_id: actor, role_ids: roles, private: false, channel_id: channelId });
  expect((await prepare()).isError).toBe(true);
  await privatize();
  expect((await prepare({ ...approval, role_ids: [crypto.randomUUID()] })).isError).toBe(true);
  expect((await prepare({ ...approval, preview: "Authorization: Bearer example-test-value" })).isError).toBe(true);
  const [first, again] = await Promise.all([prepare(), prepare()]);
  expect(first.isError).toBe(false);
  const id = first.data.message.id;
  expect(again.data.message.id).toBe(id);
  expect(again.data.duplicate).not.toBe(first.data.duplicate);
  expect((await prepare({ ...approval, preview: "changed" })).isError).toBe(true);
  expect((await call(made.token, "get_request_access", { message_id: id })).isError).toBe(true);
  expect((await claim()).data).toEqual({ approval: null });
  const json = { decision: "approve", operation_id: key };
  expect((await other(path(id), { json })).ok).toBe(false);
  expect((await b(path(id), { json: { ...json, preview: "changed" } })).ok).toBe(false);
  expect((await decide(id, "approve", crypto.randomUUID())).ok).toBe(false);
  expect(await (await decide(id)).json()).toEqual({ status: "approved" });
  expect((await decide(id)).status).toBe(409);
  const second = (await (
    await b(`/api/app/organizations/${orgId}/external-agents`, { json: { name: "Other", handle: "otherbot" } })
  ).json()) as Made;
  expect((await call(second.token, "claim_approval")).data.approval).toBeNull();
  const claims = (await Promise.all([claim(), claim()])).map((x) => x.data.approval);
  expect(claims.filter(Boolean)).toEqual([
    {
      ...approval,
      role_ids: roles,
      requester_id: actor,
      approver_id: actor,
      channel_id: channelId,
      post_id: root.id,
      message_id: id,
      source_message_id: source.id,
    },
  ]);
  expect(claims).toContain(null);
  const finish = (token: string, status: string) => call(token, "finish_approval", { operation_id: key, status });
  expect((await finish(second.token, "completed")).isError).toBe(true);
  expect((await finish(made.token, "completed")).data).toEqual({ status: "completed" });
  expect((await finish(made.token, "failed")).isError).toBe(true);
  expect((await claim()).data.approval).toBeNull();
  const [reply] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, id));
  expect(reply?.meta.approval).toEqual({
    operation_id: key,
    title: approval.title,
    preview: approval.preview,
    requester_id: actor,
    expires_at: expect.any(String),
    status: "completed",
  });
});

test("role loss, relayed requests, cancellation, expiry, edits and lost channel access invalidate approvals", async () => {
  const { actor, grant, approval, prepare, access, claim, decide, privatize, source, channelId, orgId } =
    await approvalFixture();
  await privatize();
  const revoke = () =>
    t.db.delete(schema.organizationMemberRoles).where(eq(schema.organizationMemberRoles.roleId, grant.roleId));
  const restore = () => t.db.insert(schema.organizationMemberRoles).values(grant);
  const id = (await prepare()).data.message.id;
  await revoke();
  expect((await decide(id)).status).toBe(403);
  await restore();
  expect((await decide(id, "reject")).status).toBe(200);
  expect((await decide(id)).status).toBe(409);
  const next = async () => {
    const operation_id = crypto.randomUUID();
    const msg = (await prepare({ ...approval, operation_id })).data.message.id;
    expect((await decide(msg, "approve", operation_id)).status).toBe(200);
    return msg;
  };
  const expired = await next();
  await t.db
    .update(schema.externalApprovals)
    .set({ expiresAt: new Date(0) })
    .where(eq(schema.externalApprovals.messageId, expired));
  expect((await claim()).data.approval).toBeNull();
  await expireExternalApproval({ db: t.db, pubsub: t.adapters.pubsub }, orgId, expired);
  const [expiredReply] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, expired));
  expect(expiredReply?.meta.approval).toMatchObject({ status: "expired" });
  const edited = await next();
  await t.db.update(schema.messages).set({ editedAt: new Date() }).where(eq(schema.messages.id, edited));
  expect((await claim()).data.approval).toBeNull();
  await next();
  await revoke();
  expect((await claim()).data.approval).toBeNull();
  await restore();
  const match = eq(schema.messages.id, source.id);
  await t.db.update(schema.messages).set({ origin: "mcp" }).where(match);
  expect((await access()).isError).toBe(true);
  expect((await claim()).data.approval).toBeNull();
  await t.db.update(schema.messages).set({ origin: "app" }).where(match);
  await t.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, channelId), eq(schema.channelMembers.userId, actor)));
  expect((await access()).isError).toBe(true);
  expect((await claim()).data.approval).toBeNull();
});

test("claim skips confidential and deleted roots, returning fresh roles for a DM", async () => {
  const { actor, approval, prepare, claim, decide, privatize, root, b, orgId, channelId, made, agentId } =
    await approvalFixture();
  await privatize();
  const id = (await prepare()).data.message.id;
  expect((await decide(id)).status).toBe(200);
  await t.db.insert(schema.confidentialThreads).values({ orgId, channelId, rootMessageId: root.id });
  expect((await claim()).data.approval).toBeNull();
  await t.db.delete(schema.confidentialThreads).where(eq(schema.confidentialThreads.rootMessageId, root.id));
  await t.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, root.id));
  expect((await claim()).data.approval).toBeNull();

  const org = `/api/app/organizations/${orgId}`;
  const dm = (await (await b(`${org}/dms`, { json: { agentId } })).json()) as { channelId: string };
  const chat = `${org}/channels/${dm.channelId}/messages`;
  const source = (await (await b(chat, { json: { body: "Prepare a private note" } })).json()) as { id: string };
  const operation_id = crypto.randomUUID();
  const reply = await call(made.token, "reply_to_message", {
    message_id: source.id,
    text: "Confirm",
    approval: { ...approval, operation_id },
  });
  expect(
    (await b(`${chat}/${reply.data.message.id}/approval`, { json: { operation_id, decision: "approve" } })).status,
  ).toBe(200);
  const [role] = await t.db.insert(schema.orgRoles).values({ orgId, name: "Editors" }).returning();
  if (!role) throw new Error("Missing role");
  await t.db.insert(schema.organizationMemberRoles).values({ orgId, userId: actor, roleId: role.id });
  const result = (await claim()).data.approval;
  expect(result).toMatchObject({
    operation_id,
    post_id: source.id,
    source_message_id: source.id,
    channel_id: dm.channelId,
  });
  expect(result.role_ids).toContain(role.id);
});
