import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createMemoryRateLimiter, OutboundAddressError, verifyStandardWebhook } from "@agenteschat/adapters";
import { and, eq, rowsOf, schema, sql } from "@agenteschat/db";
import { issuedBy } from "@agenteschat/db/testing";
import {
  allowOutbound,
  allowPrivateOutbound,
  authenticateExternalAgent,
  callbackFetch,
  clearCaches,
  createChannel,
  createExternalAgent,
  deliverExternalWebhook,
  deliverWakeEvent,
  deliveryIdOf,
  drainOutbox,
  EVENT_LIMITS,
  EventError,
  type ExternalAgentPrincipal,
  enableCaches,
  grantAgentPrincipal,
  handOffExternalRun,
  outboundFetch,
  PermanentJobError,
  postAsExternalAgent,
  postPersonMessage,
  readExternalConversation,
  readExternalThread,
  readInbox,
  recordWakes,
  rotateExternalToken,
  sendTestWake,
  setAgentHold,
  subscribeEvent,
  subscriptionIdOf,
  updateExternalWebhook,
  wakeExternalInThread,
  webhookKeyOf,
} from "../src";
import { revokeAppGrants } from "../src/apps/revoke";
import { caches } from "../src/cache";
import { sha256 } from "../src/crypto";
import { callbackRequest } from "./callback-request";
import { addMember, type Fixture, setup } from "./fixtures";

/** External agents (ADR 0281): the hand-off, the inbox, and both ways a wake leaves. */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const PUBLIC_DNS = async () => ["93.184.215.14"];
const HOOK = "https://hooks.example.com/mcp-events/1";
const newSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

interface Hit {
  url: string;
  headers: Headers;
  body: string;
}

function endpoint(answer: (hit: Hit) => Response) {
  const hits: Hit[] = [];
  const fetchFake = Object.assign(
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const hit = { url: String(input), headers: new Headers(init.headers), body: String(init.body ?? "") };
      hits.push(hit);
      const parsed = JSON.parse(hit.body) as { type?: string; challenge?: string };
      if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
      return answer(hit);
    },
    { preconnect: () => {} },
  ) as typeof globalThis.fetch;
  return { fetch: fetchFake, hits };
}

async function made(webhook?: { webhookUrl: string; webhookKey: string }) {
  f = await setup();
  const out = await createExternalAgent(
    { db: f.db, keyWrappers: [f.keyWrapper], resolveHost: PUBLIC_DNS, publicUrl: "https://chat.example.com" },
    f.owner.id,
    f.org.id,
    { name: "Grok", handle: "grok", ...webhook },
  );
  const agentId = out.externalAgent.agent.id;
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId });
  const principal = (await authenticateExternalAgent(f.db, `Bearer ${out.token}`)) as ExternalAgentPrincipal;
  return { agentId, principal };
}

const say = (body: string, threadId?: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body,
    ...(threadId ? { threadId } : {}),
  });

const traffic = () => ({ db: f.db, pubsub: f.pubsub, rateLimiter: createMemoryRateLimiter() });

describe("ids", () => {
  test("a subscription's id is its key's; an event's id is header-safe and differs per subscription", () => {
    const a = subscriptionIdOf("token:x", HOOK, "agent.wake", {});
    expect(a).toBe(subscriptionIdOf("token:x", HOOK, "agent.wake", {}));
    expect(a).not.toBe(subscriptionIdOf("grant:y", HOOK, "agent.wake", {}));
    const one = deliveryIdOf(a, "wake-1");
    expect(one).toMatch(/^evt_[A-Za-z0-9_-]{22}$/);
    expect(one).not.toBe(deliveryIdOf(subscriptionIdOf("grant:y", HOOK, "agent.wake", {}), "wake-1"));
  });
});

describe("the hand-off", () => {
  test("a mention's run ends without a model call; messages it took meanwhile are wakes too, never handed on", async () => {
    const { agentId } = await made();
    const posted = await say("@grok first");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agentId));
    expect(run).toBeDefined();
    // A second message reaches the queued run before it is executed.
    const second = await say("@grok and second");
    expect(await handOffExternalRun({ db: f.db, pubsub: f.pubsub }, run?.id as string)).toBe(true);
    const [ended] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run?.id as string));
    expect(ended).toMatchObject({ status: "done", turns: 0, pendingMessageIds: [] });
    expect(f.provider.calls).toHaveLength(0);
    const inbox = await readInbox(f.db, f.org.id, agentId, {});
    expect(inbox.items.map((w) => w.message_id)).toContain(posted.id);
    // The second came either into that run's inbox or as a run of its own: either way it wakes the agent once.
    await drainOutbox(f.db, f.handlers);
    const all = await readInbox(f.db, f.org.id, agentId, {});
    expect(all.items.filter((w) => w.message_id === second.id)).toHaveLength(1);
  });

  test("another agent's run is not touched", async () => {
    await made();
    await say("@dev hello");
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
    expect(await handOffExternalRun({ db: f.db }, run?.id as string)).toBe(false);
  });
});

describe("posting as the agent", () => {
  test("an answer to a wake carries its hop and stretch; in a channel it goes under the message", async () => {
    const { agentId, principal } = await made();
    const asked = await say("@grok what's new?");
    await drainOutbox(f.db, f.handlers);
    const [wake] = await f.db
      .select()
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    const out = await postAsExternalAgent(traffic(), principal, { replyTo: asked.id, text: "All quiet." });
    const [row] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, out.message.id));
    expect(row).toMatchObject({ threadId: asked.id, hop: wake?.hop, authorAgentId: agentId });
  });

  test("a read-only connection can't post", async () => {
    const { principal } = await made();
    const asked = await say("@grok hi");
    await expect(
      postAsExternalAgent(traffic(), { ...principal, scopes: ["read"] }, { replyTo: asked.id, text: "x" }),
    ).rejects.toThrow();
  });

  test("an agent's reply in its thread never wakes it (two external agents can't wake each other forever)", async () => {
    const { agentId } = await made();
    const root = await say("@grok start");
    await drainOutbox(f.db, f.handlers);
    const woken = await wakeExternalInThread(f.db, {
      id: Bun.randomUUIDv7(),
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      authorType: "agent",
      mentionedAgentIds: [],
      mentionedUserIds: [],
    });
    expect(woken).toBe(0);
    const wakes = await f.db
      .select()
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    expect(wakes).toHaveLength(1);
  });
});

describe("MCP event delivery", () => {
  async function subscribed(answer: (hit: Hit) => Response) {
    const { agentId, principal } = await made();
    const out = endpoint(answer);
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      fetch: out.fetch,
      rateLimiter: createMemoryRateLimiter(),
      resolveHost: PUBLIC_DNS,
    };
    const secret = newSecret();
    const sub = await subscribeEvent(deps, principal, {
      name: "agent.wake",
      arguments: {},
      delivery: { mode: "webhook", url: HOOK, secret },
    });
    return { agentId, principal, deps, out, secret, sub };
  }

  async function wake(agentId: string) {
    const posted = await say("@grok ping");
    const [id] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: posted.id, channelId: f.general.id, threadRootId: null, reason: "mention" }],
        hop: 1,
        stretchId: null,
      }),
    );
    return id as string;
  }

  test("a 5xx is tried again; a 413 is final", async () => {
    let status = 503;
    const { agentId, deps, sub } = await subscribed(() => new Response("", { status }));
    const id = await wake(agentId);
    await expect(deliverWakeEvent(deps, sub.id, id)).rejects.toThrow("503");
    status = 413;
    await expect(deliverWakeEvent(deps, sub.id, id)).rejects.toBeInstanceOf(PermanentJobError);
    const [row] = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(row).toMatchObject({ lastError: "http_4xx", active: true });
  });

  test("failing for over an hour suspends delivery until a refresh", async () => {
    const { agentId, deps, sub, principal, secret } = await subscribed(() => new Response("", { status: 500 }));
    await f.db
      .update(schema.mcpEventSubscriptions)
      .set({ failedSince: new Date(Date.now() - 2 * 3600_000) })
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    const id = await wake(agentId);
    await expect(deliverWakeEvent(deps, sub.id, id)).rejects.toThrow();
    const [suspended] = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(suspended?.active).toBe(false);
    const refreshed = await subscribeEvent(deps, principal, {
      name: "agent.wake",
      arguments: {},
      delivery: { url: HOOK, secret },
    });
    expect(refreshed.deliveryStatus).toMatchObject({ active: true, lastError: "http_5xx" });
  });

  test("a new secret on refresh signs alongside the old one for a while", async () => {
    const { agentId, deps, sub, principal, secret, out } = await subscribed(() => new Response("ok"));
    const next = newSecret();
    await subscribeEvent(deps, principal, { name: "agent.wake", arguments: {}, delivery: { url: HOOK, secret: next } });
    const id = await wake(agentId);
    await deliverWakeEvent(deps, sub.id, id);
    const hit = out.hits.at(-1) as Hit;
    expect(verifyStandardWebhook(secret, hit.headers, hit.body)).toBe(true);
    expect(verifyStandardWebhook(next, hit.headers, hit.body)).toBe(true);
  });

  test("a revoked connection's subscription ends at its next delivery", async () => {
    const { agentId, deps, sub } = await subscribed(() => new Response("ok"));
    const [grant] = await f.db
      .insert(schema.appGrants)
      .values({
        orgId: f.org.id,
        userId: f.owner.id,
        kind: "oauth",
        displayKind: "https",
        displayName: "ChatGPT",
        scopes: ["read", "write"],
        agentId,
        revokedAt: new Date(),
      })
      .returning();
    await f.db
      .update(schema.mcpEventSubscriptions)
      .set({ grantId: grant?.id })
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    await deliverWakeEvent(deps, sub.id, await wake(agentId));
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(and(eq(schema.mcpEventSubscriptions.agentId, agentId)));
    expect(left).toHaveLength(0);
  });
});

describe("the outgoing webhook", () => {
  test("a 404 is final; a 429 is tried again; the outcome shows on its settings", async () => {
    const { agentId } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
    let status = 429;
    const out = endpoint(() => new Response("", { status }));
    const deps = { db: f.db, keyWrappers: [f.keyWrapper], fetch: out.fetch, publicUrl: "https://chat.example.com" };
    const posted = await say("@grok hi");
    const [id] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: posted.id, channelId: f.general.id, threadRootId: null, reason: "mention" }],
        hop: 1,
        stretchId: null,
      }),
    );
    await expect(deliverExternalWebhook(deps, agentId, id as string)).rejects.toThrow("429");
    status = 404;
    await expect(deliverExternalWebhook(deps, agentId, id as string)).rejects.toBeInstanceOf(PermanentJobError);
    expect(out.hits[0]?.headers.get("authorization")).toBe("Bearer k-123456");
    const [row] = await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    expect(row?.webhookLastError).toBe("http_404");
  });
});

/** A wake recorded for this agent on a new message of the owner's in #general. */
async function wakeOn(agentId: string, body = "@grok ping") {
  const posted = await say(body);
  const [id] = await f.db.transaction((tx) =>
    recordWakes(tx, {
      orgId: f.org.id,
      agentId,
      wakes: [{ messageId: posted.id, channelId: f.general.id, threadRootId: null, reason: "mention" }],
      hop: 1,
      stretchId: null,
    }),
  );
  return { wakeId: id as string, messageId: posted.id };
}

/** A connection as the agent (`app_grants.agent_id`) made by this person, with an access token, as `/mcp` reads it. */
async function connectedAs(userId: string, agentId: string) {
  const [grant] = await f.db
    .insert(schema.appGrants)
    .values({
      orgId: f.org.id,
      userId,
      kind: "oauth",
      displayKind: "https",
      displayName: "ChatGPT",
      scopes: ["read", "write"],
      agentId,
    })
    .returning();
  const token = await mintAccess(grant?.id as string);
  const asGrant = (await grantAgentPrincipal(
    f.db,
    grant as schema.AppGrant,
    ["read", "write"],
    token,
  )) as ExternalAgentPrincipal;
  return { grant: grant as schema.AppGrant, asGrant };
}

/** An access token of this grant, stored as the code exchange stores one. */
async function mintAccess(grantId: string) {
  const [token] = await f.db
    .insert(schema.appTokens)
    .values({
      orgId: f.org.id,
      grantId,
      kind: "access",
      tokenHash: sha256(`agxa_${randomBytes(16).toString("hex")}`),
      familyId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600_000),
    })
    .returning({ id: schema.appTokens.id });
  return token?.id as string;
}

const eventDeps = (fetch: typeof globalThis.fetch) => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  fetch,
  rateLimiter: createMemoryRateLimiter(),
  resolveHost: PUBLIC_DNS,
});

async function subscribe(principal: ExternalAgentPrincipal, fetch: typeof globalThis.fetch) {
  return subscribeEvent(eventDeps(fetch), principal, {
    name: "agent.wake",
    arguments: {},
    delivery: { mode: "webhook", url: HOOK, secret: newSecret() },
  });
}

describe("who may read a wake", () => {
  test("a wake in a conversation it left is never shown in its inbox nor sent anywhere", async () => {
    const { agentId, principal } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, out.fetch);
    const { wakeId } = await wakeOn(agentId, "@grok the secret plan");
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, f.general.id), eq(schema.channelMembers.agentId, agentId)));
    const before = out.hits.length;
    expect((await readInbox(f.db, f.org.id, agentId, {})).items).toHaveLength(0);
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, wakeId);
    await deliverExternalWebhook(
      { db: f.db, keyWrappers: [f.keyWrapper], fetch: out.fetch, publicUrl: "https://chat.example.com" },
      agentId,
      wakeId,
    );
    expect(out.hits.length).toBe(before);
  });
});

describe("before each delivery", () => {
  test("a held agent's wakes wait: neither its events nor its webhook are sent", async () => {
    const { agentId, principal } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, out.fetch);
    const { wakeId } = await wakeOn(agentId);
    await setAgentHold(f.db, f.org.id, agentId, { held: true, reason: null });
    const before = out.hits.length;
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, wakeId);
    await deliverExternalWebhook(
      { db: f.db, keyWrappers: [f.keyWrapper], fetch: out.fetch, publicUrl: "https://chat.example.com" },
      agentId,
      wakeId,
    );
    expect(out.hits.length).toBe(before);
    // Its inbox still has it.
    expect((await readInbox(f.db, f.org.id, agentId, {})).items.map((w) => w.wake_id)).toEqual([wakeId]);
  });

  test("a connection whose person no longer manages agents gets no events", async () => {
    const { agentId } = await made();
    const admin = await addMember(f.db, f.org.id, "admin", "ana");
    const { asGrant } = await connectedAs(admin.id, agentId);
    expect(asGrant).not.toBeNull();
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(asGrant, out.fetch);
    const first = await wakeOn(agentId, "@grok one");
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, first.wakeId);
    const delivered = out.hits.length;
    expect(delivered).toBe(2);
    // Ana is an admin no more: the connection doesn't act as the agent, so nothing is sent to it.
    await f.db
      .delete(schema.organizationMemberRoles)
      .where(
        and(eq(schema.organizationMemberRoles.orgId, f.org.id), eq(schema.organizationMemberRoles.userId, admin.id)),
      );
    caches.membership.deletePrefix(`${f.org.id}:`);
    const second = await wakeOn(agentId, "@grok two");
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, second.wakeId);
    expect(out.hits.length).toBe(delivered);
  });

  test("revoking a connection as the agent ends its subscriptions in the same transaction", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    await subscribe(asGrant, endpoint(() => new Response("ok")).fetch);
    await f.db.transaction((tx) =>
      revokeAppGrants(tx, eq(schema.appGrants.id, grant?.id as string), { type: "person", id: f.owner.id }),
    );
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.agentId, agentId));
    expect(left).toHaveLength(0);
  });
});

describe("callback addresses", () => {
  test("callbacks are pinned and checked even where private endpoints are on", async () => {
    allowPrivateOutbound(true);
    try {
      // The model endpoints' fetch is the plain one there; a callback's never is.
      expect(outboundFetch()).toBe(fetch);
      const callback = callbackFetch({ resolveHost: async () => ["10.0.0.7"] });
      await expect(callback("https://hooks.example.com/x", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(
        OutboundAddressError,
      );
    } finally {
      allowPrivateOutbound(false);
    }
  });

  test("a webhook moved to another origin needs its key again; the kept key opens only for its own origin", async () => {
    const { agentId } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      resolveHost: PUBLIC_DNS,
      publicUrl: "https://chat.example.com",
    };
    await expect(
      updateExternalWebhook(deps, f.owner.id, f.org.id, agentId, { webhookUrl: "https://evil.example.net/r/1" }),
    ).rejects.toThrow("needs its key");
    // Another path on the same origin keeps it.
    await updateExternalWebhook(deps, f.owner.id, f.org.id, agentId, { webhookUrl: "https://bot.example.com/r/2" });
    const [row] = await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    expect(await webhookKeyOf([f.keyWrapper], row as typeof schema.externalAgents.$inferSelect)).toBe("k-123456");
    // Moved behind its back (straight in the table), the key doesn't open for the new origin.
    await expect(
      webhookKeyOf([f.keyWrapper], {
        ...(row as typeof schema.externalAgents.$inferSelect),
        webhookUrl: "https://evil.example.net/r/1",
      }),
    ).rejects.toThrow();
  });
});

describe("posting once per key", () => {
  test("two calls with one key at once post one message, and both get it", async () => {
    const { agentId, principal } = await made();
    const asked = await say("@grok hi");
    const deps = traffic();
    const [a, b] = await Promise.all([
      postAsExternalAgent(deps, principal, { replyTo: asked.id, text: "Once.", idempotencyKey: "wake-1" }),
      postAsExternalAgent(deps, principal, { replyTo: asked.id, text: "Once.", idempotencyKey: "wake-1" }),
    ]);
    expect(a.message.id).toBe(b.message.id);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    const mine = await f.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, agentId));
    expect(mine).toHaveLength(1);
  });
});

describe("the inbox cursor", () => {
  test("a wake whose id sorts before the cursor (made before a slow commit) is still read after it", async () => {
    const { agentId } = await made();
    const early = Bun.randomUUIDv7();
    const one = await wakeOn(agentId, "@grok one");
    const page = await readInbox(f.db, f.org.id, agentId, {});
    expect(page.items.map((w) => w.wake_id)).toEqual([one.wakeId]);
    // Committed after the read, though its id was taken before the first wake's.
    const late = await wakeOn(agentId, "@grok two");
    await f.db
      .update(schema.externalAgentWakes)
      .set({ id: early })
      .where(eq(schema.externalAgentWakes.id, late.wakeId));
    const next = await readInbox(f.db, f.org.id, agentId, { after: page.next_cursor });
    expect(next.items.map((w) => w.message_id)).toEqual([late.messageId]);
    // A wake's id still works as a cursor.
    const byId = await readInbox(f.db, f.org.id, agentId, { after: one.wakeId });
    expect(byId.items.map((w) => w.message_id)).toEqual([late.messageId]);
  });
});

describe("real MCP dispatch", () => {
  test.each(["already held", "held during DNS", "held during TLS"] as const)(
    "a real MCP wake %s preserves delivery health",
    async (when) => {
      const { agentId, principal } = await made();
      const sub = await subscribe(principal, endpoint(() => new Response("ok")).fetch);
      const { wakeId } = await wakeOn(agentId);
      const failedSince = new Date(Date.now() - 2 * EVENT_LIMITS.suspendAfterMs);
      await f.db
        .update(schema.mcpEventSubscriptions)
        .set({ failedSince, lastError: "timeout" })
        .where(eq(schema.mcpEventSubscriptions.id, sub.id));
      const hold = () => setAgentHold(f.db, f.org.id, agentId, { held: true, reason: null });
      if (when === "already held") await hold();
      let dials = 0;
      const receiver = callbackRequest(async () => {
        await hold();
        throw new Error("TLS failed");
      });
      const callback = callbackFetch({
        resolveHost: async () => {
          dials++;
          if (when === "held during TLS") return PUBLIC_DNS();
          await hold();
          throw new Error("DNS failed");
        },
        request: receiver.request,
      });
      await deliverWakeEvent(eventDeps(callback), sub.id, wakeId);
      expect(dials).toBe(when === "already held" ? 0 : 1);
      expect(receiver.writes).toHaveLength(0);
      const [current] = await f.db
        .select()
        .from(schema.mcpEventSubscriptions)
        .where(eq(schema.mcpEventSubscriptions.id, sub.id));
      expect(current).toMatchObject({ active: true, failedSince, lastError: "timeout", lastDeliveryAt: null });
    },
  );

  test("a hold committed during DNS prevents the event from leaving", async () => {
    const { agentId, principal } = await made();
    const sub = await subscribe(principal, endpoint(() => new Response("ok")).fetch);
    const receiver = callbackRequest();
    const callback = callbackFetch({
      resolveHost: async () => {
        await setAgentHold(f.db, f.org.id, agentId, { held: true, reason: null });
        return PUBLIC_DNS();
      },
      request: receiver.request,
    });
    await deliverWakeEvent(eventDeps(callback), sub.id, (await wakeOn(agentId)).wakeId);
    expect(receiver.writes).toHaveLength(0);
  });

  test("an OAuth disconnect during TLS prevents a real event from leaving", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const sub = await subscribe(asGrant, endpoint(() => new Response("ok")).fetch);
    const receiver = callbackRequest(() =>
      f.db.transaction((tx) =>
        revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id }),
      ),
    );
    const callback = callbackFetch({ resolveHost: PUBLIC_DNS, request: receiver.request });
    await deliverWakeEvent(eventDeps(callback), sub.id, (await wakeOn(agentId)).wakeId);
    expect(receiver.writes).toHaveLength(0);
  });

  test("a response from the previous subscription cannot mark a refreshed one", async () => {
    const { agentId, principal } = await made();
    const verify = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, verify.fetch);
    const fetch = Object.assign(
      async () => {
        await subscribe(principal, verify.fetch);
        return new Response(null, { status: 503 });
      },
      { preconnect() {} },
    );
    await expect(deliverWakeEvent(eventDeps(fetch), sub.id, (await wakeOn(agentId)).wakeId)).rejects.toThrow("503");
    const [current] = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(current?.lastError).toBeNull();
    expect(current?.failedSince).toBeNull();
  });
});

describe("subscription health", () => {
  test("a refresh keeps the last real challenge's time; past 24 hours the endpoint is challenged again", async () => {
    const { principal } = await made();
    const out = endpoint(() => new Response("ok"));
    const secret = newSecret();
    const params = { name: "agent.wake", arguments: {}, delivery: { url: HOOK, secret } };
    const sub = await subscribeEvent(eventDeps(out.fetch), principal, params);
    const challenged = new Date(Date.now() - 23 * 3600_000);
    await f.db
      .update(schema.mcpEventSubscriptions)
      .set({ verifiedAt: challenged })
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    await subscribeEvent(eventDeps(out.fetch), principal, params);
    const [kept] = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(kept?.verifiedAt?.getTime()).toBe(challenged.getTime());
    expect(out.hits.filter((h) => h.body.includes('"verification"'))).toHaveLength(1);
    await f.db
      .update(schema.mcpEventSubscriptions)
      .set({ verifiedAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    await subscribeEvent(eventDeps(out.fetch), principal, params);
    expect(out.hits.filter((h) => h.body.includes('"verification"'))).toHaveLength(2);
  });

  test("a 410 ends that delivery only: it doesn't count against the subscription", async () => {
    const { agentId, principal } = await made();
    const out = endpoint(() => new Response("", { status: 410 }));
    const sub = await subscribe(principal, out.fetch);
    await f.db
      .update(schema.mcpEventSubscriptions)
      .set({ failedSince: new Date(Date.now() - 2 * 3600_000), lastError: "http_5xx" })
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    const { wakeId } = await wakeOn(agentId);
    await expect(deliverWakeEvent(eventDeps(out.fetch), sub.id, wakeId)).rejects.toBeInstanceOf(PermanentJobError);
    const [row] = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(row).toMatchObject({ active: true, lastError: "http_5xx" });
  });
});

describe("a mission's thread", () => {
  test("only its owner and deciders wake its external agent there; a read-only participant's reply doesn't", async () => {
    const { agentId, principal } = await made();
    const root = await postAsExternalAgent(traffic(), principal, { channelId: f.general.id, text: "Mission plan." });
    await f.db.insert(schema.missions).values({
      orgId: f.org.id,
      agentId,
      channelId: f.general.id,
      threadRootId: root.message.id,
      ownerId: f.owner.id,
      title: "Stores",
      goal: "Check the stores",
      mainSessionId: crypto.randomUUID(),
    });
    const reader = await addMember(f.db, f.org.id, "member", "bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: reader.id });
    await drainOutbox(f.db, f.handlers);
    const readOnly = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, reader.id, f.org.id, f.general.id, {
      body: "Looks good",
      threadId: root.message.id,
    });
    const owners = await say("Go ahead", root.message.id);
    await drainOutbox(f.db, f.handlers);
    const wakes = await f.db
      .select({ messageId: schema.externalAgentWakes.messageId })
      .from(schema.externalAgentWakes)
      .where(eq(schema.externalAgentWakes.agentId, agentId));
    const woke = wakes.map((w) => w.messageId);
    expect(woke).toContain(owners.id);
    expect(woke).not.toContain(readOnly.id);
  });
});

/** Second review of PR 3 (ADR 0281): each case fails without its fix. */
describe("callbacks reach only the public internet", () => {
  test("the operator's private hosts and ranges never open a callback: not when it is named, not when it is sent", async () => {
    const { agentId, principal } = await made();
    allowOutbound({ hosts: ["hooks.example.com", "*.example.com"], cidrs: ["10.0.0.0/8"] });
    try {
      const callback = callbackFetch({ resolveHost: async () => ["10.0.0.7"] });
      await expect(callback(HOOK, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(OutboundAddressError);
      const out = endpoint(() => new Response("ok"));
      const privateDns = async () => ["10.0.0.7"];
      const refused = await subscribeEvent({ ...eventDeps(out.fetch), resolveHost: privateDns }, principal, {
        name: "agent.wake",
        arguments: {},
        delivery: { mode: "webhook", url: HOOK, secret: newSecret() },
      }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(EventError);
      expect((refused as EventError).code).toBe(-32602);
      expect(out.hits).toHaveLength(0);
      await expect(
        updateExternalWebhook(
          { db: f.db, keyWrappers: [f.keyWrapper], resolveHost: privateDns, publicUrl: "https://chat.example.com" },
          f.owner.id,
          f.org.id,
          agentId,
          { webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" },
        ),
      ).rejects.toThrow();
    } finally {
      allowOutbound();
    }
  });
});

describe("a subscription and the credentials that made it", () => {
  const params = () => ({ name: "agent.wake", arguments: {}, delivery: { url: HOOK, secret: newSecret() } });

  test("a token rotated while its subscription is being verified leaves no subscription behind", async () => {
    const { agentId, principal } = await made();
    const out = endpoint(() => new Response("ok"));
    const rotating = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        await rotateExternalToken({ db: f.db, keyWrappers: [f.keyWrapper] }, f.owner.id, f.org.id, agentId);
        return out.fetch(input, init);
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    await expect(subscribeEvent(eventDeps(rotating), principal, params())).rejects.toBeInstanceOf(EventError);
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.agentId, agentId));
    expect(left).toHaveLength(0);
  });

  test("a connection revoked while its subscription is being verified leaves no subscription behind", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    const revoking = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        await f.db.transaction((tx) =>
          revokeAppGrants(tx, eq(schema.appGrants.id, grant?.id as string), { type: "person", id: f.owner.id }),
        );
        return out.fetch(input, init);
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    await expect(subscribeEvent(eventDeps(revoking), asGrant, params())).rejects.toBeInstanceOf(EventError);
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.agentId, agentId));
    expect(left).toHaveLength(0);
  });

  test("a token's subscription is delivered only while that token is the agent's", async () => {
    const { agentId, principal } = await made();
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, out.fetch);
    // The token changed behind its back (another server rotated it as this subscription was written).
    await f.db
      .update(schema.externalAgents)
      .set({ tokenHash: sha256("agx_another") })
      .where(eq(schema.externalAgents.agentId, agentId));
    const before = out.hits.length;
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, (await wakeOn(agentId)).wakeId);
    expect(out.hits.length).toBe(before);
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(left).toHaveLength(0);
  });

  test("a hold or a lost right set by another process stops the next delivery at once, past every cache", async () => {
    enableCaches(true);
    try {
      const { agentId, principal } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
      const admin = await addMember(f.db, f.org.id, "admin", "ana");
      const { asGrant } = await connectedAs(admin.id, agentId);
      const out = endpoint(() => new Response("ok"));
      const byToken = await subscribe(principal, out.fetch);
      const byGrant = await subscribe(asGrant, out.fetch);
      const hook = { db: f.db, keyWrappers: [f.keyWrapper], fetch: out.fetch, publicUrl: "https://chat.example.com" };
      const first = await wakeOn(agentId, "@grok one");
      await deliverWakeEvent(eventDeps(out.fetch), byGrant.id, first.wakeId);
      await deliverWakeEvent(eventDeps(out.fetch), byToken.id, first.wakeId);
      await deliverExternalWebhook(hook, agentId, first.wakeId);
      const delivered = out.hits.length;
      // Ana stops managing agents, straight in the table: this process's cached membership says she still does.
      await f.db
        .delete(schema.organizationMemberRoles)
        .where(
          and(eq(schema.organizationMemberRoles.orgId, f.org.id), eq(schema.organizationMemberRoles.userId, admin.id)),
        );
      const second = await wakeOn(agentId, "@grok two");
      await deliverWakeEvent(eventDeps(out.fetch), byGrant.id, second.wakeId);
      expect(out.hits.length).toBe(delivered);
      // Held by another server: this process's cached standing says it isn't.
      await f.db.update(schema.agents).set({ operatorHoldAt: new Date() }).where(eq(schema.agents.id, agentId));
      await deliverWakeEvent(eventDeps(out.fetch), byToken.id, second.wakeId);
      await deliverExternalWebhook(hook, agentId, second.wakeId);
      expect(out.hits.length).toBe(delivered);
    } finally {
      enableCaches(false);
      clearCaches();
    }
  });
});

describe("a key used again", () => {
  test("for another conversation, it is refused, never answered with the first post", async () => {
    const { agentId, principal } = await made();
    const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "ops" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: other.id, agentId });
    const deps = traffic();
    await postAsExternalAgent(deps, principal, { channelId: f.general.id, text: "In general.", idempotencyKey: "k1" });
    // It leaves #general: the key's post there is no longer its to read.
    await f.db
      .delete(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, f.general.id), eq(schema.channelMembers.agentId, agentId)));
    await expect(
      postAsExternalAgent(deps, principal, { channelId: other.id, text: "In ops.", idempotencyKey: "k1" }),
    ).rejects.toThrow("another conversation");
  });

  test("its post deleted since, it is not handed back", async () => {
    const { principal } = await made();
    const deps = traffic();
    const first = await postAsExternalAgent(deps, principal, {
      channelId: f.general.id,
      text: "Once.",
      idempotencyKey: "k2",
    });
    await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, first.message.id));
    await expect(
      postAsExternalAgent(deps, principal, { channelId: f.general.id, text: "Once.", idempotencyKey: "k2" }),
    ).rejects.toThrow("not found");
  });
});

describe("a thread reply wakes only for who may talk to it", () => {
  test("a member outside the agent's audience doesn't wake it by replying in its thread", async () => {
    const { agentId, principal } = await made();
    const root = await postAsExternalAgent(traffic(), principal, { channelId: f.general.id, text: "Ask me." });
    await f.db
      .update(schema.agents)
      .set({ audienceMode: "people", audienceUserIds: [f.owner.id] })
      .where(eq(schema.agents.id, agentId));
    const outsider = await addMember(f.db, f.org.id, "member", "bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: outsider.id });
    await drainOutbox(f.db, f.handlers);
    const theirs = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, outsider.id, f.org.id, f.general.id, {
      body: "Hey you",
      threadId: root.message.id,
    });
    const owners = await say("And me", root.message.id);
    await drainOutbox(f.db, f.handlers);
    const woke = (
      await f.db
        .select({ messageId: schema.externalAgentWakes.messageId })
        .from(schema.externalAgentWakes)
        .where(eq(schema.externalAgentWakes.agentId, agentId))
    ).map((w) => w.messageId);
    expect(woke).toContain(owners.id);
    expect(woke).not.toContain(theirs.id);
  });
});

describe("its webhook edited twice at once", () => {
  test("the kept key always opens for the address it is stored with", async () => {
    const { agentId } = await made({ webhookUrl: "https://bot.example.com/r/1", webhookKey: "k-123456" });
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      resolveHost: PUBLIC_DNS,
      publicUrl: "https://chat.example.com",
    };
    await Promise.allSettled([
      updateExternalWebhook(deps, f.owner.id, f.org.id, agentId, {
        webhookUrl: "https://other.example.net/r/1",
        webhookKey: "k-999999",
      }),
      updateExternalWebhook(deps, f.owner.id, f.org.id, agentId, { webhookUrl: "https://bot.example.com/r/2" }),
    ]);
    const [row] = await f.db.select().from(schema.externalAgents).where(eq(schema.externalAgents.agentId, agentId));
    expect(await webhookKeyOf([f.keyWrapper], row as typeof schema.externalAgents.$inferSelect)).toMatch(/^k-/);
  });
});

describe("a wake's access and words, read together", () => {
  test("a wake whose message is now in a conversation the agent isn't in is never shown", async () => {
    const { agentId } = await made();
    const { wakeId, messageId } = await wakeOn(agentId, "@grok the plan");
    const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "secret", visibility: "private" });
    await f.db.update(schema.messages).set({ channelId: other.id }).where(eq(schema.messages.id, messageId));
    expect((await readInbox(f.db, f.org.id, agentId, {})).items.map((w) => w.wake_id)).not.toContain(wakeId);
  });
});

/** Third review of PR 3 (ADR 0281): each case fails without its fix. */
describe("a confidential thread by its row, before its messages are sealed", () => {
  test("its words are never read, answered nor sent in a wake while only confidential_threads says so", async () => {
    const { agentId, principal } = await made();
    const root = await say("@grok the root");
    const reply = await say("@grok the reply holds a secret", root.id);
    // The mark committed, the seal not yet run on these (as a message written meanwhile or moved in waits for the
    // daily pass): only the thread's row says it is confidential.
    await f.db
      .insert(schema.confidentialThreads)
      .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: root.id });
    const [stored] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
    expect((stored?.meta as { confidential?: boolean } | undefined)?.confidential).toBeUndefined();
    await expect(readExternalThread(f.db, principal, { messageId: reply.id })).rejects.toThrow("not found");
    await expect(readExternalThread(f.db, principal, { messageId: root.id })).rejects.toThrow("not found");
    const timeline = await readExternalConversation(f.db, principal, { channelId: f.general.id });
    expect(timeline.messages.map((m) => m.id)).not.toContain(root.id);
    await expect(postAsExternalAgent(traffic(), principal, { replyTo: reply.id, text: "Sure." })).rejects.toThrow(
      "not found",
    );
    const [wakeId] = await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: reply.id, channelId: f.general.id, threadRootId: root.id, reason: "mention" }],
        hop: 1,
        stretchId: null,
      }),
    );
    const inbox = await readInbox(f.db, f.org.id, agentId, {});
    expect(inbox.items.find((w) => w.wake_id === wakeId)?.untrusted_snippet).toBe("");
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, out.fetch);
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, wakeId as string);
    const sent = out.hits.at(-1) as Hit;
    expect(JSON.parse(sent.body).data.untrusted_snippet).toBe("");
    expect(sent.body).not.toContain("secret");
  });
});

describe("a connection ended and made again while a request is in flight", () => {
  const params = () => ({ name: "agent.wake", arguments: {}, delivery: { url: HOOK, secret: newSecret() } });

  test("a subscription verified across a disconnect and a reconnect (same grant id) is never written", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    const cycling = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        // While the endpoint is challenged: disconnected, then connected again by its person, which keeps the grant's
        // id and leaves it live with a new token, as the consent does.
        await f.db.transaction((tx) =>
          revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id }),
        );
        await f.db
          .update(schema.appGrants)
          .set({ revokedAt: null, revokedBy: null, consentedAt: new Date() })
          .where(eq(schema.appGrants.id, grant.id));
        await mintAccess(grant.id);
        return out.fetch(input, init);
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const refused = await subscribeEvent(eventDeps(cycling), asGrant, params()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(EventError);
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.agentId, agentId));
    expect(left).toHaveLength(0);
  });

  test("a subscription of an earlier generation of its connection is never delivered", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(asGrant, out.fetch);
    // Ended and made again elsewhere without this row going (another server's write that raced the end).
    await f.db
      .update(schema.appGrants)
      .set({ generation: sql`${schema.appGrants.generation} + 1` })
      .where(eq(schema.appGrants.id, grant.id));
    const before = out.hits.length;
    await deliverWakeEvent(eventDeps(out.fetch), sub.id, (await wakeOn(agentId)).wakeId);
    expect(out.hits.length).toBe(before);
    const left = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(left).toHaveLength(0);
  });

  test("a disconnect while a delivery is being prepared stops its send", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(asGrant, out.fetch);
    const { wakeId } = await wakeOn(agentId);
    let revoked = false;
    // The signing key opens after the old authorization check: the connection ends right then.
    const revokingWrapper = {
      id: f.keyWrapper.id,
      wrap: (key: Uint8Array, aad: string) => f.keyWrapper.wrap(key, aad),
      unwrap: async (wrapped: string, aad: string) => {
        if (!revoked) {
          revoked = true;
          await f.db.transaction((tx) =>
            revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id }),
          );
        }
        return f.keyWrapper.unwrap(wrapped, aad);
      },
    };
    const before = out.hits.length;
    await deliverWakeEvent({ ...eventDeps(out.fetch), keyWrappers: [revokingWrapper] }, sub.id, wakeId);
    expect(revoked).toBe(true);
    expect(out.hits.length).toBe(before);
  });
});

describe("a test wake to a subscription (ADR 0281 §5)", () => {
  const testDeps = (fetch: typeof globalThis.fetch) => ({
    ...eventDeps(fetch),
    publicUrl: "https://chat.example.com",
  });

  test("a live OAuth connection is admitted and a disconnect during DNS stops its next test", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const receiver = endpoint(() => new Response("ok"));
    await subscribe(asGrant, receiver.fetch);
    expect((await sendTestWake(testDeps(receiver.fetch), f.owner.id, f.org.id, agentId)).results).toEqual([
      { via: "event", host: new URL(HOOK).host, status: 200, error: null },
    ]);
    const pinned = callbackRequest();
    const callback = callbackFetch({
      resolveHost: async () => {
        await f.db.transaction((tx) =>
          revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id }),
        );
        return PUBLIC_DNS();
      },
      request: pinned.request,
    });
    expect((await sendTestWake(testDeps(callback), f.owner.id, f.org.id, agentId)).results).toEqual([]);
    expect(pinned.writes).toHaveLength(0);
  });

  test("dispatch locks the OAuth user before the grant", async () => {
    const { agentId } = await made();
    const { asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    await subscribe(asGrant, out.fetch);
    const issued = await issuedBy(() => sendTestWake(testDeps(out.fetch), f.owner.id, f.org.id, agentId));
    const timeout = issued.indexOf("set local lock_timeout = '2s'");
    const membership = issued.findIndex((query) => query.includes("pg_advisory_xact_lock_shared"));
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(membership).toBeGreaterThan(timeout);
    const user = issued.findIndex((query) => query.includes('from "users"') && query.endsWith("for share"));
    const grant = issued.findIndex((query) => query.includes('from "app_grants"') && query.endsWith("for share"));
    expect(user).toBeGreaterThanOrEqual(0);
    expect(grant).toBeGreaterThan(user);
  });

  // PGlite serializes transactions on one connection. In Postgres, wait for the send to block on recovery's user row.
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    "account recovery wins while OAuth dispatch is waiting for its user",
    async () => {
      const { agentId } = await made();
      const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
      const out = endpoint(() => new Response("ok"));
      await subscribe(asGrant, out.fetch);
      const before = out.hits.length;
      const locked = Promise.withResolvers<number>();
      const revoke = Promise.withResolvers<void>();
      const recovery = f.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, f.owner.id));
        const [row] = rowsOf<{ pid: number }>(await tx.execute(sql`select pg_backend_pid() as pid`));
        locked.resolve(row?.pid ?? 0);
        await revoke.promise;
        await revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id });
      });
      const recoveringPid = await locked.promise;
      const sending = sendTestWake(testDeps(out.fetch), f.owner.id, f.org.id, agentId);
      const deadline = Date.now() + 3000;
      let overlap = false;
      try {
        do {
          const [row] = rowsOf<{ waiting: boolean }>(
            await f.db.execute(sql`
          select exists (select 1 from pg_stat_activity
          where ${recoveringPid} = any(pg_blocking_pids(pid)) and query like '%for share%') as waiting
        `),
          );
          overlap = row?.waiting ?? false;
          if (!overlap) await Bun.sleep(10);
        } while (!overlap && Date.now() < deadline);
      } finally {
        revoke.resolve();
      }
      const [, result] = await Promise.all([recovery, sending]);
      expect(overlap).toBe(true);
      expect(result.results).toEqual([]);
      expect(out.hits).toHaveLength(before);
    },
  );

  test("a disconnect while its signing keys open stops its send, as a real delivery's", async () => {
    const { agentId } = await made();
    const { grant, asGrant } = await connectedAs(f.owner.id, agentId);
    const out = endpoint(() => new Response("ok"));
    await subscribe(asGrant, out.fetch);
    let revoked = false;
    const revokingWrapper = {
      id: f.keyWrapper.id,
      wrap: (key: Uint8Array, aad: string) => f.keyWrapper.wrap(key, aad),
      unwrap: async (wrapped: string, aad: string) => {
        if (!revoked) {
          revoked = true;
          await f.db.transaction((tx) =>
            revokeAppGrants(tx, eq(schema.appGrants.id, grant.id), { type: "person", id: f.owner.id }),
          );
        }
        return f.keyWrapper.unwrap(wrapped, aad);
      },
    };
    const before = out.hits.length;
    const { results } = await sendTestWake(
      { ...testDeps(out.fetch), keyWrappers: [revokingWrapper] },
      f.owner.id,
      f.org.id,
      agentId,
    );
    expect(revoked).toBe(true);
    expect(results).toEqual([]);
    expect(out.hits.length).toBe(before);
  });

  test("a subscription whose token ended is sent nothing, and a test deletes nothing it finds", async () => {
    const { agentId, principal } = await made();
    const out = endpoint(() => new Response("ok"));
    const sub = await subscribe(principal, out.fetch);
    // Ended without its rows going (another server's write that raced the end): a real delivery deletes it.
    await f.db
      .update(schema.externalAgents)
      .set({ tokenHash: sha256("agx_another") })
      .where(eq(schema.externalAgents.agentId, agentId));
    const before = out.hits.length;
    const { results } = await sendTestWake(testDeps(out.fetch), f.owner.id, f.org.id, agentId);
    expect(results).toEqual([]);
    expect(out.hits.length).toBe(before);
    const kept = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.id, sub.id));
    expect(kept).toHaveLength(1);
  });

  test("during a rotation both secrets sign at the one timestamp the request sends", async () => {
    const { agentId, principal } = await made();
    const out = endpoint(() => new Response("ok"));
    const first = newSecret();
    const second = newSecret();
    for (const secret of [first, second])
      await subscribeEvent(eventDeps(out.fetch), principal, {
        name: "agent.wake",
        arguments: {},
        delivery: { mode: "webhook", url: HOOK, secret },
      });
    const [sub] = await f.db.select().from(schema.mcpEventSubscriptions);
    const { wakeId } = await wakeOn(agentId);
    let tick = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => (tick += 1000));
    try {
      await deliverWakeEvent(eventDeps(out.fetch), sub?.id as string, wakeId);
    } finally {
      clock.mockRestore();
    }
    const hit = out.hits.at(-1) as Hit;
    expect((hit.headers.get("webhook-signature") as string).split(" ")).toHaveLength(2);
    const sentAt = Number(hit.headers.get("webhook-timestamp")) * 1000;
    expect(verifyStandardWebhook(first, hit.headers, hit.body, sentAt)).toBe(true);
    expect(verifyStandardWebhook(second, hit.headers, hit.body, sentAt)).toBe(true);
  });
});

describe("subscriptions at the cap at once", () => {
  test("two new subscriptions verified together never take the principal past its cap", async () => {
    const { agentId, principal } = await made();
    const now = new Date();
    const sealed = { secretCiphertext: "x", secretWrappedDataKey: "x", secretKekId: "x" };
    await f.db.insert(schema.mcpEventSubscriptions).values(
      Array.from({ length: EVENT_LIMITS.perPrincipal - 1 }, (_, i) => ({
        id: `sub_existing_${i}`,
        orgId: f.org.id,
        agentId,
        principal: principal.principal,
        name: "agent.wake",
        url: `https://hooks.example.com/existing/${i}`,
        ...sealed,
        verifiedAt: now,
        expiresAt: new Date(now.getTime() + 3600_000),
      })),
    );
    // Both requests counted before either was verified, then both verified before either wrote.
    let waiting = 0;
    let release: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    const out = endpoint(() => new Response("ok"));
    const barrier = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        waiting += 1;
        if (waiting === 2) release();
        await together;
        return out.fetch(input, init);
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch;
    const results = await Promise.allSettled(
      ["https://hooks.example.com/new/a", "https://hooks.example.com/new/b"].map((url) =>
        subscribeEvent(eventDeps(barrier), principal, {
          name: "agent.wake",
          arguments: {},
          delivery: { url, secret: newSecret() },
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const live = await f.db
      .select()
      .from(schema.mcpEventSubscriptions)
      .where(eq(schema.mcpEventSubscriptions.principal, principal.principal));
    expect(live).toHaveLength(EVENT_LIMITS.perPrincipal);
  });
});

describe("a key used again after its post moved", () => {
  test("a post a moderator moved into a thread is not handed back for the timeline it was asked for", async () => {
    const { principal } = await made();
    const deps = traffic();
    const root = await say("Topic");
    const first = await postAsExternalAgent(deps, principal, {
      channelId: f.general.id,
      text: "In the timeline.",
      idempotencyKey: "k3",
    });
    // "Tirar do canal": the range, its post included, now lives in the thread.
    await f.db.update(schema.messages).set({ threadId: root.id }).where(eq(schema.messages.id, first.message.id));
    await expect(
      postAsExternalAgent(deps, principal, { channelId: f.general.id, text: "In the timeline.", idempotencyKey: "k3" }),
    ).rejects.toThrow("not found");
  });
});

/** The rollback blocks of ADR 0281, read from it and run as written. */
function adrRollbackSql() {
  const adr = readFileSync(new URL("../../../docs/adr/0281-external-agents.md", import.meta.url), "utf8");
  const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)]
    .map((m) => (m[1] ?? "").replace(/^ {2}/gm, ""))
    .filter((b) => b.includes("rollback.external_agent"));
  const rollback = blocks.find((b) => b.includes("operator_hold_at = now()"));
  const restore = blocks.find((b) => b.includes("operator_hold_at = NULL"));
  if (!rollback || !restore) throw new Error("ADR 0281's rollback blocks not found");
  // Statements end with `;` at a line's end; a DO block's body ($$ … $$) is one with it.
  const statements = (block: string) =>
    block
      .split(/;\n/)
      .reduce<string[]>((out, part) => {
        const last = out.at(-1);
        if (last !== undefined && (last.match(/\$\$/g) ?? []).length % 2 === 1)
          out[out.length - 1] = `${last};\n${part}`;
        else out.push(part);
        return out;
      }, [])
      .map((x) => x.trim().replace(/;$/, ""))
      .filter(Boolean);
  return { rollback: statements(rollback), restore: statements(restore) };
}

describe("a rollback to a server without external agents, and back", () => {
  test("the agents' connections leave what the previous server's consent and code exchange pick, and come back", async () => {
    const { agentId } = await made();
    const run = (list: string[]) =>
      f.db.transaction(async (tx) => {
        for (const statement of list) await tx.execute(sql.raw(statement));
      });
    await f.db.insert(schema.oauthAppClients).values([
      { id: "c1", kind: "dcr", redirectUris: ["https://chatgpt.com/cb"] },
      { id: "c2", kind: "dcr", redirectUris: ["https://claude.ai/cb"] },
    ]);
    const grantRow = (clientId: string, agent: string | null) => ({
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "oauth" as const,
      clientId,
      displayKind: "https" as const,
      displayName: clientId,
      scopes: ["read", "write"],
      agentId: agent,
    });
    const [person, viaC1, viaC2] = await f.db
      .insert(schema.appGrants)
      .values([grantRow("c1", null), grantRow("c1", agentId), grantRow("c2", agentId)])
      .returning();
    const ids = { person: person?.id as string, viaC1: viaC1?.id as string, viaC2: viaC2?.id as string };
    const token = await mintAccess(ids.viaC1);
    await f.db.insert(schema.mcpEventSubscriptions).values({
      id: "sub_rollback",
      orgId: f.org.id,
      agentId,
      principal: `grant:${ids.viaC1}`,
      grantId: ids.viaC1,
      grantGeneration: 0,
      name: "agent.wake",
      url: HOOK,
      secretCiphertext: "x",
      secretWrappedDataKey: "x",
      secretKekId: "x",
      verifiedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const { rollback, restore } = adrRollbackSql();
    await run(rollback);
    await run(rollback);
    // The previous server's consent and code exchange: (person, workspace, app, kind 'oauth'), agent_id unknown.
    const picked = await f.db
      .select({ id: schema.appGrants.id })
      .from(schema.appGrants)
      .where(
        and(
          eq(schema.appGrants.userId, f.owner.id),
          eq(schema.appGrants.orgId, f.org.id),
          eq(schema.appGrants.clientId, "c1"),
          eq(schema.appGrants.kind, "oauth"),
        ),
      );
    expect(picked.map((g) => g.id)).toEqual([ids.person]);
    const [held] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(held?.operatorHoldReason).toBe("rollback.external_agent");
    // Meanwhile a newer server connected ChatGPT as the agent again (its consent found no 'oauth' row for it).
    const [again] = await f.db.insert(schema.appGrants).values(grantRow("c1", agentId)).returning();
    await run(restore);
    const rows = new Map(
      (await f.db.select().from(schema.appGrants).where(eq(schema.appGrants.orgId, f.org.id))).map((g) => [g.id, g]),
    );
    expect(rows.get(ids.viaC2)).toMatchObject({ kind: "oauth", revokedAt: null, generation: 0 });
    expect(rows.get(again?.id as string)).toMatchObject({ kind: "oauth", revokedAt: null });
    expect(rows.get(ids.viaC1)).toMatchObject({ kind: "token", generation: 1 });
    expect(rows.get(ids.viaC1)?.revokedAt).not.toBeNull();
    expect(rows.get(ids.person)).toMatchObject({ kind: "oauth", revokedAt: null });
    const [old] = await f.db.select().from(schema.appTokens).where(eq(schema.appTokens.id, token));
    expect(old?.revokedAt).not.toBeNull();
    expect(await f.db.select().from(schema.mcpEventSubscriptions)).toHaveLength(0);
    const [lifted] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(lifted?.operatorHoldAt).toBeNull();
  });
});

describe("held words (ADR 0283 §13)", () => {
  test("a held message wakes the external agent as a signal only, and it reads none of its words", async () => {
    const { agentId, principal } = await made();
    const { audienceOfAnchors } = await import("../src/personal-agents/reach");
    const everyone = await audienceOfAnchors(f.db, f.org.id, [f.general.id]);
    // Words held to an audience (a relayed personal agent's answer, here in #general, which they fit).
    const { insertMessage } = await import("../src/messages");
    const held = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "o orçamento fecha em 42",
      audience: everyone,
    });
    await f.db.transaction((tx) =>
      recordWakes(tx, {
        orgId: f.org.id,
        agentId,
        wakes: [{ messageId: held.id, channelId: f.general.id, threadRootId: null, reason: "thread" }],
        hop: 1,
        stretchId: null,
      }),
    );
    const inbox = await readInbox(f.db, f.org.id, agentId, {});
    const wake = inbox.items.find((w) => w.message_id === held.id);
    expect(wake).toBeDefined();
    expect(wake?.untrusted_snippet).toBe("");
    const read = await readExternalThread(f.db, principal, { messageId: held.id });
    expect(JSON.stringify(read)).not.toContain("orçamento");
  });
});
