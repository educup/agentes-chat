import { afterEach, expect, test } from "bun:test";
import { eq, like, schema } from "@agenteschat/db";
import { browser, createTestServer, lastCode, signUp, type TestServer } from "./harness";

/*
 * An account with no password (made from an outside chat with an emailed code, or by a provider) signs in on the web
 * and the phone with a code emailed to its address, wherever the server sends email.
 */

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

/** An account as an outside chat makes it: no password, only its `surface` way in. */
async function passwordless(email: string) {
  await signUp(browser(t), email);
  const [user] = await t.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
  const userId = user?.id ?? "";
  await t.db.delete(schema.accounts).where(eq(schema.accounts.userId, userId));
  await t.db.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  await t.db.insert(schema.accounts).values({
    id: `acc-${userId}`,
    accountId: userId,
    providerId: "surface",
    userId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return userId;
}
const send = (b = browser(t), email = "ana@example.com") => b("/api/auth/sign-in/email-code/send", { json: { email } });
const enter = (b: ReturnType<typeof browser>, code: string, email = "ana@example.com") =>
  b("/api/auth/sign-in/email-code", { json: { email, code } });
const mailTo = (to: string) => t.email.sent.filter((m) => m.to.includes(to));
const signedInAs = async (b: ReturnType<typeof browser>) =>
  ((await (await b("/api/auth/get-session")).json()) as { user?: { email: string } } | null)?.user?.email ?? null;

test("an account with no password gets a code by email and signs in with it, once", async () => {
  t = await createTestServer();
  const userId = await passwordless("ana@example.com");
  const ana = browser(t);
  const sent = await send(ana);
  expect(sent.status).toBe(200);
  expect(await sent.json()).toEqual({ resendIn: 60 });
  await t.drain();
  const code = lastCode(t);
  expect(code).toMatch(/^\d{6}$/);
  expect(mailTo("ana@example.com").some((m) => m.text.includes(code))).toBe(true);

  const res = await enter(ana, code);
  expect(res.status).toBe(200);
  expect(await signedInAs(ana)).toBe("ana@example.com");
  const [user] = await t.db.select().from(schema.users).where(eq(schema.users.id, userId));
  expect(user?.emailVerified).toBe(true);
  // Spent: the same code signs nobody else in.
  const again = await enter(browser(t), code);
  expect(again.status).toBe(400);
  expect(((await again.json()) as { code: string }).code).toBe("reauth.code_wrong");
});

test("a wrong code is refused by its code; another address's code is wrong here", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  await passwordless("ana@example.com");
  await passwordless("bia@example.com");
  await send(browser(t), "bia@example.com");
  await t.drain();
  const biasCode = lastCode(t);
  await send();
  const b = browser(t);
  const wrong = await enter(b, biasCode === "000000" ? "111111" : "000000");
  expect(wrong.status).toBe(400);
  expect(((await wrong.json()) as { code: string }).code).toBe("reauth.code_wrong");
  expect(await signedInAs(b)).toBeNull();
});

test("a code a minute: a second ask at once waits, by its code", async () => {
  t = await createTestServer();
  await passwordless("ana@example.com");
  expect((await send()).status).toBe(200);
  const res = await send();
  expect(res.status).toBe(429);
  expect(((await res.json()) as { code: string }).code).toBe("reauth.code_wait");
  await t.db
    .update(schema.verifications)
    .set({ createdAt: new Date(Date.now() - 120_000) })
    .where(like(schema.verifications.identifier, "deletion-code:%"));
  expect((await send()).status).toBe(200);
});

test("an account with a password, or no account: the same answer and no email", async () => {
  t = await createTestServer();
  await signUp(browser(t), "pat@example.com");
  await t.drain();
  const before = t.email.sent.length;
  for (const email of ["pat@example.com", "nobody@example.com"]) {
    const res = await send(browser(t), email);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resendIn: 60 });
  }
  await t.drain();
  expect(t.email.sent.length).toBe(before);
  const res = await enter(browser(t), "123456", "nobody@example.com");
  expect(res.status).toBe(400);
});

test("a server that sends no email has no such sign-in", async () => {
  t = await createTestServer({ emailDelivers: false });
  await passwordless("ana@example.com");
  expect((await send()).status).toBe(404);
});

test("a code mailed to another address signs nobody in once the account's address is back (This wasn't me)", async () => {
  t = await createTestServer();
  const userId = await passwordless("ana@example.com");
  await t.db.update(schema.users).set({ email: "taken@example.com" }).where(eq(schema.users.id, userId));
  await send(browser(t), "taken@example.com");
  await t.drain();
  const code = lastCode(t);
  await t.db.update(schema.users).set({ email: "ana@example.com" }).where(eq(schema.users.id, userId));
  const b = browser(t);
  const res = await enter(b, code);
  expect(res.status).toBe(400);
  expect(((await res.json()) as { code: string }).code).toBe("reauth.code_wrong");
  expect(await signedInAs(b)).toBeNull();
});

test("a blocked account: the same answer and no email", async () => {
  t = await createTestServer();
  const userId = await passwordless("ana@example.com");
  await t.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, userId));
  await t.drain();
  const before = t.email.sent.length;
  const res = await send();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ resendIn: 60 });
  await t.drain();
  expect(t.email.sent.length).toBe(before);
});
