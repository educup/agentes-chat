import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryRateLimiter, type RealtimeEvent, userTopic } from "@agenteschat/adapters";
import { and, eq, like, schema, sql } from "@agenteschat/db";
import {
  ACCOUNTS_PER_SENDER,
  activeLink,
  activeLinkOf,
  claimLink,
  confirmLink,
  createOrganization,
  insertMessage,
  listLinks,
  listSurfaceDeliveries,
  lodiFor,
  mintLinkCode,
  openPersonAgentDm,
  postFromSurface,
  queueSurfaceDelivery,
  removeLink,
  senderLinks,
  senderWorkspaces,
  setSurface,
  switchLinkWorkspace,
  switchSenderWorkspace,
  undoSurfaceLink,
  unlinkAllFor,
  unlinkExternal,
} from "../src";
import { addMember, addUser, type Fixture, setup } from "./fixtures";

/**
 * One sender linked to several accounts (ADR 0187 §10): Ana owns Acme, Bea owns Beta, and the same sender is linked
 * to both.
 */

const { surfaceLinks, surfaceDeliveries, agentRuns } = schema;
const SURFACE = { id: "example chat", name: "Example Chat", openUrl: "https://chat.example.com/open?text={text}" };
const SENDER = "sender-5005";

let f: Fixture;
let bea: Awaited<ReturnType<typeof addUser>>;
let beta: { id: string; name: string };

beforeEach(async () => {
  f = await setup({ rightHand: true });
  setSurface({ ...SURFACE, only: null });
  bea = await addUser(f.db, "bea");
  beta = (await createOrganization(f.db, bea.id, { name: "Beta", context: "Beta." })).organization;
});
afterEach(async () => {
  setSurface(null);
  await f.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const mailing = () => ({ ...deps(), publicUrl: "https://chat.example.com/" });
const masked = (email: string) => `${email[0]}•••@example.com`;

async function claim(userId: string, orgId: string, externalId = SENDER) {
  const { code } = await mintLinkCode(f.db, userId, orgId);
  return claimLink(deps(), { externalId, display: "+1 555 0100", profileName: "Ana A.", code });
}

/** `userId`'s account linked to the sender, answering in `orgId`: claimed there, confirmed in that account's app. */
async function link(userId: string, orgId: string, linking = deps(), externalId = SENDER) {
  const { link } = await claim(userId, orgId, externalId);
  return confirmLink(linking, userId, link.id);
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const active = async () =>
  (await f.db.select().from(surfaceLinks).where(eq(surfaceLinks.status, "active"))).map((l) => l.userId).sort();

const emails = async (kind: string) =>
  (await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "email.send")))
    .map((j) => j.payload as { to: string[]; template: Record<string, unknown> & { kind: string } })
    .filter((p) => p.template.kind === kind);

const post = (text: string, inboundId: string, nudge?: string) =>
  postFromSurface(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: f.context.judge,
      artifacts: f.artifactDeps,
      voice: null,
      rateLimiter: createMemoryRateLimiter(),
    },
    { externalId: SENDER, inboundId, text, files: [], nudge },
  );

test("a sender linked to one account adds another: confirmed in that account's own app, which reads that the sender is shared", async () => {
  const mine = await link(f.owner.id, f.org.id);
  expect(mine.shared).toBe(false);

  const { link: pending } = await claim(bea.id, beta.id);
  // The confirm step says the sender is linked to another account, and nothing of which one.
  const [waiting] = await listLinks(f.db, bea.id);
  expect(waiting).toMatchObject({ id: pending.id, status: "pending", shared: true, orgName: "Beta" });
  expect(JSON.stringify(waiting)).not.toContain(f.owner.email);
  expect(JSON.stringify(waiting)).not.toContain("Acme");
  // Only its own account confirms it: the first account can't add the second, nor cancel it.
  expect(await errorOf(confirmLink(deps(), f.owner.id, pending.id))).toBe("surface.link_gone");
  expect(await errorOf(removeLink(deps(), f.owner.id, pending.id))).toBe("surface.link_gone");
  expect(await active()).toEqual([f.owner.id]);

  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e));
  const hers = await confirmLink(deps(), bea.id, pending.id);
  expect(hers).toMatchObject({ status: "active", orgId: beta.id, shared: true });
  expect(await active()).toEqual([f.owner.id, bea.id].sort());
  // The first account's link stands as it was, and its open settings read it again.
  expect((await activeLinkOf(f.db, f.owner.id))?.id).toBe(mine.id);
  expect((await listLinks(f.db, f.owner.id))[0]).toMatchObject({ id: mine.id, shared: true });
  expect(events).toContainEqual({ type: "surface_link.changed", linkId: mine.id, status: "active" });
  // The sender goes on talking to the account they chose, and the surface says so for the new one alone.
  expect((await activeLink(f.db, SENDER))?.id).toBe(mine.id);
  expect((await f.db.select().from(surfaceDeliveries)).map((d) => [d.kind, d.linkId, d.orgId])).toEqual([
    ["linked", mine.id, f.org.id],
    ["linked", hers.id, beta.id],
  ]);
});

test("the first account hears of it by email and in its app, with an undo that ends its own link alone", async () => {
  const mine = await link(f.owner.id, f.org.id, mailing());
  const hers = await link(bea.id, beta.id, mailing());

  const [told, ...more] = await emails("surface_shared");
  expect(more).toEqual([]);
  expect(told?.to).toEqual([f.owner.email]);
  expect(told?.template).toMatchObject({ surface: "Example Chat", display: "+1 555 0100", locale: "pt-BR" });
  // Never which account, nor its workspace.
  expect(JSON.stringify(told)).not.toContain(bea.email);
  expect(JSON.stringify(told)).not.toContain("Beta");
  expect((await emails("surface_linked")).map((e) => e.to[0])).toEqual([f.owner.email, bea.email]);

  const lines = (await f.db.select().from(schema.messages)).filter((m) => m.meta.bodyCode === "surfaceShared");
  expect(lines.map((m) => [m.orgId, m.meta.forUserId, m.agentRunId])).toEqual([[f.org.id, f.owner.id, null]]);
  expect(lines[0]?.body).toBe(
    "Seu Example Chat acaba de ser vinculado a outra conta do EducUp Chat também. Seu vínculo continua como antes. Se não foi você, desvincule em Configurações.",
  );
  // A line no run posted never goes out on the surface, where the other account's holder would read it.
  expect(await queueSurfaceDelivery(f.db, f.org.id, lines[0]?.id ?? "")).toBe(false);

  const url = new URL(String(told?.template.url));
  expect(`${url.origin}${url.pathname}?kind=${url.searchParams.get("kind")}`).toBe(
    "https://chat.example.com/email-undo?kind=surface",
  );
  expect(await undoSurfaceLink(deps(), url.searchParams.get("token") ?? "")).toEqual({
    unlinked: true,
    surface: "Example Chat",
    display: "+1 555 0100",
  });
  expect(await activeLinkOf(f.db, f.owner.id)).toBeNull();
  expect((await activeLinkOf(f.db, bea.id))?.id).toBe(hers.id);
  expect(mine.id).not.toBe(hers.id);
});

test("an account already beside another isn't told again when its own link moves, and a server without email still tells in the app", async () => {
  await link(f.owner.id, f.org.id);
  await link(bea.id, beta.id);
  const said = async () =>
    (await f.db.select().from(schema.messages)).filter((m) => m.meta.bodyCode === "surfaceShared").length;
  expect(await said()).toBe(1);
  expect(await emails("surface_shared")).toEqual([]);
  expect(
    await f.db.select().from(schema.verifications).where(like(schema.verifications.identifier, "surface-undo:%")),
  ).toEqual([]);
  // Bea's link moves to another workspace of hers by a new code: nothing new for Ana to hear.
  const { organization: gamma } = await createOrganization(f.db, bea.id, { name: "Gamma", context: "" });
  await link(bea.id, gamma.id, mailing());
  expect(await said()).toBe(1);
  expect(await emails("surface_shared")).toEqual([]);
  expect(await active()).toEqual([f.owner.id, bea.id].sort());
});

test("a sender holds at most five accounts: the sixth is refused with its code unspent, and again at the confirm", async () => {
  expect(ACCOUNTS_PER_SENDER).toBe(5);
  const others = [];
  for (let i = 0; i < ACCOUNTS_PER_SENDER - 1; i++) others.push(await addMember(f.db, f.org.id, "member", `m${i}`));
  for (const other of others) await link(other.id, f.org.id);
  // The fifth is claimed while there is room, and so is a sixth: only one of them fits.
  const fifth = await claim(f.owner.id, f.org.id);
  const sixth = await claim(bea.id, beta.id);
  await confirmLink(deps(), f.owner.id, fifth.link.id);
  expect(await active()).toHaveLength(ACCOUNTS_PER_SENDER);
  expect(await errorOf(confirmLink(deps(), bea.id, sixth.link.id))).toBe("surface.accounts_full");
  expect(await active()).toHaveLength(ACCOUNTS_PER_SENDER);

  // Full: a new code from the sender is refused and stays good for a sender with room.
  const { code } = await mintLinkCode(f.db, bea.id, beta.id);
  const typed = (externalId: string) => claimLink(deps(), { externalId, display: null, profileName: null, code });
  expect(await errorOf(typed(SENDER))).toBe("surface.accounts_full");
  expect(await errorOf(typed("sender-other"))).toBe("ok");
  // One of the five links again (another workspace): it is no sixth.
  const { organization: more } = await createOrganization(f.db, f.owner.id, { name: "More", context: "" });
  expect((await link(f.owner.id, more.id)).orgId).toBe(more.id);
  expect(await active()).toHaveLength(ACCOUNTS_PER_SENDER);
  // One unlinked makes room.
  await removeLink(deps(), others[0]?.id ?? "", (await activeLinkOf(f.db, others[0]?.id ?? ""))?.id ?? "");
  expect(await errorOf(link(bea.id, beta.id))).toBe("ok");
});

test("the places a sender picks from: every workspace of every linked account, by account, each with a masked address", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const { organization: second } = await createOrganization(f.db, f.owner.id, { name: "Second", context: "" });
  const hers = await link(bea.id, beta.id);
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  await f.db.insert(schema.notifications).values({
    orgId: second.id,
    userId: f.owner.id,
    kind: "agent_reply",
    groupKey: "test:1",
    count: 2,
    waiting: true,
  });

  const listed = await senderWorkspaces(f.db, SENDER);
  // The top of the answer is the current account's, as for a sender with one account.
  expect(listed.link.id).toBe(hers.id);
  expect(listed.workspaces).toEqual([{ orgId: beta.id, name: "Beta", current: true, unread: 0, waiting: 0 }]);
  expect(listed.accounts).toEqual([
    {
      linkId: hers.id,
      email: masked(bea.email),
      name: "bea",
      current: true,
      locale: "pt-BR",
      workspaces: [{ orgId: beta.id, name: "Beta", current: true, unread: 0, waiting: 0 }],
    },
    {
      linkId: mine.id,
      email: masked(f.owner.email),
      name: f.owner.name,
      current: false,
      locale: "pt-BR",
      workspaces: [
        { orgId: f.org.id, name: "Acme", current: true, unread: 0, waiting: 0 },
        { orgId: second.id, name: "Second", current: false, unread: 2, waiting: 2 },
      ],
    },
  ]);
  // No address in full, anywhere in it.
  expect(JSON.stringify(listed.accounts)).not.toContain(f.owner.email);
  expect(JSON.stringify(listed.accounts)).not.toContain(bea.email);
});

test("switching takes a place: an account's link and a workspace of it, and that account is the one talked to", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const { organization: second } = await createOrganization(f.db, f.owner.id, { name: "Second", context: "" });
  const hers = await link(bea.id, beta.id);
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  expect((await activeLink(f.db, SENDER))?.id).toBe(hers.id);

  const moved = await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: mine.id, orgId: second.id });
  expect(moved).toMatchObject({
    orgName: "Second",
    workspaces: 2,
    accounts: 2,
    account: { email: masked(f.owner.email), name: f.owner.name, current: true },
  });
  expect((await activeLink(f.db, SENDER))?.id).toBe(mine.id);
  expect((await senderLinks(f.db, SENDER)).map((l) => [l.id, l.orgId])).toEqual([
    [mine.id, second.id],
    [hers.id, beta.id],
  ]);
  // The other account's link is as it was.
  expect((await activeLinkOf(f.db, bea.id))?.orgId).toBe(beta.id);

  // A place is an account with one of its own workspaces: never one account's link in another's workspace.
  expect(await errorOf(switchSenderWorkspace(deps(), { externalId: SENDER, linkId: mine.id, orgId: beta.id }))).toBe(
    "surface.no_workspace",
  );
  expect(await errorOf(switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: f.org.id }))).toBe(
    "surface.no_workspace",
  );
  // Another sender's link is no place of this one.
  const carla = await addUser(f.db, "carla");
  const { organization: delta } = await createOrganization(f.db, carla.id, { name: "Delta", context: "" });
  const theirs = await link(carla.id, delta.id, deps(), "sender-carla");
  expect(await errorOf(switchSenderWorkspace(deps(), { externalId: SENDER, linkId: theirs.id, orgId: delta.id }))).toBe(
    "surface.link_gone",
  );
  expect((await activeLink(f.db, SENDER))?.id).toBe(mine.id);

  // Choosing a workspace in an account's own settings moves its link, never which account the sender talks to.
  await switchLinkWorkspace(deps(), { userId: bea.id }, hers.id, beta.id);
  expect((await activeLink(f.db, SENDER))?.id).toBe(mine.id);
});

test("a message is posted in the current place, and its answer names its account, alone or among several", async () => {
  await link(f.owner.id, f.org.id);
  const alone = await post("oi", "in-1");
  expect(alone).toMatchObject({ orgId: f.org.id, orgName: "Acme", accounts: 1, account: { current: true } });
  expect(alone.account?.email).toMatch(/^.•••@/);

  // An account added beside it takes nothing the sender writes until they choose it.
  const hers = await link(bea.id, beta.id);
  expect(await post("e agora?", "in-1b")).toMatchObject({ orgId: f.org.id, accounts: 2, account: { current: true } });
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  const there = await post("e aqui?", "in-2");
  expect(there).toMatchObject({
    status: "posted",
    orgId: beta.id,
    orgName: "Beta",
    accounts: 2,
    account: { email: masked(bea.email), name: "bea" },
  });
  const [message] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, there.messageId ?? ""));
  expect([message?.orgId, message?.authorUserId]).toEqual([beta.id, bea.id]);
  expect(message?.meta.via).toMatchObject({ kind: "surface", linkId: hers.id });

  const mine = await activeLinkOf(f.db, f.owner.id);
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: mine?.id ?? "", orgId: f.org.id });
  const back = await post("voltei", "in-3");
  expect(back).toMatchObject({ orgId: f.org.id, accounts: 2, account: { email: masked(f.owner.email) } });
  const [again] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, back.messageId ?? ""));
  expect(again?.authorUserId).toBe(f.owner.id);
});

test("a tap on a nudge's summary button goes to that nudge's place, whatever the sender talks to now", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const hers = await link(bea.id, beta.id);
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  const [nudge] = await f.db
    .insert(surfaceDeliveries)
    .values({ orgId: f.org.id, linkId: mine.id, kind: "nudge" })
    .returning({ id: surfaceDeliveries.id });
  const asked = await post("resuma o que eu tenho de não lido", "in-nudge", nudge?.id);
  expect(asked).toMatchObject({ orgId: f.org.id, orgName: "Acme", accounts: 2, account: { current: false } });
  const [message] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, asked.messageId ?? ""));
  expect([message?.orgId, message?.authorUserId]).toEqual([f.org.id, f.owner.id]);
  // The sender still talks to the place they chose.
  expect(await post("e aqui?", "in-after")).toMatchObject({ orgId: beta.id });

  // A nudge that is not this sender's, or whose link ended (its account linked another chat since), takes nothing.
  const elsewhere = await link(f.owner.id, f.org.id, deps(), "sender-other");
  const [theirs] = await f.db
    .insert(surfaceDeliveries)
    .values({ orgId: f.org.id, linkId: elsewhere.id, kind: "nudge" })
    .returning({ id: surfaceDeliveries.id });
  expect(await errorOf(post("resuma", "in-theirs", theirs?.id))).toBe("surface.no_workspace");
  expect(await errorOf(post("resuma", "in-gone", nudge?.id))).toBe("surface.no_workspace");
});

test("an account the sender never chose gets nothing they write, even when the one they talked to is unlinked", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const hers = await link(bea.id, beta.id);
  // "Wasn't you? Unlink yours": the first account's person ends their own link, and the other one is all that is left.
  await removeLink(deps(), f.owner.id, mine.id);
  expect(await errorOf(post("segredo", "in-1"))).toBe("surface.choose_place");
  expect((await f.db.select().from(schema.messages)).filter((m) => m.body === "segredo")).toEqual([]);
  expect((await senderWorkspaces(f.db, SENDER)).accounts.map((a) => [a.linkId, a.current])).toEqual([[hers.id, false]]);
  // Linked again beside it, the first account is chosen by the sender too, never by itself.
  const again = await link(f.owner.id, f.org.id);
  expect(await errorOf(post("segredo", "in-2"))).toBe("surface.choose_place");
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: again.id, orgId: f.org.id });
  expect(await post("oi", "in-3")).toMatchObject({ orgId: f.org.id });
  // The current account's new code moves its own link and keeps it current. The other's changes nothing.
  const { organization: second } = await createOrganization(f.db, f.owner.id, { name: "Second", context: "" });
  await link(bea.id, beta.id);
  await link(f.owner.id, second.id);
  expect(await post("oi", "in-4")).toMatchObject({ orgId: second.id });
});

test("an account chosen before doesn't take over when the current one ends, whichever way it ends", async () => {
  const hers = await link(bea.id, beta.id);
  const choose = (linkId: string, orgId: string) =>
    switchSenderWorkspace(deps(), { externalId: SENDER, linkId, orgId });
  const undo = async () => {
    const [told] = await emails("surface_linked");
    await undoSurfaceLink(deps(), new URL(String(told?.template.url)).searchParams.get("token") ?? "");
  };
  const endings: Record<string, (mine: string) => Promise<unknown>> = {
    "by the email's undo": undo,
    "in the app": (mine) => removeLink(deps(), f.owner.id, mine),
    "on the surface": (mine) => unlinkExternal(deps(), SENDER, "asked", mine),
    "with the account's other sign-ins": () => unlinkAllFor(f.db, f.owner.id),
    "replaced by another sender's": () => link(f.owner.id, f.org.id, deps(), "sender-other"),
  };
  for (const [how, end] of Object.entries(endings)) {
    const mine = await link(f.owner.id, f.org.id, mailing());
    await choose(mine.id, f.org.id);
    await choose(hers.id, beta.id);
    await choose(mine.id, f.org.id);
    await end(mine.id);
    expect([how, await errorOf(post("segredo", `in-${how}`))]).toEqual([how, "surface.choose_place"]);
    expect((await senderWorkspaces(f.db, SENDER)).accounts.map((a) => [a.linkId, a.current])).toEqual([
      [hers.id, false],
    ]);
  }
  expect((await f.db.select().from(schema.messages)).filter((m) => m.body === "segredo")).toEqual([]);

  // The one that ends isn't the one talked to: the sender goes on where they are.
  const mine = await link(f.owner.id, f.org.id);
  await choose(mine.id, f.org.id);
  await choose(hers.id, beta.id);
  await removeLink(deps(), f.owner.id, mine.id);
  expect(await post("oi", "in-last")).toMatchObject({ orgId: beta.id });
});

/** A reply of Acme's right hand to a message Ana sent from the surface on `linkId`. */
async function replyInAcme(linkId: string) {
  const lodi = await lodiFor(f.db, f.org.id);
  if (!lodi) throw new Error("no right hand");
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
  const asked = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: dm.id,
    author: { type: "person", userId: f.owner.id },
    body: "quanto vendemos?",
    meta: { via: { kind: "surface", surface: SURFACE.id, linkId } },
  });
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId: lodi.id,
      channelId: dm.id,
      threadRootId: asked.id,
      triggerMessageId: asked.id,
      trigger: "dm",
      hop: 1,
      status: "done",
    })
    .returning();
  return insertMessage(f.db, {
    orgId: f.org.id,
    channelId: dm.id,
    author: { type: "agent", agentId: lodi.id, runId: run?.id ?? "", hop: 1 },
    body: "Vendemos 42",
  });
}

test("a reply from the place the sender left still arrives, named with its workspace and its account", async () => {
  const mine = await link(f.owner.id, f.org.id);
  await f.db.delete(surfaceDeliveries);
  const first = await replyInAcme(mine.id);
  expect(await queueSurfaceDelivery(f.db, f.org.id, first.id)).toBe(true);
  const list = () => listSurfaceDeliveries({ ...deps(), artifacts: f.artifactDeps }, 10);
  // One account: named all the same, for the lines that confirm a link.
  expect((await list()).map((d) => [d.orgName, d.accounts, d.account])).toEqual([
    ["Acme", 1, { email: "a•••@example.com", name: "ana", current: true }],
  ]);

  const hers = await link(bea.id, beta.id);
  // The notice of the new link speaks for its own account, which the sender doesn't talk to yet.
  const [linked] = (await list()).filter((d) => d.kind === "linked");
  expect(linked).toMatchObject({
    orgName: "Beta",
    accounts: 2,
    account: { email: masked(bea.email), name: "bea", current: false },
  });
  // They choose it, and what Acme answers after that still comes.
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  const late = await replyInAcme(mine.id);
  expect(await queueSurfaceDelivery(f.db, f.org.id, late.id)).toBe(true);
  const listed = (await list()).filter((d) => d.kind === "reply");
  expect(listed.map((d) => [d.messageId, d.linkId, d.orgName, d.accounts, d.account])).toEqual([
    [first.id, mine.id, "Acme", 2, { email: masked(f.owner.email), name: f.owner.name, current: false }],
    [late.id, mine.id, "Acme", 2, { email: masked(f.owner.email), name: f.owner.name, current: false }],
  ]);
});

test("unlinking: the service ends one account's link or all, and an account's settings end only its own", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const hers = await link(bea.id, beta.id);
  // Not this sender's link: nothing ends.
  expect(await unlinkExternal(deps(), "sender-other", "asked", mine.id)).toBe("none");
  expect(await active()).toHaveLength(2);

  expect(await unlinkExternal(deps(), SENDER, "asked", hers.id)).toBe("unlinked");
  expect(await active()).toEqual([f.owner.id]);
  // The one left is the one talked to, and nothing is shared anymore.
  expect((await activeLink(f.db, SENDER))?.id).toBe(mine.id);
  expect((await listLinks(f.db, f.owner.id))[0]?.shared).toBe(false);
  expect(await unlinkExternal(deps(), SENDER, "asked", hers.id)).toBe("none");

  const again = await link(bea.id, beta.id);
  // From the app: an account can't end another's link, and ending its own leaves the other.
  expect(await errorOf(removeLink(deps(), f.owner.id, again.id))).toBe("surface.link_gone");
  await removeLink(deps(), f.owner.id, mine.id);
  expect(await active()).toEqual([bea.id]);

  await link(f.owner.id, f.org.id);
  await claim(f.owner.id, f.org.id);
  expect(await unlinkExternal(deps(), SENDER, "asked")).toBe("unlinked");
  expect(await f.db.select().from(surfaceLinks)).toEqual([]);
  expect(await unlinkExternal(deps(), SENDER, "asked")).toBe("none");
});

test("a changed identity ends every account's link, whatever link the call names, and each account hears of it", async () => {
  const mine = await link(f.owner.id, f.org.id, mailing());
  await link(bea.id, beta.id, mailing());
  expect(await unlinkExternal(mailing(), SENDER, "identity_changed", mine.id)).toBe("unlinked");
  expect(await f.db.select().from(surfaceLinks)).toEqual([]);
  expect((await emails("surface_unlinked")).map((e) => e.to[0]).sort()).toEqual([f.owner.email, bea.email].sort());
  const lines = (await f.db.select().from(schema.messages)).filter((m) => m.meta.bodyCode === "surfaceUnlinked");
  expect(lines.map((m) => m.orgId).sort()).toEqual([f.org.id, beta.id].sort());
});

test("an account taken off the list of who may use the surface carries nothing: the sender chooses among those left", async () => {
  const mine = await link(f.owner.id, f.org.id);
  const hers = await link(bea.id, beta.id);
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id });
  expect((await senderLinks(f.db, SENDER)).map((l) => l.id)).toEqual([hers.id, mine.id]);
  setSurface({ ...SURFACE, only: [f.owner.email] });
  expect((await senderLinks(f.db, SENDER)).map((l) => l.id)).toEqual([mine.id]);
  expect((await senderWorkspaces(f.db, SENDER)).accounts.map((a) => a.linkId)).toEqual([mine.id]);
  expect(await errorOf(post("oi", "in-8"))).toBe("surface.choose_place");
  await switchSenderWorkspace(deps(), { externalId: SENDER, linkId: mine.id, orgId: f.org.id });
  expect(await post("oi", "in-9")).toMatchObject({ orgId: f.org.id, accounts: 1, account: { current: true } });
  expect(await errorOf(switchSenderWorkspace(deps(), { externalId: SENDER, linkId: hers.id, orgId: beta.id }))).toBe(
    "surface.link_gone",
  );
  expect(
    await f.db
      .select()
      .from(surfaceLinks)
      .where(and(eq(surfaceLinks.id, hers.id), eq(surfaceLinks.status, "active"))),
  ).toHaveLength(1);
});

test("the migration keeps every link as it was, the current one of its sender, and lets a sender hold one per account", async () => {
  // As before it: one active link per sender, and no word on which is chosen.
  await f.db.execute(sql`drop index surface_links_one_per_sender_account`);
  await f.db.execute(sql`alter table surface_links drop column chosen_at`);
  await f.db.execute(
    sql`create unique index surface_links_one_per_sender on surface_links (surface, external_id) where status = 'active'`,
  );
  const row = (userId: string, orgId: string, status: "active" | "pending", externalId = SENDER) =>
    sql`insert into surface_links (id, user_id, surface, external_id, display, status, org_id, nudge_after_hours)
        values (${crypto.randomUUID()}, ${userId}, ${SURFACE.id}, ${externalId}, '+1 555 0100', ${status}, ${orgId}, 8)`;
  await f.db.execute(row(f.owner.id, f.org.id, "active"));
  await f.db.execute(row(bea.id, beta.id, "pending"));
  await f.db.execute(row(bea.id, beta.id, "active", "sender-bea"));
  expect(await errorOf(f.db.execute(row(bea.id, beta.id, "active")))).not.toBe("ok");

  const migration = readFileSync(new URL("../../db/migrations/0409_surface_accounts.sql", import.meta.url), "utf8");
  for (const statement of migration.split("--> statement-breakpoint")) await f.db.execute(sql.raw(statement));

  const kept = await f.db.select().from(surfaceLinks);
  expect(
    kept.map((l) => [l.userId, l.externalId, l.status, l.orgId, l.nudgeAfterHours, l.chosenAt !== null]).sort(),
  ).toEqual(
    [
      [f.owner.id, SENDER, "active", f.org.id, 8, true],
      [bea.id, SENDER, "pending", beta.id, 8, true],
      [bea.id, "sender-bea", "active", beta.id, 8, true],
    ].sort(),
  );
  expect((await activeLink(f.db, SENDER))?.userId).toBe(f.owner.id);
  expect((await senderWorkspaces(f.db, SENDER)).accounts.map((a) => a.email)).toEqual([masked(f.owner.email)]);
  // The new rule: one link per account on a sender, and still one sender per account.
  expect(await post("oi", "in-kept")).toMatchObject({ orgId: f.org.id });
  const [pending] = kept.filter((l) => l.status === "pending");
  await f.db.delete(surfaceLinks).where(eq(surfaceLinks.externalId, "sender-bea"));
  expect((await confirmLink(deps(), bea.id, pending?.id ?? "")).shared).toBe(true);
  expect(await active()).toEqual([f.owner.id, bea.id].sort());
  expect(await errorOf(f.db.execute(row(bea.id, beta.id, "active")))).not.toBe("ok");
  expect(await errorOf(f.db.execute(row(bea.id, beta.id, "active", "sender-elsewhere")))).not.toBe("ok");
});
