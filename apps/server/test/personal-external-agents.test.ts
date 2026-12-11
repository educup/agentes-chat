import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { and, eq, schema, sql } from "@agenteschat/db";
import { authorize, mcp, pkce, registerClient, requestIdOf, token } from "./ai-apps";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

/** Personal external agents (ADR 0283 §10): a member's own, made in Settings or on the consent page, theirs alone. */

let t: TestServer;
afterEach(() => t?.close());

type Made = { externalAgent: { agent: { id: string; handle: string; scope?: string } }; token: string };

async function setup(externalFetch?: typeof fetch) {
  t = await createTestServer({
    reply: () => ({ chunks: ["A model answered."] }),
    resolveHost: async () => ["93.184.215.14"],
    ...(externalFetch ? { externalFetch } : {}),
  });
  const admin = browser(t);
  await signUp(admin, "owner@example.com");
  const { orgId } = await seedOrg(admin);
  const bia = await joinByInvitation(t, admin, orgId, "bia@example.com");
  const caio = await joinByInvitation(t, admin, orgId, "caio@example.com");
  return { admin, bia, caio, orgId };
}

const makeOne = async (b: ReturnType<typeof browser>, orgId: string, body: Record<string, unknown>) =>
  b(`/api/app/organizations/${orgId}/external-agents`, { json: body });

let rpc = 0;
async function identity(bearer: string) {
  const res = await mcp(t, bearer, {
    jsonrpc: "2.0",
    id: ++rpc,
    method: "tools/call",
    params: { name: "get_identity", arguments: {} },
  });
  const json = (await res.json()) as { result?: { structuredContent?: { agent?: Record<string, unknown> } } };
  return json.result?.structuredContent?.agent ?? null;
}

async function consent(b: ReturnType<typeof browser>) {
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
    workspaces: {
      id: string;
      externalAgents?: { id: string; personal?: boolean }[];
      newPersonalAgent?: boolean;
    }[];
  };
  const exchange = async (redirectTo: string) => {
    const code = new URL(redirectTo).searchParams.get("code") ?? "";
    const { json } = await token(t, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    return String(json.access_token);
  };
  return { req, view, exchange };
}

describe("Settings › External agents, for a member's own", () => {
  test("any member makes one for themselves, and only they see and manage it", async () => {
    const { admin, bia, caio, orgId } = await setup();
    // Without `scope` it is the workspace's: still for who manages agents.
    expect((await makeOne(bia, orgId, { name: "Grok", handle: "grok" })).status).toBe(403);
    const res = await makeOne(bia, orgId, { name: "Dot", handle: "dot", scope: "personal" });
    expect(res.status).toBe(201);
    const made = (await res.json()) as Made;
    const id = made.externalAgent.agent.id;
    expect(made.externalAgent.agent.scope).toBe("personal");
    const listOf = async (b: ReturnType<typeof browser>) =>
      (
        (await (await b(`/api/app/organizations/${orgId}/external-agents`)).json()) as {
          externalAgents: { agent: { id: string } }[];
        }
      ).externalAgents.map((x) => x.agent.id);
    expect(await listOf(bia)).toEqual([id]);
    expect(await listOf(caio)).not.toContain(id);
    expect(await listOf(admin)).not.toContain(id);
    for (const other of [admin, caio]) {
      expect((await other(`/api/app/organizations/${orgId}/external-agents/${id}`)).status).toBe(403);
      expect((await other(`/api/app/organizations/${orgId}/external-agents/${id}/token`, { json: {} })).status).toBe(
        403,
      );
    }
    const rotated = await bia(`/api/app/organizations/${orgId}/external-agents/${id}/token`, { json: {} });
    expect(rotated.status).toBe(200);
    const { token: fresh } = (await rotated.json()) as { token: string };
    expect(await identity(fresh)).toMatchObject({ id, handle: "dot" });
  });
});

describe("the consent screen, for a member's own (ADR 0283 §10)", () => {
  test("Connect as lists their own personal agents and offers a new one; nobody else's", async () => {
    const { admin, bia, orgId } = await setup();
    const made = (await (await makeOne(bia, orgId, { name: "Dot", handle: "dot", scope: "personal" })).json()) as Made;
    const id = made.externalAgent.agent.id;
    const mine = await consent(bia);
    const here = mine.view.workspaces.find((w) => w.id === orgId);
    expect(here?.externalAgents).toEqual([expect.objectContaining({ id, personal: true })]);
    expect(here?.newPersonalAgent).toBe(true);
    const theirs = await consent(admin);
    expect(theirs.view.workspaces.find((w) => w.id === orgId)?.externalAgents ?? []).not.toContainEqual(
      expect.objectContaining({ id }),
    );
    // An admin can't connect an app as someone's personal agent.
    const refused = await admin(`/api/app/authorize/${theirs.req}/agent`, { json: { orgId, agentId: id } });
    expect(refused.status).toBe(403);
    // Its owner can.
    const allowed = await bia(`/api/app/authorize/${mine.req}/agent`, { json: { orgId, agentId: id } });
    expect(allowed.status).toBe(200);
    const access = await mine.exchange(((await allowed.json()) as { redirectTo: string }).redirectTo);
    expect(await identity(access)).toMatchObject({ id, handle: "dot" });
  });

  test("+ new personal agent makes one named after the app and connects as it, in one step", async () => {
    const { bia, orgId } = await setup();
    const { req, exchange } = await consent(bia);
    // Both, or neither, is a 400.
    expect((await bia(`/api/app/authorize/${req}/agent`, { json: { orgId } })).status).toBe(400);
    const res = await bia(`/api/app/authorize/${req}/agent`, { json: { orgId, newPersonalAgent: true } });
    expect(res.status).toBe(200);
    const access = await exchange(((await res.json()) as { redirectTo: string }).redirectTo);
    const agent = await identity(access);
    expect(agent).toMatchObject({ handle: "chatgpt" });
    const [row] = await t.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.handle, "chatgpt")));
    expect(row).toMatchObject({ scope: "personal", external: true, audienceMode: "owner" });
    // No token of its own: the app connected by OAuth.
    const [ext] = await t.db
      .select()
      .from(schema.externalAgents)
      .where(eq(schema.externalAgents.agentId, row?.id as string));
    expect(ext?.tokenHash).toBeNull();
    // A second one takes the next free handle in their namespace.
    const again = await consent(bia);
    expect(
      (await bia(`/api/app/authorize/${again.req}/agent`, { json: { orgId, newPersonalAgent: true } })).status,
    ).toBe(200);
    const handles = (
      await t.db.select({ handle: schema.agents.handle }).from(schema.agents).where(eq(schema.agents.orgId, orgId))
    ).map((a) => a.handle);
    expect(handles).toContain("chatgpt-2");
  });

  test("a refused new personal agent leaves no agent and the request unused", async () => {
    const { bia, orgId } = await setup();
    for (let i = 0; i < 10; i++)
      expect((await makeOne(bia, orgId, { name: `Dot ${i}`, handle: `dot-${i}`, scope: "personal" })).status).toBe(201);
    const { req } = await consent(bia);
    const refused = await bia(`/api/app/authorize/${req}/agent`, { json: { orgId, newPersonalAgent: true } });
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("personal_agent.external_limit");
    const made = await t.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.handle, "chatgpt")));
    expect(made).toHaveLength(0);
    const [request] = await t.db.select().from(schema.oauthAppRequests).where(eq(schema.oauthAppRequests.id, req));
    expect(request?.decidedAt).toBeNull();
  });
});

/** Phase 4's parking pair of ADR 0283 §11, as written there. */
function parkingSql() {
  const adr = readFileSync(new URL("../../../docs/adr/0283-personal-agents.md", import.meta.url), "utf8");
  const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").replace(/^ {2}/gm, ""));
  const park = blocks.find((b) => b.includes("INSERT INTO personal_agent_parked_credentials"));
  const restore = blocks.find((b) => b.includes("DELETE FROM personal_agent_parked_credentials;"));
  if (!park || !restore) throw new Error("ADR 0283's parking blocks not found");
  return { park: park.trim().replace(/;$/, ""), restore: restore.trim().replace(/;$/, "") };
}

describe("a personal agent's connection while a rollback parks it (ADR 0283 §11)", () => {
  test("a refresh and a code exchange in flight wait it out, and work again once it is back", async () => {
    const { bia, orgId } = await setup();
    const made = (await (await makeOne(bia, orgId, { name: "Dot", handle: "dot", scope: "personal" })).json()) as Made;
    const agentId = made.externalAgent.agent.id;
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await registerClient(t, { client_name: "ChatGPT", redirect_uris: [redirectUri] });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const codeFor = async () => {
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
      const decided = await bia(`/api/app/authorize/${requestIdOf(location)}/agent`, { json: { orgId, agentId } });
      const code =
        new URL(((await decided.json()) as { redirectTo: string }).redirectTo).searchParams.get("code") ?? "";
      return { code, verifier };
    };
    const redeem = (c: { code: string; verifier: string }) =>
      token(t, {
        grant_type: "authorization_code",
        code: c.code,
        code_verifier: c.verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      });
    const first = await redeem(await codeFor());
    expect(first.res.status).toBe(200);
    const inFlight = await codeFor();
    const { park, restore } = parkingSql();
    await t.db.execute(sql.raw(park));
    // Parked: unavailable for now, nothing ended.
    const refreshed = await token(t, {
      grant_type: "refresh_token",
      refresh_token: String(first.json.refresh_token),
      client_id: clientId,
    });
    expect(refreshed.res.status).toBe(503);
    expect(refreshed.json.error).toBe("temporarily_unavailable");
    const exchanged = await redeem(inFlight);
    expect(exchanged.res.status).toBe(503);
    const family = await t.db
      .select({ revokedAt: schema.appTokens.revokedAt })
      .from(schema.appTokens)
      .innerJoin(schema.appGrants, eq(schema.appGrants.id, schema.appTokens.grantId))
      .where(eq(schema.appGrants.agentId, agentId));
    expect(family.length).toBeGreaterThan(0);
    expect(family.every((row) => row.revokedAt === null)).toBe(true);
    await t.db.execute(sql.raw(restore));
    // Back: the same refresh token and the same code work.
    const again = await token(t, {
      grant_type: "refresh_token",
      refresh_token: String(first.json.refresh_token),
      client_id: clientId,
    });
    expect(again.res.status).toBe(200);
    expect((await redeem(inFlight)).res.status).toBe(200);
  });

  test("a code redeems only on the connection it was decided for", async () => {
    const { bia, orgId } = await setup();
    const made = (await (await makeOne(bia, orgId, { name: "Dot", handle: "dot", scope: "personal" })).json()) as Made;
    const agentId = made.externalAgent.agent.id;
    const { req, exchange } = await consent(bia);
    const decided = await bia(`/api/app/authorize/${req}/agent`, { json: { orgId, agentId } });
    const redirectTo = ((await decided.json()) as { redirectTo: string }).redirectTo;
    // The connection changes before the code is redeemed (disconnected and made again, a parked one ended).
    await t.db
      .update(schema.appGrants)
      .set({ generation: sql`${schema.appGrants.generation} + 1` })
      .where(eq(schema.appGrants.agentId, agentId));
    expect(await exchange(redirectTo)).toBe("undefined");
  });

  test("a code replayed while parked ends nothing; replayed on the connection back, it ends what it minted", async () => {
    const { bia, orgId } = await setup();
    const made = (await (await makeOne(bia, orgId, { name: "Dot", handle: "dot", scope: "personal" })).json()) as Made;
    const agentId = made.externalAgent.agent.id;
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
    const decided = await bia(`/api/app/authorize/${requestIdOf(location)}/agent`, { json: { orgId, agentId } });
    const code = new URL(((await decided.json()) as { redirectTo: string }).redirectTo).searchParams.get("code") ?? "";
    const redeem = () =>
      token(t, {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      });
    expect((await redeem()).res.status).toBe(200);
    const family = () =>
      t.db
        .select({ revokedAt: schema.appTokens.revokedAt })
        .from(schema.appTokens)
        .innerJoin(schema.appGrants, eq(schema.appGrants.id, schema.appTokens.grantId))
        .where(eq(schema.appGrants.agentId, agentId));
    const { park, restore } = parkingSql();
    await t.db.execute(sql.raw(park));
    // Parked: the replay waits it out like any exchange; the tokens it minted are kept for the restore.
    expect((await redeem()).res.status).toBe(503);
    expect((await family()).every((row) => row.revokedAt === null)).toBe(true);
    await t.db.execute(sql.raw(restore));
    expect((await family()).every((row) => row.revokedAt === null)).toBe(true);
    // Back, the same replay is one: what the code minted goes.
    const replayed = await redeem();
    expect(replayed.res.status).toBe(400);
    expect(replayed.json.error).toBe("invalid_grant");
    expect((await family()).every((row) => row.revokedAt !== null)).toBe(true);
  });
});

describe("a personal agent's test wake and signing secret (ADR 0283 §10)", () => {
  test("only its owner sends it a test wake or rotates its signing secret; the wake carries ids only", async () => {
    const bodies: { url: string; body: string }[] = [];
    const outside = Object.assign(
      async (input: string | URL | Request, init: RequestInit = {}) => {
        bodies.push({ url: String(input instanceof Request ? input.url : input), body: String(init.body ?? "") });
        return new Response("ok");
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const { admin, bia, caio, orgId } = await setup(outside);
    const made = (await (
      await makeOne(bia, orgId, {
        name: "Dot",
        handle: "dot",
        scope: "personal",
        webhookUrl: "https://bot.example.com/hook",
        webhookAuth: "hmac",
      })
    ).json()) as Made & { webhookSecret?: string };
    expect(made.webhookSecret).toMatch(/^whsec_/);
    const agentId = made.externalAgent.agent.id;
    const base = `/api/app/organizations/${orgId}/external-agents/${agentId}`;
    // An admin and another member: neither, and nothing is sent.
    for (const other of [admin, caio]) {
      expect((await other(`${base}/webhook/secret`, { json: {} })).status).toBeGreaterThanOrEqual(403);
      expect((await other(`${base}/test-wake`, { json: {} })).status).toBeGreaterThanOrEqual(403);
    }
    expect(bodies).toHaveLength(0);
    const rotated = await bia(`${base}/webhook/secret`, { json: {} });
    expect(rotated.status).toBe(200);
    expect(((await rotated.json()) as { webhookSecret?: string }).webhookSecret).toMatch(/^whsec_/);
    const tested = await bia(`${base}/test-wake`, { json: {} });
    expect(tested.status).toBe(200);
    expect(await tested.json()).toEqual({
      results: [{ via: "webhook", host: "bot.example.com", status: 200, error: null }],
    });
    const sent = JSON.parse(bodies.at(-1)?.body ?? "{}") as { agent: unknown; wake: Record<string, unknown> };
    expect(sent.agent).toEqual({ id: agentId });
    expect(sent.wake.test).toBe(true);
    expect(sent.wake.untrusted_snippet).toBeUndefined();
  });
});
