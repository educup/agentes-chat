import { afterEach, describe, expect, test } from "bun:test";
import { eq, like, schema } from "@agenteschat/db";
import { browser, createTestServer, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

/**
 * "Abrir no celular": the web app mints a one-time sign-in for the QR code; the phone app (ADR 0035: no
 * Origin, `X-Agentes-Client: mobile`, the Expo plugin's `expo-origin`) trades it for a session of its own.
 * And `GET /api/instance`, what the apps check before using a server.
 */

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

const MOBILE = { "x-agentes-client": "mobile" };

/** The phone trading a token, before it has any cookie. */
const trade = (token: string) =>
  t.app.request("/api/auth/sign-in/one-time-token", {
    method: "POST",
    headers: { ...MOBILE, "expo-origin": "agenteschat://", "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

async function mint(b: ReturnType<typeof browser>) {
  const res = await b("/api/app/phone-sign-in", { json: {} });
  expect(res.status).toBe(201);
  return (await res.json()) as { token: string; code: string; server: string; expiresIn: number };
}

/** A browser on another computer typing the code ("Have a code?"), from `ip`. */
const typeCode = (code: string, ip = "203.0.113.7") =>
  t.app.request("/api/auth/sign-in/code", {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "x-forwarded-for": ip,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    },
    body: JSON.stringify({ code }),
  });

describe("one-time sign-in for the phone", () => {
  test("minted for the signed-in person; the phone gets its own session, once", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const { token, server, expiresIn } = await mint(web);
    expect(server).toBe(ORIGIN);
    expect(expiresIn).toBeGreaterThan(60);
    expect(expiresIn).toBeLessThanOrEqual(5 * 60);
    const stored = await t.db
      .select()
      .from(schema.verifications)
      .where(like(schema.verifications.identifier, "phone-sign-in:%"));
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(token);

    const traded = await trade(token);
    expect(traded.status).toBe(200);
    const me = await t.app.request("/api/app/me", { headers: { ...MOBILE, cookie: cookiesOf(traded) } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ana@example.com");
    // A session of its own, next to the browser's: signing out on one leaves the other.
    expect(await t.db.select().from(schema.sessions)).toHaveLength(2);

    const again = await trade(token);
    expect(again.status).toBe(401);
    expect(again.headers.getSetCookie()).toHaveLength(0);
  });

  test("an expired code is refused", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const { token } = await mint(web);
    await t.db.update(schema.verifications).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await trade(token)).status).toBe(401);
  });

  test("signing out on the web voids a code still on screen", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const { token } = await mint(web);
    expect((await web("/api/auth/sign-out", { json: {} })).status).toBe(200);
    expect((await trade(token)).status).toBe(401);
  });

  test("only a signed-in person mints, and only from our web app", async () => {
    t = await createTestServer();
    expect((await browser(t)("/api/app/phone-sign-in", { json: {} })).status).toBe(401);
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const foreign = await web("/api/app/phone-sign-in", { json: {}, origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
  });

  test("a made-up code is refused", async () => {
    t = await createTestServer();
    expect((await trade("not-a-real-code")).status).toBe(401);
  });

  test("a computer's own server at its own address: no code, since no phone could open it", async () => {
    t = await createTestServer({ env: { INSTALL_MODE: "desktop" } });
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const res = await web("/api/app/phone-sign-in", { json: {} });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("phone.local_only");
    const stored = await t.db
      .select()
      .from(schema.verifications)
      .where(like(schema.verifications.identifier, "phone-sign-in:%"));
    expect(stored).toHaveLength(0);
  });

  test("auth-config says so too, where the apps invite: links from a computer's own address open nowhere else", async () => {
    const localOnly = async () =>
      ((await (await t.app.request("/api/app/auth-config")).json()) as { localOnly: boolean }).localOnly;
    t = await createTestServer({ env: { INSTALL_MODE: "native" } });
    expect(await localOnly()).toBe(true);
    await t.close();
    t = await createTestServer({ env: { INSTALL_MODE: "desktop", PUBLIC_URL: "https://box.tail1234.ts.net" } });
    expect(await localOnly()).toBe(false);
    await t.close();
    // A development server keeps its own address, and says nothing.
    t = await createTestServer();
    expect(await localOnly()).toBe(false);
  });
});

describe("a sign-in code typed on another computer", () => {
  test("the same sign-in as the link, typed: once, and either one spends both", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const first = await mint(web);
    expect(first.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const stored = JSON.stringify(await t.db.select().from(schema.verifications));
    expect(stored).not.toContain(first.token);
    expect(stored).not.toContain(first.code.replace("-", ""));

    // Typed as people type it: lower case, no dash.
    const traded = await typeCode(first.code.replace("-", "").toLowerCase());
    expect(traded.status).toBe(200);
    const me = await t.app.request("/api/app/me", { headers: { cookie: cookiesOf(traded), origin: ORIGIN } });
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ana@example.com");
    expect((await typeCode(first.code)).status).toBe(401);
    expect((await trade(first.token)).status).toBe(401);

    // The link first: its code is spent with it.
    const second = await mint(web);
    expect((await trade(second.token)).status).toBe(200);
    const late = await typeCode(second.code);
    expect(late.status).toBe(401);
    expect(((await late.json()) as { code: string }).code).toBe("SIGN_IN_CODE_INVALID");
  });

  test("signing out on the giving device voids its code", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const { code } = await mint(web);
    expect((await web("/api/auth/sign-out", { json: {} })).status).toBe(200);
    expect((await typeCode(code)).status).toBe(401);
  });

  test("guessing is counted per network: the eleventh try in 15 minutes waits, another network still may", async () => {
    t = await createTestServer();
    for (let i = 0; i < 10; i++) expect((await typeCode(`AAAA-AA${"23456789ABCD"[i]}A`)).status).toBe(401);
    const stopped = await typeCode("AAAA-BBBB");
    expect(stopped.status).toBe(429);
    expect(Number(stopped.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await stopped.json()) as { code: string }).code).toBe("TOO_MANY_CODE_TRIES");
    expect((await typeCode("AAAA-BBBB", "198.51.100.9")).status).toBe(401);
  });

  test("and per code: one code tried from many networks stops after five", async () => {
    t = await createTestServer();
    for (let i = 0; i < 5; i++) expect((await typeCode("WXYZ-2345", `198.51.100.${i + 1}`)).status).toBe(401);
    expect((await typeCode("wxyz2345", "198.51.100.200")).status).toBe(429);
    expect((await typeCode("WXYZ-2346", "198.51.100.200")).status).toBe(401);
  });

  test("each hand-over is in the audit log and the person's inbox, never its token or code", async () => {
    t = await createTestServer();
    const web = browser(t);
    await signUp(web, "ana@example.com");
    const { orgId } = await seedOrg(web);
    // A second workspace of hers must not see the new device's address.
    expect((await web("/api/app/organizations", { json: { name: "Other", context: "" } })).status).toBeLessThan(300);
    const { token, code } = await mint(web);
    expect((await typeCode(code)).status).toBe(200);
    const audit = await t.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "auth.signed_in_other_device"));
    expect(audit).toHaveLength(1);
    expect(audit[0]?.orgId).toBe(orgId);
    expect(audit[0]?.details).toMatchObject({ via: "code", browser: "chrome 142", os: "windows", ip: "203.0.113.7" });
    const rows = await t.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "new_sign_in"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.orgId).toBe(orgId);
    expect(rows[0]?.latest).toMatchObject({ reason: "code", browser: "chrome 142", os: "windows", ip: "203.0.113.7" });
    const all = JSON.stringify([audit, rows]);
    expect(all).not.toContain(token);
    expect(all).not.toContain(code);
    expect(all).not.toContain(code.replace("-", ""));

    // The phone's QR code too, said as the app.
    const phone = await mint(web);
    expect((await trade(phone.token)).status).toBe(200);
    const after = await t.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "new_sign_in"));
    expect(after.map((r) => r.latest)).toContainEqual(expect.objectContaining({ reason: "link", browser: "app" }));
  });
});

describe("GET /api/instance", () => {
  test("what the apps check, readable by the desktop app's web view", async () => {
    t = await createTestServer({ env: { GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s" } });
    const first = await t.app.request("/api/instance");
    expect(first.status).toBe(200);
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    expect(await first.json()).toEqual({
      name: "agentes.chat",
      version: "test",
      // 2: it takes agents' own images (ADR 0282), which the phone offers only then.
      api: 2,
      minApi: 1,
      url: ORIGIN,
      sourceUrl: "https://github.com/agentes-chat/agentes-chat",
      signIn: { email: true, google: true, github: false, apple: false },
      // Nobody yet: the first account signs up.
      signup: "open",
      ownerClaim: false,
      cloud: false,
    });
    await signUp(browser(t), "owner@example.com");
    const after = (await (await t.app.request("/api/instance")).json()) as { signup: string };
    expect(after.signup).toBe("invite");
  });

  test("a modified version links its own source", async () => {
    t = await createTestServer({ env: { SOURCE_URL: "https://git.example.com/fork" } });
    expect(await (await t.app.request("/api/instance")).json()).toMatchObject({
      sourceUrl: "https://git.example.com/fork",
    });
  });

  test("agentes.chat's own servers say they are the Cloud", async () => {
    t = await createTestServer({ env: { PUBLIC_URL: "https://app.agentes.chat" } });
    expect(await (await t.app.request("/api/instance")).json()).toMatchObject({
      url: "https://app.agentes.chat",
      cloud: true,
    });
    expect(await (await browser(t)("/api/app/auth-config")).json()).toMatchObject({ cloud: true });
  });
});
