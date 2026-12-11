import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  claimLink,
  confirmLink,
  drainOutbox,
  finishConnectView,
  listSurfaceDeliveries,
  lodiFor,
  mintLinkCode,
  openSurfaceView,
  postFromSurface,
  SURFACE_PLAN_JOB,
  setBillingHold,
  setSurface,
  surfacePlanStarted,
  surfaceViewSession,
  takeDeliveries,
} from "../src";
import { STANDING_CACHE_MS } from "../src/cache";
import { addMember, type Fixture, setup } from "./fixtures";

const { surfaceDeliveries, outbox, users } = schema;

let f: Fixture;
beforeEach(async () => {
  f = await setup({ rightHand: true });
  setSurface({
    id: "example chat",
    name: "Example Chat",
    openUrl: "https://chat.example.com/open?text={text}",
    only: null,
  });
});
afterEach(async () => {
  setSurface(null);
  await f.close();
});

const OWNER = "sender-4004";

async function link(userId = f.owner.id, externalId = OWNER) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const { link } = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: "Ana", code });
  await confirmLink({ db: f.db }, userId, link.id);
  await f.db.delete(surfaceDeliveries);
}

let inbound = 0;
async function say(text: string, externalId = OWNER) {
  const posted = await postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId, inboundId: `in-${++inbound}`, text, files: [] },
  );
  await drainOutbox(f.db, f.handlers);
  return posted.messageId;
}

const deps = () => ({ db: f.db, pubsub: f.pubsub });
/** What the service lists now, each then closed as sent. */
async function listed(plans: boolean, pages = false) {
  const out = await listSurfaceDeliveries(deps(), 50, { plans, pages, unprompted: true });
  if (out.length > 0) await takeDeliveries(deps(), { sent: out.map((d) => d.id), unsent: [] });
  return out;
}
const hold = (to: "payment" | null) => setBillingHold(deps(), f.org.id, to);

test("on a billing hold each message from the chat gets its card, in the person's words, with the plan view only for who may pay", async () => {
  await link();
  await hold("payment");
  await say("Oi");
  // An older service: the card, with no view of a kind it can't read.
  const old = await listSurfaceDeliveries(deps(), 50, {});
  expect(old.map((d) => [d.planHold, d.text, d.views])).toEqual([
    [true, `Guardei sua mensagem. Escolha um plano para ${f.org.name} e eu respondo aqui mesmo.`, []],
  ]);
  const [card] = await listed(true);
  expect(card?.views).toEqual([
    { kind: "plan", title: `Plano de ${f.org.name}`, url: expect.stringMatching(/\/v\/plan#t=[\w-]{20,}$/) },
  ]);
  // Within the 6 hours that keep a card from repeating in the app, the chat gets one again, with a new link.
  await say("Tem alguém aí?");
  const [again] = await listed(true);
  expect(again).toMatchObject({ planHold: true, views: [{ kind: "plan" }] });
  expect(again?.views[0]?.url).not.toBe(card?.views[0]?.url);
  // It opens again while it lasts: a reload, another tab or another phone.
  const token = (card?.views[0]?.url ?? "").split("#t=")[1] ?? "";
  const first = await openSurfaceView(f.db, token);
  const second = await openSurfaceView(f.db, token);
  expect(second.session).not.toBe(first.session);

  // A member who may not pay is told who can, and gets no plan view.
  const member = await addMember(f.db, f.org.id, "member", "Bruno");
  await f.db.update(users).set({ locale: "en" }).where(eq(users.id, member.id));
  await link(member.id, "sender-5005");
  await say("Oi", "sender-5005");
  expect((await listed(true)).map((d) => [d.planHold, d.text, d.views])).toEqual([
    [
      true,
      `I kept your message. I'll answer it here once an owner or admin gives ${f.org.name} a plan in the app.`,
      [],
    ],
  ]);
});

test("paying: the chat hears the plan started, and the message it kept is answered there, quoting it", async () => {
  await link();
  await hold("payment");
  const kept = await say("What's on today?");
  await listed(true);
  await hold(null);
  // Not before every process's cached standing has seen the lift, or the answer would meet the hold again.
  await drainOutbox(f.db, f.handlers);
  expect(await listed(true)).toEqual([]);
  await drainOutbox(f.db, f.handlers, { now: new Date(Date.now() + STANDING_CACHE_MS + 1_500) });
  const out = await listed(true);
  expect(out.map((d) => [d.text, d.inReplyTo, d.planHold])).toEqual([
    [`Tudo pronto em ${f.org.name}.`, null, false],
    [expect.stringContaining("What's on today?"), kept, false],
  ]);
  // Once: the job is never tried again.
  const [job] = await f.db.select().from(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB));
  expect(job).toMatchObject({ maxAttempts: 1, payload: { first: true } });
});

test("paying with no AI to answer: the line comes with a page to connect one, and connecting there answers the kept message", async () => {
  await link();
  await hold("payment");
  const kept = await say("What's on today?");
  await listed(true);
  await hold(null);
  await f.db.delete(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB));
  const noAi = { ...f.gateway, hasModelCredential: async () => false };
  await surfacePlanStarted({ ...f.jobDeps, gateway: noAi }, f.org.id, false);
  // An older service, which can't show the page: the way to the app.
  const old = await listSurfaceDeliveries(deps(), 50, { plans: true, unprompted: true });
  expect(old.map((d) => [d.text, d.inReplyTo, d.views])).toEqual([
    [`Conecte uma IA a ${f.org.name} no app e eu respondo aqui: http://localhost:3000/org/${f.org.id}`, null, []],
  ]);
  const [line] = await listed(true, true);
  expect(line?.text).toBe(`Conecte uma IA a ${f.org.name} e eu respondo aqui.`);
  expect(line?.views.map((v) => [v.kind, v.title])).toEqual([["connect_ai", "Conectar uma IA"]]);
  // The page signs the plan in for the right hand, and connecting there answers what the chat kept.
  const { session } = await openSurfaceView(f.db, (line?.views[0]?.url ?? "").split("#t=")[1] ?? "");
  const view = await surfaceViewSession(f.db, session);
  expect(view.ai?.agentIds).toEqual([(await lodiFor(f.db, f.org.id))?.id ?? ""]);
  await finishConnectView(deps(), session, view, "Claude");
  await drainOutbox(f.db, f.handlers);
  expect((await listed(true, true)).map((d) => [d.text, d.inReplyTo])).toEqual([
    [expect.stringContaining("Claude está conectado"), null],
    [expect.stringContaining("What's on today?"), kept],
  ]);
});

test("no AI on a turn from the chat: each message gets the line in their words, with a page to connect one", async () => {
  await link();
  await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  await say("Como conecto uma IA por aqui?");
  const last = await say("Tem alguém aí?");
  // Within the 6 hours that keep the app's card from repeating, the chat gets it again: it is the only way out there.
  const out = await listed(true, true);
  expect(out.map((d) => [d.text, d.views.map((v) => v.kind)])).toEqual([
    ["Ainda não consigo responder: não tenho uma IA conectada.", ["connect_ai"]],
    ["Ainda não consigo responder: não tenho uma IA conectada.", ["connect_ai"]],
  ]);
  // A key added on the newest card's page answers the message it kept.
  const { session } = await openSurfaceView(f.db, (out[1]?.views[0]?.url ?? "").split("#t=")[1] ?? "");
  await f.db.update(schema.providerCredentials).set({ revokedAt: null });
  await finishConnectView(deps(), session, await surfaceViewSession(f.db, session), "OpenAI");
  await drainOutbox(f.db, f.handlers);
  expect((await listed(true, true)).map((d) => [d.text, d.inReplyTo])).toEqual([
    [expect.stringContaining("OpenAI está conectado"), null],
    [expect.stringContaining("Tem alguém aí?"), last],
  ]);
});

const noAiCard = async () => (await f.db.select().from(schema.messages)).find((m) => m.meta.noAi);

test("a plan that serves only someone else: the card says whose in their words, with a page on the way they asked for", async () => {
  await link();
  await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  await say("Quero usar minha chave da OpenAI");
  // The card as a plan of another member's would leave it, read when the service lists it.
  const card = await noAiCard();
  const noAi = { ...(card?.meta.noAi as object), reason: "plans_not_yours", owner: "Carla Dias", plan: "Claude" };
  await f.db
    .update(schema.messages)
    .set({ meta: { ...card?.meta, noAi: { ...noAi, intent: "api_key", provider: "openai" } } })
    .where(eq(schema.messages.id, card?.id ?? ""));
  const [line] = await listed(true, true);
  expect(line?.text).toBe("O Claude daqui é só de Carla. Conecte o seu e eu respondo.");
  const { session } = await openSurfaceView(f.db, (line?.views[0]?.url ?? "").split("#t=")[1] ?? "");
  expect((await surfaceViewSession(f.db, session)).ai).toMatchObject({ what: "api_key", provider: "openai" });
});

test("connected, but the kept message can't be answered by itself: the chat is asked to send it again", async () => {
  await link();
  await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  await say("Tem alguém aí?");
  const [line] = await listed(true, true);
  const { session } = await openSurfaceView(f.db, (line?.views[0]?.url ?? "").split("#t=")[1] ?? "");
  await f.db.update(schema.providerCredentials).set({ revokedAt: null });
  await f.db
    .update(schema.messages)
    .set({ deletedAt: new Date() })
    .where(eq(schema.messages.id, (await noAiCard())?.id ?? ""));
  await finishConnectView(deps(), session, await surfaceViewSession(f.db, session), "OpenAI");
  await drainOutbox(f.db, f.handlers);
  expect((await listed(true, true)).map((d) => d.text)).toEqual([
    expect.stringContaining("OpenAI está conectado"),
    "Não consegui responder sua mensagem anterior. Mande de novo e eu respondo aqui.",
  ]);
});

test("a member who could do nothing on the page (no key to add, no computer) gets the card with no page", async () => {
  const member = await addMember(f.db, f.org.id, "member", "Bruno");
  await link(member.id, "sender-5005");
  await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  await say("Oi", "sender-5005");
  expect((await listed(true, true)).map((d) => d.views)).toEqual([[]]);
});

test("a card still waiting when the hold lifts is dropped: it would ask for a plan the workspace already has", async () => {
  await link();
  await hold("payment");
  await say("Oi");
  await hold(null);
  expect(await listed(true)).toEqual([]);
  expect(await f.db.select({ outcome: surfaceDeliveries.outcome }).from(surfaceDeliveries)).toEqual([
    { outcome: "dropped" },
  ]);
});

test("no surface: lifting a hold queues nothing for it", async () => {
  setSurface(null);
  await hold("payment");
  await hold(null);
  expect(await f.db.select().from(outbox).where(eq(outbox.kind, SURFACE_PLAN_JOB))).toEqual([]);
});
