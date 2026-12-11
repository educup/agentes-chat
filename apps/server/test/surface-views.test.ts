import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  approvalViewLinks,
  DESKTOP_SCOPE,
  grantScopes,
  openLinkToken,
  SEND_VIEW_LINK_TOOL,
  SURFACE_PLAN_JOB,
  SURFACE_PREFIX,
  setBillingHold,
  setSurface,
  sha256,
  surfaceFromConfig,
} from "@agenteschat/engine";
import type { ModelRequest } from "@agenteschat/providers";
import { createLogger } from "../src/logger";
import { type OperatorDeps, operatorFetch } from "../src/operator/app";
import { VIEW_PROTOCOL, viewSocketSecret } from "../src/realtime/streams";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  listen,
  ORIGIN,
  pairComputer,
  seedOrg,
  signUp,
  type TestServer,
  upgradeStatus,
} from "./harness";

const BRIDGE = "bridge-test-token-".padEnd(48, "y");
const SENDER = "sender-6006";

/** The right hand asks for the view the person's words name. */
const reply = (req: ModelRequest) => {
  // An endpoint's model that doesn't answer: its test fails.
  if (req.model.includes("broken")) throw new Error("connection refused");
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("tool_result")) return { chunks: ["Aqui está."] };
  const view = last.includes("mostra a tela")
    ? { view: "screen", agent: "@dev" }
    : last.includes("mostra a tarefa")
      ? { view: "task", task: 1 }
      : last.includes("mostra o quadro")
        ? { view: "board" }
        : last.includes("mostra o plano")
          ? { view: "plan" }
          : last.includes("guarda a chave")
            ? { view: "secret", secret: { kind: "key", title: "Stripe", keyName: "STRIPE_TEST_KEY" } }
            : null;
  if (last.includes("conecta um plano pro dev")) {
    const input = { what: "claude", agents: ["dev"], why: "Para pensar." };
    return { chunks: [], toolUses: [{ name: "offer_connect_ai", input }] };
  }
  if (last.includes("conecta uma ia")) {
    const input = { what: "api_key", provider: "openai", why: "Para pensar." };
    return { chunks: [], toolUses: [{ name: "offer_connect_ai", input }] };
  }
  if (last.includes("conecta o linear")) {
    return { chunks: [], toolUses: [{ name: "offer_connect_app", input: { app: "Linear", why: "Para as tarefas." } }] };
  }
  return view ? { chunks: [], toolUses: [{ name: SEND_VIEW_LINK_TOOL, input: view }] } : { chunks: ["ok"] };
};

let t: TestServer;
let server: ReturnType<typeof listen>;
let owner: Browser;
let org: Awaited<ReturnType<typeof seedOrg>>;
let inbound = 0;

beforeAll(async () => {
  t = await createTestServer({
    env: {
      SURFACE_BRIDGE_TOKEN: BRIDGE,
      SURFACE_NAME: "Example Chat",
      SURFACE_OPEN_URL: "https://chat.example.com/open?text={text}",
      ALLOW_SIGNUP: "true",
    },
    reply,
    resolveHost: async (host) => (host === "inside.example" ? ["10.0.0.7"] : ["93.184.216.34"]),
  });
  server = listen(t);
  setSurface(surfaceFromConfig(t.config));
  owner = browser(t);
  await signUp(owner, "ana@example.com");
  org = await seedOrg(owner);
  await linkSender(owner, SENDER);
});
afterAll(async () => {
  await Promise.race([server.stop(true), Bun.sleep(500)]);
  await t.close();
});
beforeEach(() => setSurface(surfaceFromConfig(t.config)));
afterEach(() => setSurface(null));

async function bridge(path: string, init: { json?: unknown; form?: Record<string, string> } = {}) {
  const deps: OperatorDeps = {
    db: t.db,
    config: t.config,
    version: "test",
    log: createLogger("error"),
    surface: t.services,
  };
  const fetch = operatorFetch(deps);
  if (!fetch) throw new Error("no listener");
  const form = new FormData();
  for (const [key, value] of Object.entries(init.form ?? {})) form.append(key, value);
  return fetch(
    new Request(`http://127.0.0.1${SURFACE_PREFIX}${path}`, {
      method: init.json !== undefined || init.form ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${BRIDGE}`,
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : init.form ? form : undefined,
    }),
  );
}

async function linkSender(b: Browser, externalId: string) {
  const minted = await b(`/api/app/organizations/${org.orgId}/surface-link/code`, { json: {} });
  const { code } = (await minted.json()) as { code: string };
  const claimed = await bridge("/links/claim", {
    json: { externalId, display: "+1 555 0100", profileName: null, code },
  });
  const { linkId } = (await claimed.json()) as { linkId: string };
  const confirmed = await b(`/api/app/me/surface-links/${linkId}/confirm`, { json: {} });
  if (confirmed.status !== 200) throw new Error(`confirm failed: ${confirmed.status}`);
  // The "linked" notice is not under test here.
  await t.db.delete(schema.surfaceDeliveries);
  return linkId;
}

type Listed = { id: string; text: string; views?: { kind: string; title: string; url: string }[] };

/** What a message from the surface brings back: the deliveries of its turn, each closed as sent. */
async function ask(text: string, externalId = SENDER): Promise<Listed[]> {
  const posted = await bridge("/messages", { form: { externalId, inboundId: `in-${++inbound}`, text } });
  if (posted.status !== 201) throw new Error(`post failed: ${posted.status} ${await posted.text()}`);
  await t.drain();
  const { deliveries } = (await (await bridge("/deliveries")).json()) as { deliveries: Listed[] };
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
  return deliveries;
}

const tokenOf = (url: string | undefined) => url?.split("#t=")[1] ?? "";
/** A page with no session of its own: our Origin, and its secret once it has one. */
const page = (path: string, init: { json?: unknown; session?: string; origin?: string | null; ip?: string } = {}) =>
  t.app.request(`/api/app/view${path}`, {
    method: init.json !== undefined ? "POST" : "GET",
    headers: {
      ...(init.origin === null ? {} : { origin: init.origin ?? ORIGIN }),
      ...(init.ip ? { "x-forwarded-for": init.ip } : {}),
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.session ? { authorization: `Bearer ${init.session}` } : {}),
    },
    body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
  });
const codeOf = async (res: Response) => [res.status, ((await res.json()) as { error?: { code?: string } }).error?.code];

/** A link for `text`, opened: the page's session, and the link's token. */
async function opened(text: string, externalId = SENDER) {
  const [delivery] = await ask(text, externalId);
  const token = tokenOf(delivery?.views?.[0]?.url);
  const res = await page("/open", { json: { token } });
  if (res.status !== 200) throw new Error(`open failed: ${res.status} ${await res.text()}`);
  return { ...((await res.json()) as { session: string; view: Record<string, unknown> }), token };
}

test("a reply the right hand sent a page with carries `views`; any other has no such field", async () => {
  const [plain] = await ask("oi");
  expect(plain?.text).toBe("ok");
  expect(plain && "views" in plain).toBe(false);
  const [delivery] = await ask("mostra o quadro");
  expect(delivery?.text).toBe("Aqui está.");
  expect(delivery?.views?.map((v) => [v.kind, v.title])).toEqual([["board", "Tarefas"]]);
  expect(delivery?.views?.[0]?.url).toMatch(/^http:\/\/localhost:3000\/v\/board#t=[A-Za-z0-9_-]{40,}$/);
});

test("the token is traded by a post from our own page, again while it lasts: no cookie, nothing kept, and a plain fetch opens nothing", async () => {
  const [delivery] = await ask("mostra o quadro");
  const token = tokenOf(delivery?.views?.[0]?.url);
  // What a preview robot does: it fetches the address, which never holds what follows the `#`.
  await t.app.request("/v");
  expect((await page("/open")).status).toBe(404);
  expect(await codeOf(await page("/open", { json: { token }, origin: "https://elsewhere.example.com" }))).toEqual([
    403,
    "bad_origin",
  ]);
  // The link is still there to open, kept by its hash alone.
  expect(
    await t.db
      .select()
      .from(schema.verifications)
      .where(eq(schema.verifications.identifier, `surface-view:${sha256(token)}`)),
  ).toHaveLength(1);

  const res = await page("/open", { json: { token } });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.getSetCookie()).toEqual([]);
  const { session, view } = (await res.json()) as { session: string; view: Record<string, unknown> };
  expect(view).toMatchObject({
    kind: "board",
    orgName: "Acme",
    title: "Tarefas",
    locale: "pt-BR",
    surface: "Example Chat",
  });
  expect(session).not.toBe(token);

  // A board's link opens again, with no sign-in and no cookie, each time a page of its own.
  const again = await page("/open", { json: { token } });
  expect(again.status).toBe(200);
  expect(again.headers.getSetCookie()).toEqual([]);
  expect(((await again.json()) as { session: string }).session).not.toBe(session);
  expect((await page("/me", { session })).status).toBe(200);
  expect(await codeOf(await page("/open", { json: { token: "x".repeat(43) } }))).toEqual([404, "view.gone"]);
});

test("every read is the page's secret's: none without it, none with a session cookie, none with the link's token", async () => {
  const [delivery] = await ask("mostra o quadro");
  const token = tokenOf(delivery?.views?.[0]?.url);
  const { session } = (await (await page("/open", { json: { token } })).json()) as { session: string };
  expect((await page("/me", { session })).status).toBe(200);
  expect(await codeOf(await page("/me"))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/me", { session: token }))).toEqual([404, "view.gone"]);
  // Signed in to the app in the same browser: the cookie opens no page.
  expect(await codeOf(await owner("/api/app/view/board"))).toEqual([404, "view.gone"]);
});

test("the board and its tasks read as the person; a board's page shows no screen", async () => {
  const made = await owner(`/api/app/organizations/${org.orgId}/issues`, { json: { title: "Relatório de vendas" } });
  const task = (await made.json()) as { id: string; number: number };
  const { session } = await opened("mostra o quadro");
  const board = (await (await page("/board", { session })).json()) as { tasks: { id: string; title: string }[] };
  expect(board.tasks.map((x) => x.title)).toContain("Relatório de vendas");
  const one = (await (await page(`/tasks/${task.id}`, { session })).json()) as Record<string, unknown>;
  expect(one).toMatchObject({ id: task.id, title: "Relatório de vendas", status: "todo", files: [], messages: [] });
  // Nothing of the app's own task leaves that the page doesn't draw.
  expect(Object.keys(one)).not.toContain("audience");
  expect(await codeOf(await page(`/tasks/${crypto.randomUUID()}`, { session }))).toEqual([404, "not_found"]);
  expect(await codeOf(await page("/screen", { session }))).toEqual([403, "view.not_allowed"]);
  expect(await codeOf(await page("/screen/takeover", { session, json: {} }))).toEqual([403, "view.not_allowed"]);
});

test("a person who left the workspace gets the expired answer on the page's next read, and from the link again", async () => {
  const bea = await joinByInvitation(t, owner, org.orgId, "bea@example.com", { role: "member" });
  await linkSender(bea, "sender-bea");
  const { session, token } = await opened("mostra o quadro", "sender-bea");
  expect((await page("/board", { session })).status).toBe(200);
  const [member] = await t.db.select().from(schema.users).where(eq(schema.users.email, "bea@example.com"));
  await t.db
    .delete(schema.organizationMembers)
    .where(
      and(eq(schema.organizationMembers.orgId, org.orgId), eq(schema.organizationMembers.userId, member?.id ?? "")),
    );
  expect(await codeOf(await page("/board", { session }))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/me", { session }))).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/open", { json: { token } }))).toEqual([404, "view.gone"]);
});

test("taking control from the page is the app's own take over, with its checks, and the page then closes sooner", async () => {
  const api = (path: string, init?: Parameters<Browser>[1]) =>
    owner(`/api/app/organizations/${org.orgId}${path}`, init);
  const machine = await pairComputer(t, api, { os: "linux", arch: "x64", hostname: "box", version: "0.1.0" });
  await t.db.update(schema.agents).set({ machineId: machine.machineId }).where(eq(schema.agents.id, org.agentId));
  await grantScopes(t.db, org.orgId, org.agentId, [{ connectionId: null, scope: DESKTOP_SCOPE }]);
  const { session, view } = await opened("mostra a tela");
  expect(view).toMatchObject({ kind: "screen", agentId: org.agentId, agentName: "Dev", control: false });

  // What the page reads of the screen is what the app's own route answers the same person.
  const mine = (await (await api(`/agents/${org.agentId}/desktop`)).json()) as Record<string, unknown>;
  const seen = (await (await page("/screen", { session })).json()) as { me: string; status: Record<string, unknown> };
  expect(seen.status).toEqual(mine);

  // While the agent may not use its screen, the app refuses the take over, and so does the page, with the same answer.
  const scope = and(eq(schema.agentScopes.agentId, org.agentId), eq(schema.agentScopes.scope, DESKTOP_SCOPE));
  await t.db.delete(schema.agentScopes).where(scope);
  const refusedInApp = await codeOf(await api(`/agents/${org.agentId}/desktop/takeover`, { json: {} }));
  expect(refusedInApp[0]).toBe(403);
  expect(await codeOf(await page("/screen/takeover", { session, json: {} }))).toEqual(refusedInApp);
  expect((await (await page("/me", { session })).json()) as { control: boolean }).toMatchObject({ control: false });
  await grantScopes(t.db, org.orgId, org.agentId, [{ connectionId: null, scope: DESKTOP_SCOPE }]);

  const taken = (await (await page("/screen/takeover", { session, json: {} })).json()) as {
    handoff: { id: string; screen: string; kind: string; status: string; controllerUserId: string };
    view: { control: boolean; expiresAt: string };
  };
  expect(taken.handoff).toMatchObject({
    screen: "desktop",
    kind: "takeover",
    status: "active",
    controllerUserId: seen.me,
  });
  expect(taken.view.control).toBe(true);
  expect(Date.parse(taken.view.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  // The app sees the same handoff: one row, made by the same code.
  const inApp = (await (await api(`/agents/${org.agentId}/desktop/handoff`)).json()) as { handoff: { id: string } };
  expect(inApp.handoff.id).toBe(taken.handoff.id);

  const back = (await (await page("/screen/done", { session, json: {} })).json()) as { handoff: { status: string } };
  expect(back.handoff.status).toBe("done");
  expect(await (await api(`/agents/${org.agentId}/desktop/handoff`)).json()).toEqual({ handoff: null });
  expect(await (await page("/screen/done", { session, json: {} })).json()).toEqual({ handoff: null });
});

test("the screen's socket opens with the page's secret for its own agent alone, and control only once taken", async () => {
  const { session } = await opened("mostra a tela");
  const board = await opened("mostra o quadro");
  const url = (agentId: string, mode: string, path = "desktop") =>
    `ws://127.0.0.1:${server.port}/api/${path}?orgId=${org.orgId}&agentId=${agentId}&mode=${mode}&cols=80&rows=24`;
  const as = (secret: string, origin = ORIGIN) => ({ origin, "sec-websocket-protocol": `${VIEW_PROTOCOL}, ${secret}` });

  expect(viewSocketSecret(new Headers(as(session)))).toBe(session);
  expect(viewSocketSecret(new Headers({ "sec-websocket-protocol": session }))).toBeNull();
  // No session and no secret: the app's own answer.
  expect(await upgradeStatus(url(org.agentId, "watch"), { origin: ORIGIN })).toBe(401);
  expect(await upgradeStatus(url(org.agentId, "watch"), as("x".repeat(43)))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "watch"), as(board.session))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "watch"), as(session, "https://elsewhere.example.com"))).toBe(403);
  expect(await upgradeStatus(url(crypto.randomUUID(), "watch"), as(session))).toBe(403);
  // Never a shell, and no control before the person took it on the page.
  expect(await upgradeStatus(url(org.agentId, "watch", "terminal"), as(session))).toBe(403);
  expect(await upgradeStatus(url(org.agentId, "control"), as(session))).toBe(403);

  const socket = new WebSocket(url(org.agentId, "watch"), {
    headers: { origin: ORIGIN },
    protocols: [VIEW_PROTOCOL, session],
  } as unknown as string[]);
  const openedAs = await new Promise<string>((resolve, reject) => {
    socket.onopen = () => resolve(socket.protocol);
    socket.onerror = () => reject(new Error("the socket didn't open"));
  });
  expect(openedAs).toBe(VIEW_PROTOCOL);
  socket.close();

  await page("/screen/takeover", { session, json: {} });
  expect(await upgradeStatus(url(org.agentId, "control"), as(session))).not.toBe(403);
  await page("/screen/done", { session, json: {} });
});

test("the right hand never sends a plan view: only a billing hold makes one", async () => {
  const [delivery] = await ask("mostra o plano");
  expect(delivery?.text).toBe("Aqui está.");
  expect(delivery && "views" in delivery).toBe(false);
});

test("on a billing hold the chat's card carries the plan view with plans=true, and its page opens the billing service back to /v", async () => {
  const SECRET = "b".repeat(32);
  const config = t.config as { BILLING_URL?: string; BILLING_LINK_SECRET?: string };
  Object.assign(config, { BILLING_URL: "https://billing.example.com", BILLING_LINK_SECRET: SECRET });
  const standing = { db: t.db, pubsub: t.adapters.pubsub };
  const board = await opened("mostra o quadro");
  try {
    await setBillingHold(standing, org.orgId, "payment");
    const posted = await bridge("/messages", {
      form: { externalId: SENDER, inboundId: `in-${++inbound}`, text: "oi" },
    });
    expect(posted.status).toBe(201);
    await t.drain();
    type Card = Listed & { planHold: boolean };
    // A service that doesn't ask for plans gets the card with no view of a kind it can't read.
    const old = (await (await bridge("/deliveries")).json()) as { deliveries: Card[] };
    expect(old.deliveries.map((d) => [d.planHold, d.text, d.views])).toEqual([
      [true, "Guardei sua mensagem. Escolha um plano para Acme e eu respondo aqui mesmo.", undefined],
    ]);
    const { deliveries } = (await (await bridge("/deliveries?plans=true")).json()) as { deliveries: Card[] };
    const [card] = deliveries;
    expect(card?.views?.map((v) => [v.kind, v.title])).toEqual([["plan", "Plano de Acme"]]);
    await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });

    const res = await page("/open", { json: { token: tokenOf(card?.views?.[0]?.url) } });
    const { session, view } = (await res.json()) as { session: string; view: Record<string, unknown> };
    expect(view).toMatchObject({ kind: "plan", title: "Plano de Acme", orgName: "Acme", agentId: null, taskId: null });
    expect(card?.views?.[0]?.url).toMatch(/\/v\/plan#t=/);
    // It opens again while it lasts, 48 hours: a reload, another tab, another phone.
    expect(Date.parse(String(view.expiresAt)) - Date.now()).toBeGreaterThan(47 * 60 * 60_000);
    expect((await page("/open", { json: { token: tokenOf(card?.views?.[0]?.url) } })).status).toBe(200);
    expect(await (await page("/plan", { session })).json()).toEqual({
      orgName: "Acme",
      held: true,
      surface: "Example Chat",
      backUrl: "https://chat.example.com/open?text=",
    });
    expect(await codeOf(await page("/screen", { session }))).toEqual([403, "view.not_allowed"]);

    const link = (await (await page("/billing-link", { session, json: {} })).json()) as { url: string };
    expect(link.url).toMatch(/^https:\/\/billing\.example\.com\/link\?t=v2\./);
    expect(openLinkToken(SECRET, new URL(link.url).searchParams.get("t") ?? "")).toMatchObject({
      orgId: org.orgId,
      from: "surface",
      return: "/v",
    });
    // A board's page gets no billing link, and a server with no billing service none at all.
    expect(await codeOf(await page("/billing-link", { session: board.session, json: {} }))).toEqual([
      403,
      "view.not_allowed",
    ]);
    config.BILLING_URL = undefined;
    expect(await codeOf(await page("/billing-link", { session, json: {} }))).toEqual([404, "billing.off"]);
    config.BILLING_URL = "https://billing.example.com";

    // Paid: the page sees it, and mints no other link.
    await setBillingHold(standing, org.orgId, null);
    expect(await (await page("/plan", { session })).json()).toMatchObject({ held: false });
    expect(await codeOf(await page("/billing-link", { session, json: {} }))).toEqual([409, "billing.not_held"]);
  } finally {
    Object.assign(config, { BILLING_URL: undefined, BILLING_LINK_SECRET: undefined });
    await setBillingHold(standing, org.orgId, null);
    // The lift's "plan started" line is queued seconds ahead: run it now, or a later test's turn lists it first.
    await t.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(schema.outbox.kind, SURFACE_PLAN_JOB));
    await t.drain();
    await t.db.delete(schema.surfaceDeliveries);
  }
});

test("the app's OpenAPI document names the page's routes, each behind the page's secret but the trade", async () => {
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as {
    paths: Record<string, Record<string, { security?: unknown[] }>>;
    components: { securitySchemes: Record<string, unknown> };
  };
  const paths = Object.keys(doc.paths).filter((p) => p.startsWith("/app/view/"));
  expect(paths.sort()).toEqual([
    "/app/view/approval",
    "/app/view/approval/decide",
    "/app/view/billing-link",
    "/app/view/board",
    "/app/view/connect",
    "/app/view/connect-ai",
    "/app/view/connect-ai/endpoint-models",
    "/app/view/connect-ai/key",
    "/app/view/connect-ai/sign-in",
    "/app/view/connect-ai/sign-in/code",
    "/app/view/connect-ai/use",
    "/app/view/connect/complete",
    "/app/view/connect/database",
    "/app/view/connect/start",
    "/app/view/me",
    "/app/view/open",
    "/app/view/plan",
    "/app/view/screen",
    "/app/view/screen/done",
    "/app/view/screen/takeover",
    "/app/view/secret",
    "/app/view/secret/answer",
    "/app/view/secret/decline",
    "/app/view/secret/vault",
    "/app/view/tasks/{taskId}",
  ]);
  expect(doc.components.securitySchemes.viewSession).toMatchObject({ type: "http", scheme: "bearer" });
  for (const path of paths) {
    const [operation] = Object.values(doc.paths[path] ?? {});
    expect([path, operation?.security]).toEqual([path, path.endsWith("/open") ? undefined : [{ viewSession: [] }]]);
  }
});

test("a secret's page: listed only with secrets=true, saved once to the Vault, and the value in no answer or error", async () => {
  const VALUE = "sk_test_FAKE_view_value_0123456789";
  const posted = await bridge("/messages", {
    form: { externalId: SENDER, inboundId: `in-${++inbound}`, text: "guarda a chave" },
  });
  expect(posted.status).toBe(201);
  await t.drain();
  const older = (await (await bridge("/deliveries")).json()) as { deliveries: Listed[] };
  expect(older.deliveries[0] && "views" in older.deliveries[0]).toBe(false);
  const { deliveries } = (await (await bridge("/deliveries?secrets=true")).json()) as { deliveries: Listed[] };
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
  expect(deliveries[0]?.views?.map((v) => [v.kind, v.title])).toEqual([["secret", "Digite Stripe em sigilo"]]);
  const res = await page("/open", { json: { token: tokenOf(deliveries[0]?.views?.[0]?.url) } });
  const { session, view } = (await res.json()) as { session: string; view: { kind: string; closesInMs: number } };
  expect(view.kind).toBe("secret");
  // Until it is saved, or 48 hours.
  expect(view.closesInMs).toBeGreaterThan(47 * 60 * 60_000);

  const read = (await (await page("/secret", { session })).json()) as Record<string, unknown>;
  expect(read).toMatchObject({
    draft: { kind: "key", title: "Stripe", keyName: "STRIPE_TEST_KEY", scope: "personal", canTeam: true },
    request: null,
    surface: "Example Chat",
  });
  // Another page's reads and sends are refused here, and this page's on another.
  expect(await codeOf(await page("/plan", { session }))).toEqual([403, "view.not_allowed"]);
  expect(await codeOf(await page("/screen", { session }))).toEqual([403, "view.not_allowed"]);
  const box = { v: 1, epk: "e", iv: "i", ct: "c" };
  expect(await codeOf(await page("/secret/answer", { session, json: { box } }))).toEqual([403, "view.not_allowed"]);
  const board = await opened("mostra o quadro");
  expect(await codeOf(await page("/secret", { session: board.session }))).toEqual([403, "view.not_allowed"]);
  expect(await codeOf(await page("/secret/vault", { session: board.session, json: { value: VALUE } }))).toEqual([
    403,
    "view.not_allowed",
  ]);

  // Refused, the page stays open, and the refusal never repeats what was typed.
  const tooLong = await page("/secret/vault", { session, json: { value: `${VALUE}x`.repeat(1000) } });
  expect(tooLong.status).toBe(400);
  expect(await tooLong.text()).not.toContain(VALUE);

  const saved = await page("/secret/vault", { session, json: { value: VALUE } });
  expect(saved.status).toBe(200);
  const body = await saved.text();
  expect(JSON.parse(body)).toEqual({ title: "Stripe", keyHint: "6789" });
  expect(body).not.toContain(VALUE);
  const again = await page("/secret/vault", { session, json: { value: VALUE } });
  expect(await codeOf(again)).toEqual([404, "view.gone"]);

  const [item] = await t.db.select().from(schema.vaultItems).where(eq(schema.vaultItems.keyName, "STRIPE_TEST_KEY"));
  expect(item?.title).toBe("Stripe");
  const stored = JSON.stringify(
    await Promise.all(
      [
        schema.messages,
        schema.agentRunSteps,
        schema.surfaceDeliveries,
        schema.outbox,
        schema.auditLog,
        schema.verifications,
      ].map((table) => t.db.select().from(table)),
    ),
  );
  expect(stored).not.toContain(VALUE);
  // The right hand says it is saved, where the person is.
  const { deliveries: after } = (await (await bridge("/deliveries?secrets=true")).json()) as { deliveries: Listed[] };
  expect(after.map((d) => d.text)).toContain("Salvei Stripe no Cofre. O valor não passou por esta conversa.");
  await bridge("/deliveries/taken", { json: { sent: after.map((d) => d.id), unsent: [] } });
});

test("a pasted key: the bridge's answer says it was taken out, and leaves the field out when none was", async () => {
  const key = ["sk", "proj", "4fG7hJ2kL9mN1pQ5rS8tU3vW6xY0zA2bC4dE7fG9hJ1kL3mN5pQ"].join("-");
  const hidden = await bridge("/messages", { form: { externalId: SENDER, inboundId: `in-${++inbound}`, text: key } });
  expect(((await hidden.json()) as { keyHidden?: boolean }).keyHidden).toBe(true);
  const plain = await bridge("/messages", { form: { externalId: SENDER, inboundId: `in-${++inbound}`, text: "oi" } });
  expect("keyHidden" in ((await plain.json()) as object)).toBe(false);
  await t.drain();
  await t.db.delete(schema.surfaceDeliveries);
});

/** A surface turn's deliveries listed as a service that shows the connect and approval pages, each closed as sent. */
async function askPages(text: string, externalId = SENDER): Promise<Listed[]> {
  const posted = await bridge("/messages", { form: { externalId, inboundId: `in-${++inbound}`, text } });
  if (posted.status !== 201) throw new Error(`post failed: ${posted.status} ${await posted.text()}`);
  await t.drain();
  const older = (await (await bridge("/deliveries")).json()) as { deliveries: Listed[] };
  expect(older.deliveries.every((d) => !("views" in d))).toBe(true);
  const { deliveries } = (await (await bridge("/deliveries?pages=true")).json()) as { deliveries: Listed[] };
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
  // A line an earlier test's page posted can reach the list only now, on a slow runner: the answer is the one with pages.
  return deliveries.filter((d) => d.views);
}

test("a connect_ai page: listed only with pages=true, its key checked and kept, never in an answer or a row", async () => {
  const KEY = `sk-proj-${"FAKEFAKE".repeat(6)}`;
  const [delivery] = await askPages("conecta uma ia");
  expect(delivery?.views?.map((v) => [v.kind, v.title])).toEqual([["connect_ai", "Conectar uma IA"]]);
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  expect(await (await page("/connect-ai", { session })).json()).toMatchObject({
    what: "api_key",
    provider: "openai",
    canKey: true,
    // The computer an earlier test paired: where a plan signs in, as "Contas de IA" lists it.
    computer: { name: "MacBook", os: "linux", machineId: expect.any(String), brains: expect.any(Object) },
    surface: "Example Chat",
  });
  expect(await codeOf(await page("/secret", { session }))).toEqual([403, "view.not_allowed"]);
  // Opened again on another phone: a page of its own, which ends with the first one's key.
  const second = (await (await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } })).json()) as {
    session: string;
  };
  expect(await codeOf(await page("/connect", { session }))).toEqual([403, "view.not_allowed"]);

  // Both phones save at once, each its own key: one is kept, the other's page ends with nothing saved.
  const OTHER = `sk-proj-${"FAKEOTHR".repeat(6)}`;
  const [saved, lost] = await Promise.all([
    page("/connect-ai/key", { session, json: { provider: "openai", apiKey: KEY } }),
    page("/connect-ai/key", { session: second.session, json: { provider: "openai", apiKey: OTHER } }),
  ]);
  const body = await saved.text();
  expect(saved.status).toBe(200);
  expect(JSON.parse(body)).toMatchObject({ provider: "openai", label: "OpenAI", keyHint: KEY.slice(-4) });
  expect(body).not.toContain(KEY);
  expect(await codeOf(lost)).toEqual([404, "view.gone"]);
  expect(await codeOf(await page("/connect-ai/key", { session, json: { provider: "openai", apiKey: KEY } }))).toEqual([
    404,
    "view.gone",
  ]);
  expect(await codeOf(await page("/connect-ai", { session: second.session }))).toEqual([404, "view.gone"]);
  // The link says it was done, not that it ran out.
  expect(await codeOf(await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } }))).toEqual([
    409,
    "view.done",
  ]);
  const credentials = await t.db
    .select()
    .from(schema.providerCredentials)
    .where(and(eq(schema.providerCredentials.orgId, org.orgId), eq(schema.providerCredentials.provider, "openai")));
  expect(credentials.map((c) => c.keyHint)).toEqual([KEY.slice(-4)]);
  const stored = JSON.stringify(
    await Promise.all(
      [schema.messages, schema.agentRunSteps, schema.outbox, schema.auditLog, schema.verifications].map((table) =>
        t.db.select().from(table),
      ),
    ),
  );
  expect(stored).not.toContain(KEY);
  const { deliveries: after } = (await (await bridge("/deliveries?pages=true")).json()) as { deliveries: Listed[] };
  expect(after.map((d) => d.text)).toContain(
    "OpenAI está conectado. Nada do que você digitou lá passou por esta conversa.",
  );
  await bridge("/deliveries/taken", { json: { sent: after.map((d) => d.id), unsent: [] } });
});

test("a connect_ai page lists the keys the person already has, and one tap puts the agent offered on one", async () => {
  const SPARE = `sk-proj-${"FAKESPAR".repeat(6)}`;
  const added = await owner(`/api/app/organizations/${org.orgId}/credentials`, {
    json: { provider: "openai", label: "Spare OpenAI", apiKey: SPARE },
  });
  const spare = (await added.json()) as { id: string };
  const [delivery] = await askPages("conecta um plano pro dev");
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  const shown = await page("/connect-ai", { session });
  const text = await shown.text();
  expect(text).not.toContain(SPARE);
  const { have } = JSON.parse(text) as { have: { keys: { id: string; label: string }[] } | null };
  expect(have?.keys.map((k) => k.label)).toContain("Spare OpenAI");
  // Only a row the page lists, and only on a connect_ai page.
  expect(await codeOf(await page("/connect-ai/use", { session, json: { credentialId: crypto.randomUUID() } }))).toEqual(
    [403, "view.not_allowed"],
  );
  const used = await page("/connect-ai/use", { session, json: { credentialId: spare.id } });
  expect([used.status, await used.json()]).toEqual([200, { label: "Spare OpenAI" }]);
  const [dev] = await t.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, org.orgId), eq(schema.agents.handle, "dev")));
  expect([dev?.brain, dev?.credentialId]).toEqual(["model", spare.id]);
  expect(await codeOf(await page("/connect-ai", { session }))).toEqual([404, "view.gone"]);
  const { deliveries } = (await (await bridge("/deliveries?pages=true")).json()) as { deliveries: Listed[] };
  expect(deliveries.map((d) => d.text)).toContain(
    "Spare OpenAI está conectado. Nada do que você digitou lá passou por esta conversa.",
  );
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
});

test("a connect_ai page's endpoint: none inside the network, and one none of whose models passed a test kept with the page open", async () => {
  const [delivery] = await askPages("conecta uma ia");
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  const ip = "203.0.113.80";
  const endpoint = { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "broken-1" }] };
  const save = (models: { id: string }[], baseURL = endpoint.baseURL) =>
    page("/connect-ai/key", {
      session,
      ip,
      json: {
        provider: "custom",
        label: "Lab Gateway",
        apiKey: "gw-key-1234567",
        endpoint: { ...endpoint, baseURL, models },
      },
    });
  // The page's link is no sign-in: no address inside the network, though this server's app may reach one.
  const inside = "https://inside.example/v1";
  const listed = await page("/connect-ai/endpoint-models", { session, ip, json: { style: "openai", baseURL: inside } });
  expect(listed.status).toBe(400);
  expect((await save(endpoint.models, inside)).status).toBe(400);
  const untested = await save(endpoint.models);
  expect(untested.status).toBe(200);
  expect(((await untested.json()) as { checks: unknown }).checks).toEqual([
    { model: "broken-1", check: "failed", error: expect.any(String) },
  ]);
  expect((await page("/connect-ai", { session })).status).toBe(200);
  // Fixed there and saved again: a model answers, and now the page ends and the chat hears it.
  const fixed = await save([{ id: "llama-4" }]);
  expect(fixed.status).toBe(200);
  expect(await codeOf(await page("/connect-ai", { session }))).toEqual([404, "view.gone"]);
  const { deliveries } = (await (await bridge("/deliveries?pages=true")).json()) as { deliveries: Listed[] };
  expect(deliveries.map((d) => d.text)).toContain(
    "Lab Gateway está conectado. Nada do que você digitou lá passou por esta conversa.",
  );
  await bridge("/deliveries/taken", { json: { sent: deliveries.map((d) => d.id), unsent: [] } });
});

test("a connect_ai page of someone who may not add keys: no key listed, used or endpoint read", async () => {
  const cid = await joinByInvitation(t, owner, org.orgId, "cid@example.com", { role: "member" });
  await linkSender(cid, "sender-cid");
  const [delivery] = await askPages("conecta uma ia", "sender-cid");
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  const ip = "203.0.113.82";
  const shown = (await (await page("/connect-ai", { session })).json()) as { canKey: boolean; have: unknown };
  expect([shown.canKey, shown.have]).toEqual([false, null]);
  const [key] = await t.db
    .select({ id: schema.providerCredentials.id })
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.orgId, org.orgId));
  expect(await codeOf(await page("/connect-ai/use", { session, ip, json: { credentialId: key?.id } }))).toEqual([
    403,
    "view.not_allowed",
  ]);
  const listed = await page("/connect-ai/endpoint-models", {
    session,
    ip,
    json: { style: "openai", baseURL: "https://gw.example/v1" },
  });
  expect(listed.status).toBe(403);
});

test("the page's sends to use what the person has or read an endpoint are limited per address as its others", async () => {
  const sends = [
    ["/connect-ai/use", { credentialId: crypto.randomUUID() }, "203.0.113.83"],
    ["/connect-ai/endpoint-models", { style: "openai", baseURL: "https://gw.example/v1" }, "203.0.113.84"],
  ] as const;
  for (const [path, json, ip] of sends) {
    const tries: number[] = [];
    for (let i = 0; i < 31; i++) tries.push((await page(path, { json, ip })).status);
    // No page behind it (404) until the address has sent its 30.
    expect([tries[0], tries.at(-1)]).toEqual([404, 429]);
  }
});

test("a connect page: the provider's return lands on /v/connect with what it sent, finished only by the page that started it", async () => {
  const [delivery] = await askPages("conecta o linear");
  expect(delivery?.views?.map((v) => v.kind)).toEqual(["connect"]);
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  expect(await (await page("/connect", { session })).json()).toMatchObject({
    connector: "linear",
    label: "Linear",
    personal: false,
    way: "oauth",
  });
  expect(await codeOf(await page("/connect/database", { session, json: { url: "postgres://x" } }))).toEqual([
    403,
    "view.not_allowed",
  ]);

  // A state this page didn't start, one started for the app, the desktop app or the phone app, or someone else's
  // from a page of theirs, finishes nothing here.
  const state = "view-state-".padEnd(43, "z");
  const [user] = await t.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, "ana@example.com"));
  const [other] = await t.db
    .insert(schema.users)
    .values({ id: crypto.randomUUID(), name: "Cleo", email: "cleo-state@example.com" })
    .returning();
  const started = {
    orgId: org.orgId,
    connector: "linear",
    userId: user?.id ?? "",
    stateHash: sha256(state),
    verifierCiphertext: "x",
    wrappedDataKey: "x",
    kekId: "x",
    expiresAt: new Date(Date.now() + 600_000),
  };
  await t.db.insert(schema.oauthStates).values({ ...started, returnTo: "/settings" });
  const refusedAs = async (set: { returnTo: string; userId?: string }) => {
    await t.db
      .update(schema.oauthStates)
      .set(set)
      .where(eq(schema.oauthStates.stateHash, sha256(state)));
    return codeOf(await page("/connect/complete", { session, json: { state, code: "c0de" } }));
  };
  expect(await refusedAs({ returnTo: "/settings" })).toEqual([404, "not_found"]);
  expect(await refusedAs({ returnTo: "desktop:/settings" })).toEqual([404, "not_found"]);
  expect(await refusedAs({ returnTo: "app:connectors" })).toEqual([404, "not_found"]);
  expect(await refusedAs({ returnTo: "view:", userId: other?.id ?? "" })).toEqual([404, "not_found"]);
  await t.db
    .update(schema.oauthStates)
    .set({ userId: user?.id ?? "" })
    .where(eq(schema.oauthStates.stateHash, sha256(state)));
  await t.db
    .update(schema.oauthStates)
    .set({ returnTo: "view:" })
    .where(eq(schema.oauthStates.stateHash, sha256(state)));
  // The provider's return: the code goes to the page in the fragment, which reaches no server.
  const back = await t.app.request(`/api/app/connectors/oauth/callback?state=${state}&code=c0de%2Fx`);
  expect(back.status).toBe(302);
  expect(back.headers.get("location")).toBe(`http://localhost:3000/v/connect#oauth_state=${state}&oauth_code=c0de%2Fx`);
  const refused = await t.app.request(`/api/app/connectors/oauth/callback?state=${state}&error=access_denied`);
  expect(refused.headers.get("location")).toBe("http://localhost:3000/v/connect#oauth_error=access_denied");
});

test("a connect_ai page's plan sign-in: nothing to read or answer before one begins, and as many as the app allows", async () => {
  const [delivery] = await askPages("conecta uma ia");
  const res = await page("/open", { json: { token: tokenOf(delivery?.views?.[0]?.url) } });
  const { session } = (await res.json()) as { session: string };
  expect(await codeOf(await page("/connect-ai/sign-in", { session }))).toEqual([403, "view.not_allowed"]);
  const box = { v: 1, epk: "e", iv: "i", ct: "c" };
  expect(await codeOf(await page("/connect-ai/sign-in/code", { session, json: { box } }))).toEqual([
    403,
    "view.not_allowed",
  ]);
  const cancel = () =>
    t.app.request("/api/app/view/connect-ai/sign-in", {
      method: "DELETE",
      headers: { origin: ORIGIN, authorization: `Bearer ${session}` },
    });
  expect(await codeOf(await cancel())).toEqual([403, "view.not_allowed"]);
  // A sign-in this page never began is no one's to read or give up on here.
  const unknown = `?loginId=${crypto.randomUUID()}`;
  expect(await codeOf(await page(`/connect-ai/sign-in${unknown}`, { session }))).toEqual([403, "view.not_allowed"]);
  // Any plan the app signs in: Cursor, a coding plan's key, Gemini. A kind the app has not is refused as there.
  expect((await page("/connect-ai/sign-in", { session, json: { kind: "nope" } })).status).toBe(400);
  const plans = [
    { kind: "cursor" },
    { kind: "claude_code", provider: "zai" },
    { kind: "antigravity", provider: "enterprise" },
  ];
  // Each try starts the provider's CLI on a computer: the same 10 per person the app allows.
  const tries: number[] = [];
  for (let i = 0; i < 11; i++)
    tries.push((await page("/connect-ai/sign-in", { session, json: plans[i] ?? { kind: "codex" } })).status);
  // No computer can take it here (409), until the eleventh.
  expect(tries).toEqual([...Array(10).fill(409), 429]);
  // Giving up reaches the computer too: as limited per address as the page's other sends.
  const cancels: number[] = [];
  for (let i = 0; i < 31; i++)
    cancels.push(
      (
        await t.app.request("/api/app/view/connect-ai/sign-in", {
          method: "DELETE",
          headers: { origin: ORIGIN, authorization: `Bearer ${session}`, "x-forwarded-for": "203.0.113.77" },
        })
      ).status,
    );
  expect([cancels[0], cancels.at(-1)]).toEqual([403, 429]);
});

test("an approval page shows the request and takes one decision, as the linked person", async () => {
  const [linked] = await t.db
    .select()
    .from(schema.surfaceLinks)
    .where(and(eq(schema.surfaceLinks.externalId, SENDER), eq(schema.surfaceLinks.status, "active")));
  const [asked] = await t.db
    .insert(schema.approvals)
    .values({
      orgId: org.orgId,
      agentId: org.agentId,
      channelId: org.channelId,
      threadRootId: crypto.randomUUID(),
      toolUseId: `tu_${crypto.randomUUID()}`,
      tool: "fixture_deploy",
      scope: "",
      params: { target: "staging" },
      actionHash: crypto.randomUUID(),
      title: "Deploy to staging",
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  if (!linked || !asked) throw new Error("no link or approval");
  const [view] = await approvalViewLinks(t.db, org.orgId, linked, asked.id, "en");
  const res = await page("/open", { json: { token: tokenOf(view?.url) } });
  const { session } = (await res.json()) as { session: string };
  const shown = (await (await page("/approval", { session })).json()) as {
    approval: { id: string; canDecide: boolean };
  };
  expect([shown.approval.id, shown.approval.canDecide]).toEqual([asked.id, true]);
  expect(await codeOf(await page("/connect", { session }))).toEqual([403, "view.not_allowed"]);

  const decided = await page("/approval/decide", { session, json: { decision: "refuse" } });
  expect([decided.status, await decided.json()]).toEqual([200, { status: "refused" }]);
  const [row] = await t.db.select().from(schema.approvals).where(eq(schema.approvals.id, asked.id));
  expect([row?.status, row?.decidedByUserId]).toEqual(["refused", linked.userId]);
  expect(await codeOf(await page("/approval/decide", { session, json: { decision: "approve" } }))).toEqual([
    404,
    "view.gone",
  ]);
});
