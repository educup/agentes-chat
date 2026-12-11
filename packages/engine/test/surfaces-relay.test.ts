import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, isNull, schema } from "@agenteschat/db";
import {
  claimLink,
  confirmLink,
  createChatToolSource,
  createConversationArtifact,
  drainOutbox,
  insertMessage,
  listSurfaceDeliveries,
  lodiFor,
  mintLinkCode,
  NUDGE_RECENT_MS,
  openPersonAgentDm,
  planSurfaceRelay,
  queueSurfaceRelay,
  RELAY_PER_PAIR_DAY,
  RELAY_PER_RECIPIENT_DAY,
  RELAY_PER_REQUESTER_DAY,
  relayOutcome,
  SEND_DM_TOOL,
  setSurface,
  switchSenderWorkspace,
  type ToolContext,
  type ToolDefinition,
  takeDeliveries,
} from "../src";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

const { surfaceDeliveries, surfaceLinks, agentRuns, channelReads, messages, notifications, users } = schema;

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

async function lodi() {
  const agent = await lodiFor(f.db, f.org.id);
  if (!agent) throw new Error("no right hand");
  return agent;
}

/** Links the account to the sender, who has written from that chat just now. */
async function link(userId: string, externalId: string) {
  const { code } = await mintLinkCode(f.db, userId, f.org.id);
  const { link } = await claimLink({ db: f.db }, { externalId, display: "+1 555 0100", profileName: "Bia", code });
  await confirmLink({ db: f.db }, userId, link.id);
  await f.db.update(surfaceLinks).set({ lastSeenAt: new Date() }).where(eq(surfaceLinks.id, link.id));
  await f.db.delete(surfaceDeliveries);
  return link.id;
}

/** A run of `agentId` started by `userId`'s message in their DM with it, as a tool sees it. */
async function turnOf(
  userId: string,
  agentId: string,
  asking: Pick<Parameters<typeof insertMessage>[1], "body" | "meta" | "origin"> = {
    body: "manda no Example Chat dela: a reunião ficou para as 10h",
  },
): Promise<ToolContext> {
  const dm = await openPersonAgentDm(f.db, f.org.id, userId, agentId);
  const asked = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: dm.id,
    author: { type: "person", userId },
    ...asking,
  });
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId: dm.id,
      threadRootId: asked.id,
      triggerMessageId: asked.id,
      trigger: "dm",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId: dm.id,
    threadRootId: asked.id,
    triggerMessageId: asked.id,
  };
}

const source = () => createChatToolSource({ artifacts: f.artifactDeps, relayWaitMs: 0 });

async function sendDm(ctx: ToolContext): Promise<ToolDefinition> {
  const tool = (await source().tools(ctx)).find((t) => t.name === SEND_DM_TOOL);
  if (!tool) throw new Error("no send_dm");
  return tool;
}

async function relay(from: string, to: string, outside = true, ctx?: ToolContext) {
  const turn = ctx ?? (await turnOf(from, (await lodi()).id));
  return (await sendDm(turn)).execute({ person: to, text: "a reunião ficou para as 10h", outside_chat: outside }, turn);
}

const messageIdOf = (out: { data?: unknown }) => (out.data as { message: { id: string } }).message.id;

const props = (tool: ToolDefinition) => Object.keys(tool.inputSchema.properties as object);

test("outside_chat is the right hand's alone, and only while a surface is bridged", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  expect(props(await sendDm(await turnOf(bia.id, (await lodi()).id)))).toContain("outside_chat");
  expect(props(await sendDm(await turnOf(bia.id, f.agent.id)))).not.toContain("outside_chat");
  setSurface(null);
  expect(props(await sendDm(await turnOf(bia.id, (await lodi()).id)))).not.toContain("outside_chat");
});

test("asked in so many words: the message reaches the linked teammate's chat as a relay, in her language, and the app stays quiet unless it isn't sent", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await f.db.update(users).set({ locale: "pt-BR" }).where(eq(users.id, bia.id));
  await link(bia.id, "sender-bia");

  const out = await relay(f.owner.id, "bia");
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain("on its way to Bia Souza's Example Chat chat");
  const [sent] = await f.db
    .select()
    .from(messages)
    .where(eq(messages.id, messageIdOf(out)));
  expect(sent?.body).toBe(`${f.owner.name} pediu para eu te dizer:\n\na reunião ficou para as 10h`);
  expect(sent?.meta.surfaceRelay).toEqual({ byUserId: f.owner.id, name: f.owner.name });

  // The message's job finds the relay's row: no in-app notification while the service may send it.
  await drainOutbox(f.db, f.handlers);
  const dmNotes = () =>
    f.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, bia.id), eq(notifications.kind, "dm")));
  expect(await dmNotes()).toHaveLength(0);

  // Listed only to a service that takes unprompted deliveries, as a relay naming who asked.
  expect(await listSurfaceDeliveries({ db: f.db }, 50)).toHaveLength(0);
  const [listed] = await listSurfaceDeliveries({ db: f.db }, 50, { unprompted: true });
  expect(listed).toMatchObject({
    kind: "relay",
    unprompted: true,
    inReplyTo: null,
    orgName: f.org.name,
    locale: "pt-BR",
    relay: { from: f.owner.name },
    text: sent?.body,
  });

  // The service refuses it (her stop word): she hears of it in the app, and the right hand would say so.
  await takeDeliveries({ db: f.db }, { sent: [], unsent: [String(listed?.id)] });
  expect(await relayOutcome(f.db, String(listed?.id), 0)).toBe("unsent");
  expect(await dmNotes()).toHaveLength(1);
});

test("the right hand is told what became of it, without guessing why the chat could not take it", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const outcome = async (sent: boolean) => {
    const turn = await turnOf(f.owner.id, (await lodi()).id);
    const tool = (await createChatToolSource({ artifacts: f.artifactDeps, relayWaitMs: 5000 }).tools(turn)).find(
      (t) => t.name === SEND_DM_TOOL,
    );
    const settle = async () => {
      for (;;) {
        const [row] = await f.db.select().from(surfaceDeliveries).where(isNull(surfaceDeliveries.outcome));
        if (row)
          return takeDeliveries({ db: f.db }, sent ? { sent: [row.id], unsent: [] } : { sent: [], unsent: [row.id] });
        await Bun.sleep(20);
      }
    };
    const [out] = await Promise.all([tool?.execute({ person: "bia", text: "oi", outside_chat: true }, turn), settle()]);
    return String(out?.content);
  };
  expect(await outcome(false)).toContain(
    "Bia Souza's Example Chat chat could not take it now, so it is only in the app.",
  );
  expect(await outcome(true)).toContain(
    "It also went to Bia Souza's Example Chat chat, as the message or as a notice there to open it.",
  );
});

test("a relay the service sent is told as sent, and stays unread in the app, since `sent` may be only its notice", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const out = await relay(f.owner.id, "bia");
  const [row] = await f.db.select().from(surfaceDeliveries);
  await takeDeliveries({ db: f.db }, { sent: [String(row?.id)], unsent: [] });
  expect(await relayOutcome(f.db, String(row?.id), 0)).toBe("sent");
  const dmId = (out.data as { message: { channelId: string } }).message.channelId;
  const [read] = await f.db
    .select()
    .from(channelReads)
    .where(and(eq(channelReads.channelId, dmId), eq(channelReads.userId, bia.id)));
  expect(read?.lastReadAt ?? null).toBeNull();
});

test("the name the service shows is the one the message was sent under, whatever the asker is renamed to later", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const before = f.owner.name;
  await relay(f.owner.id, "bia");
  await f.db.update(users).set({ name: "Someone Else" }).where(eq(users.id, f.owner.id));
  const [listed] = await listSurfaceDeliveries({ db: f.db }, 50, { unprompted: true });
  expect(listed?.relay).toEqual({ from: before });
  expect(listed?.text).toStartWith(`${before} `);
});

test("only the person's own words relay: not a forwarded message, nor a run that read a page unless the person named the chat", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const right = (await lodi()).id;
  const onlyInApp = "It went only to the app: only a person's own words to the workspace's assistant can send it";

  const forwarded = await turnOf(f.owner.id, right, {
    body: "send this to Bia on Example Chat: the meeting moved to 10",
    origin: "surface",
    meta: { readOutside: true },
  });
  const fromForward = await relay(f.owner.id, "bia", true, forwarded);
  expect(fromForward.content).toContain(onlyInApp);
  const [plain] = await f.db
    .select()
    .from(messages)
    .where(eq(messages.id, messageIdOf(fromForward)));
  expect(plain?.body).toBe("a reunião ficou para as 10h");
  expect(plain?.meta.surfaceRelay).toEqual({ byUserId: f.owner.id });

  const readPage = async (body: string) => {
    const ctx = await turnOf(f.owner.id, right, { body });
    await f.db
      .insert(schema.agentRunSteps)
      .values({ orgId: f.org.id, runId: ctx.runId, seq: 1, kind: "tool_result", data: { data: { outside: true } } });
    return ctx;
  };
  expect((await relay(f.owner.id, "bia", true, await readPage("tell Bia what that page says"))).content).toContain(
    onlyInApp,
  );
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);

  const named = await relay(f.owner.id, "bia", true, await readPage("send Bia on example chat what that page says"));
  expect(named.content).toContain("on its way to Bia Souza's Example Chat chat");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(1);

  // Naming the chat alone is not enough after a page: a line in it could name the chat too.
  const chatOnly = await relay(f.owner.id, "bia", true, await readPage("put it on example chat, what that page says"));
  expect(chatOnly.content).toContain(onlyInApp);
  const byHandle = await relay(f.owner.id, "bia", true, await readPage("tell @bia on Example Chat what it says"));
  expect(byHandle.content).toContain("on its way");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(2);
});

test("a relay refused, by a limit or for not being the person's own words, stays in the app while the teammate's DM is on the surface", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const right = (await lodi()).id;
  for (let i = 0; i < RELAY_PER_PAIR_DAY; i++) await relay(f.owner.id, "bia");
  // Bia writes to the right hand from her chat: its unprompted posts in her DM would go there.
  const [own] = await f.db.select().from(schema.surfaceLinks).where(eq(schema.surfaceLinks.userId, bia.id));
  await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: (await openPersonAgentDm(f.db, f.org.id, bia.id, right)).id,
    author: { type: "person", userId: bia.id },
    body: "bom dia",
    meta: { via: { kind: "surface", linkId: String(own?.id) } },
  });

  const over = await relay(f.owner.id, "bia");
  expect(over.content).toContain("so it is only in the app");
  const forwarded = await turnOf(f.owner.id, right, {
    body: "send this to Bia on Example Chat: the meeting moved to 10",
    origin: "surface",
    meta: { readOutside: true },
  });
  const notOwn = await relay(f.owner.id, "bia", true, forwarded);
  expect(notOwn.content).toContain("It went only to the app");

  await drainOutbox(f.db, f.handlers);
  const rows = await f.db.select({ messageId: surfaceDeliveries.messageId }).from(surfaceDeliveries);
  expect(rows.map((r) => r.messageId)).not.toContain(messageIdOf(over));
  expect(rows.map((r) => r.messageId)).not.toContain(messageIdOf(notOwn));
  const told = await f.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.userId, bia.id), eq(notifications.kind, "dm")));
  expect(told.length).toBeGreaterThan(0);
});

test("a relay with a choice card that asks keeps its words, the line naming who asked with them", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await f.db.update(users).set({ locale: "en" }).where(eq(users.id, bia.id));
  await link(bia.id, "sender-bia");
  const turn = await turnOf(f.owner.id, (await lodi()).id);
  const card = await createConversationArtifact(
    f.artifactDeps,
    { type: "agent", agentId: turn.agentId, channelId: turn.channelId, threadId: null, runId: turn.runId },
    f.org.id,
    {
      title: "Lunch",
      content: {
        kind: "choices",
        questions: [{ question: "Which day?", options: [{ label: "Monday" }, { label: "Friday" }] }],
      },
    },
  );
  const out = await (await sendDm(turn)).execute(
    { person: "bia", text: "Monday or Friday for lunch?", outside_chat: true, artifact_ids: [card.id] },
    turn,
  );
  const [listed] = await listSurfaceDeliveries({ db: f.db, artifacts: f.artifactDeps }, 50, { unprompted: true });
  expect(listed?.kind).toBe("relay");
  expect(listed?.question?.title).toBe("Which day?");
  expect(listed?.text).toBe(`${f.owner.name} asked me to tell you:\n\nMonday or Friday for lunch?`);
  expect(messageIdOf(out)).toBe(String(listed?.messageId));
});

test("a member who may not post gets no relay, and is told so", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  await everyoneWithout(f.db, f.org.id, "post");
  const out = await relay(caio.id, "bia");
  expect(out.content).toContain("the person who asked may not post in this workspace");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);
});

test("relays planned at once can't pass the day's limit: it is counted again when queued", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  for (let i = 1; i < RELAY_PER_PAIR_DAY; i++) await relay(f.owner.id, "bia");
  const input = { orgId: f.org.id, requesterId: f.owner.id, recipientId: bia.id };
  const [one, two] = [await planSurfaceRelay(f.db, input), await planSurfaceRelay(f.db, input)];
  if (!one || !("linkId" in one) || !two || !("linkId" in two)) throw new Error("both should pass the plan");
  const turn = await turnOf(f.owner.id, (await lodi()).id);
  const dm = await openPersonAgentDm(f.db, f.org.id, bia.id, turn.agentId);
  const queue = async (linkId: string) => {
    const message = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: turn.agentId, runId: turn.runId, hop: 1 },
      body: "x",
      meta: { surfaceRelay: { byUserId: f.owner.id, name: f.owner.name } },
    });
    return queueSurfaceRelay(f.db, { ...input, linkId, message });
  };
  expect(await queue(one.linkId)).toMatchObject({ deliveryId: expect.any(String) });
  expect(await queue(two.linkId)).toEqual({ refused: "pair_limit" });
});

test("without the flag, or with no linked chat, the message stays in the app as today", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const plain = await relay(f.owner.id, "bia", false);
  expect(plain.content).not.toContain("Example Chat");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);

  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  await f.db.update(users).set({ locale: "en" }).where(eq(users.id, caio.id));
  const unlinked = await relay(f.owner.id, "caio");
  expect(unlinked.content).toContain("Caio Lima has no linked chat you may reach, so it is only in the app");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);
  const [sent] = await f.db
    .select()
    .from(messages)
    .where(eq(messages.id, messageIdOf(unlinked)));
  expect(sent?.meta.surfaceRelay).toEqual({ byUserId: f.owner.id });
  // The line naming who asked is there all the same, in the app.
  expect(sent?.body).toStartWith(`${f.owner.name} asked me to tell you:`);
});

test("another member's plain DM to a teammate whose DM was on the surface an hour ago stays in the app", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  const [own] = await f.db.select().from(schema.surfaceLinks).where(eq(schema.surfaceLinks.userId, bia.id));
  await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: (await openPersonAgentDm(f.db, f.org.id, bia.id, (await lodi()).id)).id,
    author: { type: "person", userId: bia.id },
    body: "bom dia",
    meta: { via: { kind: "surface", linkId: String(own?.id) } },
    createdAt: new Date(Date.now() - 3_600_000),
  });
  const plain = await relay(f.owner.id, "bia", false);
  await drainOutbox(f.db, f.handlers);
  const rows = await f.db.select({ messageId: surfaceDeliveries.messageId }).from(surfaceDeliveries);
  expect(rows.map((r) => r.messageId)).not.toContain(messageIdOf(plain));
  const told = await f.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.userId, bia.id), eq(notifications.kind, "dm")));
  expect(told.length).toBeGreaterThan(0);
});

test("the day's limits: a few from one person, a few more from everyone, then only the app", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  await link(bia.id, "sender-bia");
  for (let i = 0; i < RELAY_PER_PAIR_DAY; i++) expect((await relay(f.owner.id, "bia")).content).toContain("on its way");
  expect((await relay(f.owner.id, "bia")).content).toContain(
    `limit there (${RELAY_PER_PAIR_DAY} a day from the same person)`,
  );

  let queued = RELAY_PER_PAIR_DAY;
  let last = "";
  for (let n = 0; queued <= RELAY_PER_RECIPIENT_DAY; n++) {
    const someone = await addMember(f.db, f.org.id, "member", `Colleague ${n}`);
    for (let i = 0; i < RELAY_PER_PAIR_DAY && queued <= RELAY_PER_RECIPIENT_DAY; i++) {
      last = String((await relay(someone.id, "bia")).content);
      queued++;
    }
  }
  expect(last).toContain(`limit there (${RELAY_PER_RECIPIENT_DAY} a day for each person)`);
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(RELAY_PER_RECIPIENT_DAY);
});

test("a chat linked to several accounts gets the day's relays once, not once for each account", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  await link(bia.id, "sender-shared");
  const caioLink = await link(caio.id, "sender-shared");
  const half = RELAY_PER_RECIPIENT_DAY / 2;
  for (let n = 0; n < RELAY_PER_RECIPIENT_DAY; n++) {
    // The sender talks to Bia's account first, then chooses Caio's: relays follow the one they chose.
    if (n === half)
      await switchSenderWorkspace({ db: f.db }, { externalId: "sender-shared", linkId: caioLink, orgId: f.org.id });
    const someone = await addMember(f.db, f.org.id, "member", `Colleague ${n}`);
    expect((await relay(someone.id, n < half ? "bia" : "caio")).content).toContain("on its way");
  }
  const late = await addMember(f.db, f.org.id, "member", "Colleague late");
  expect((await relay(late.id, "caio")).content).toContain(
    `limit there (${RELAY_PER_RECIPIENT_DAY} a day for each person)`,
  );
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(RELAY_PER_RECIPIENT_DAY);
});

test("a relay goes only to an account the chat chose, and only while that chat is in use", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  const biaLink = await link(bia.id, "sender-bia");
  // Caio got Bia to type his code: his account is linked to her chat, but she never chose it, so never wrote from it.
  const caioLink = await link(caio.id, "sender-bia");
  await f.db.update(surfaceLinks).set({ lastSeenAt: null }).where(eq(surfaceLinks.id, caioLink));
  const toCaio = await relay(f.owner.id, "caio");
  expect(toCaio.content).toContain("Caio Lima has no linked chat you may reach, so it is only in the app");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);

  // Bia's own, chosen link, but she hasn't written from that chat for longer than nudges wait.
  const quiet = new Date(Date.now() - NUDGE_RECENT_MS - 60_000);
  await f.db.update(surfaceLinks).set({ lastSeenAt: quiet }).where(eq(surfaceLinks.id, biaLink));
  expect((await relay(f.owner.id, "bia")).content).toContain("Bia Souza has no linked chat you may reach");
  await f.db.update(surfaceLinks).set({ lastSeenAt: null }).where(eq(surfaceLinks.id, biaLink));
  expect((await relay(f.owner.id, "bia")).content).toContain("Bia Souza has no linked chat you may reach");
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(0);

  await f.db.update(surfaceLinks).set({ lastSeenAt: new Date() }).where(eq(surfaceLinks.id, biaLink));
  expect((await relay(f.owner.id, "bia")).content).toContain("on its way to Bia Souza's Example Chat chat");
});

test("a relay to an account whose chat now talks to another of its accounts still goes, named with that account", async () => {
  const bia = await addMember(f.db, f.org.id, "member", "Bia Souza");
  const other = await addMember(f.db, f.org.id, "member", "Dora Lins");
  const work = await link(bia.id, "sender-bia");
  const home = await link(other.id, "sender-bia");
  // She talked from her work account, then chose the other one: her work account stays hers, in use.
  await switchSenderWorkspace(
    { db: f.db, pubsub: f.pubsub },
    { externalId: "sender-bia", linkId: home, orgId: f.org.id },
  );
  const [left] = await f.db.select().from(surfaceLinks).where(eq(surfaceLinks.id, work));
  expect(left?.chosenAt).toBeNull();

  expect((await relay(f.owner.id, "bia")).content).toContain("on its way to Bia Souza's Example Chat chat");
  const listed = await listSurfaceDeliveries({ db: f.db }, 50, { unprompted: true });
  expect(listed.map((d) => [d.kind, d.linkId, d.accounts, d.account?.current])).toEqual([["relay", work, 2, false]]);
  // The chat's choice stays as it was.
  const [chosen] = await f.db.select().from(surfaceLinks).where(eq(surfaceLinks.id, home));
  expect(chosen?.chosenAt).not.toBeNull();
});

test("one person relays a few a day to everyone together, then only to the app, counted again when queued", async () => {
  const teammates: { id: string }[] = [];
  for (let n = 0; n * RELAY_PER_PAIR_DAY < RELAY_PER_REQUESTER_DAY + RELAY_PER_PAIR_DAY; n++) {
    const someone = await addMember(f.db, f.org.id, "member", `Teammate ${n}`);
    await link(someone.id, `sender-${n}`);
    teammates.push(someone);
  }
  const nameOf = (n: number) => `Teammate ${n}`;
  let sent = 0;
  for (let n = 0; sent < RELAY_PER_REQUESTER_DAY - 1; n++) {
    for (let i = 0; i < RELAY_PER_PAIR_DAY && sent < RELAY_PER_REQUESTER_DAY - 1; i++, sent++) {
      expect((await relay(f.owner.id, nameOf(n))).content).toContain("on its way");
    }
  }
  // Two relays to two teammates with room of their own, planned before either is queued: one passes.
  const last = teammates.at(-1)?.id ?? "";
  const other = teammates.at(-2)?.id ?? "";
  const plan = (recipientId: string) =>
    planSurfaceRelay(f.db, { orgId: f.org.id, requesterId: f.owner.id, recipientId });
  const [one, two] = [await plan(last), await plan(other)];
  if (!("linkId" in one) || !("linkId" in two)) throw new Error("both should pass the plan");
  const turn = await turnOf(f.owner.id, (await lodi()).id);
  const queue = async (recipientId: string, linkId: string) => {
    const dm = await openPersonAgentDm(f.db, f.org.id, recipientId, turn.agentId);
    const message = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: turn.agentId, runId: turn.runId, hop: 1 },
      body: "x",
      meta: { surfaceRelay: { byUserId: f.owner.id, name: f.owner.name } },
    });
    return queueSurfaceRelay(f.db, { orgId: f.org.id, requesterId: f.owner.id, recipientId, linkId, message });
  };
  expect(await queue(last, one.linkId)).toMatchObject({ deliveryId: expect.any(String) });
  expect(await queue(other, two.linkId)).toEqual({ refused: "requester_limit" });

  const over = await relay(f.owner.id, nameOf(teammates.length - 1));
  expect(over.content).toContain(`limit there (${RELAY_PER_REQUESTER_DAY} a day from the same person to everyone)`);
  expect(await f.db.select().from(surfaceDeliveries)).toHaveLength(RELAY_PER_REQUESTER_DAY);
  // Someone else still reaches the same teammate.
  const caio = await addMember(f.db, f.org.id, "member", "Caio Lima");
  expect((await relay(caio.id, nameOf(teammates.length - 1))).content).toContain("on its way");
});
