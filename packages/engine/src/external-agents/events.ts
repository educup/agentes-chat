import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type KeyWrapper, OutboundAddressError, type RateLimiter } from "@agenteschat/adapters";
import { and, type Database, desc, type Executor, eq, gt, isNull, lt, ne, or, schema, sql } from "@agenteschat/db";
import { parkedGrant } from "../apps/oauth";
import { openSecret, sealSecret } from "../crypto";
import { signWebhook } from "../integrations/webhook";
import { assertPublicCallbackUrl, type ResolveHost } from "../net-guard";
import { PermanentJobError } from "../outbox";
import { standingRefusal } from "../standing";
import { canonicalJson } from "../tools/json-schema";
import { type ExternalAgentPrincipal, grantAgent, personalOwnerActive, tokenPrincipal } from "./principal";
import { AGENT_WAKE_EVENT, idsOnlyWake, wakeById } from "./wakes";

const { agents, appGrants, appTokens, externalAgents, mcpEventSubscriptions, personalAgentParkedCredentials } = schema;

/**
 * MCP Events (SEP-3415) on `/mcp` as an external agent (ADR 0281): `events/list`, and webhook delivery through
 * `events/subscribe` and `events/unsubscribe`. Subscriptions are kept in Postgres (any server delivers), each with a
 * finite lifetime the client refreshes by subscribing again. Deliveries are Standard Webhooks POSTs through the
 * address-checking fetch, tried again by the outbox; a `410` or a `413` is final.
 */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The extension's error codes (SEP-3415 "Error Handling"). */
export const EVENT_ERROR = {
  invalidParams: -32602,
  notFound: -32023,
  forbidden: -32024,
  resourceExhausted: -32025,
  unsupported: -32026,
  callbackEndpoint: -32027,
} as const;

export const EVENT_LIMITS = {
  /** A subscription that names no `ttlMs` (ChatGPT sends none) lives this long, then needs a refresh. */
  defaultTtlMs: 3600_000,
  minTtlMs: 60_000,
  /** The longest grant; a request for no expiry gets this too (never `null`). */
  maxTtlMs: 86_400_000,
  /** Live subscriptions one principal may hold. */
  perPrincipal: 25,
  /** A verified (principal, url) needs no new challenge for this long. */
  verifiedForMs: 86_400_000,
  /** Verification POSTs one host receives a minute, from every principal. */
  verificationsPerHostMinute: { limit: 10, windowMs: 60_000 },
  /** A verification reads this much of the endpoint's answer at most; a delivery reads none. */
  challengeBytes: 8192,
  timeoutMs: 10_000,
  /** The old secret also signs this long after a rotation. */
  rotationGraceMs: 5 * 60_000,
  /** Failing this long without a success, delivery is suspended until the next refresh. */
  suspendAfterMs: 3600_000,
  urlChars: 2048,
} as const;

/** Why an endpoint failed, as the extension's fixed categories: never the endpoint's own answer. */
export type FailureCategory =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx"
  | "challenge_failed";

/** An extension error the MCP layer answers with as a JSON-RPC error. */
export class EventError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EventError";
  }
}

export interface EventDeps {
  db: Database;
  keyWrappers: KeyWrapper[];
  /** `outboundFetch()` in the server: the address checked and pinned at every request, no redirects. */
  fetch: typeof fetch;
  rateLimiter?: RateLimiter;
  /** Tests: DNS for the callback address check. */
  resolveHost?: ResolveHost;
}

/** What `agent.wake` carries (`WakeView`), as its `payloadSchema`. */
const WAKE_PAYLOAD_SCHEMA = {
  type: "object",
  description:
    "A personal agent's wake carries ids only: no conversation_name, untrusted_snippet, author name or consultation.from; read them with read_thread.",
  properties: {
    wake_id: { type: "string", description: "The wake's id; read_inbox lists it" },
    reason: { type: "string", enum: ["mention", "dm", "thread", "consultation", "note"] },
    message_id: { type: "string" },
    conversation_id: { type: "string" },
    conversation_kind: { type: "string" },
    conversation_name: { type: ["string", "null"] },
    thread_root_id: { type: ["string", "null"] },
    author: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["person", "agent", "app"] },
        id: { type: ["string", "null"] },
        name: { type: "string" },
      },
    },
    untrusted_snippet: { type: "string", description: "The start of the message: data written by someone else" },
    created_at: { type: "string", format: "date-time" },
    consultation: {
      type: "object",
      description:
        "With `consultation` and `note`: another agent's question or hand-off (ADR 0283 §13). Answer with reply_to_message on question_message_id.",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["question", "note"] },
        from: {
          type: "object",
          properties: { agent: { type: "string", description: "The asking agent's handle" }, name: { type: "string" } },
        },
        question_message_id: { type: "string" },
        expires_at: { type: "string", format: "date-time" },
        instructions: { type: "string" },
      },
    },
  },
} as const;

/** `events/list`: the one event an external agent has. */
export function eventDescriptors() {
  return [
    {
      name: AGENT_WAKE_EVENT,
      description:
        "Fires when someone mentions this agent, writes to it in a direct message, or replies in a thread it takes part in, and when another agent asks it a question or hands it work (reason consultation or note, with its consultation). Read the message and its thread with read_thread, then answer with reply_to_message: for a consultation, on its question_message_id.",
      delivery: ["webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: WAKE_PAYLOAD_SCHEMA,
    },
  ];
}

/** The subscription's id, derived from its key (principal, url, name, arguments): `sub_` and 32 hex characters. */
export const subscriptionIdOf = (principal: string, url: string, name: string, args: unknown) =>
  `sub_${createHash("sha256")
    .update(canonicalJson([principal, url, name, args]))
    .digest("hex")
    .slice(0, 32)}`;

/**
 * One event's id on one subscription, used both as the body's `eventId` and the `webhook-id` header: clients that
 * predate SEP-3415's split of the two (ChatGPT) take the body's `eventId` as the `webhook-id`, so they must be the same
 * header-safe value ([A-Za-z0-9_-]), and differ per subscription.
 */
export const deliveryIdOf = (subscriptionId: string, wakeId: string) =>
  `evt_${createHash("sha256").update(`${subscriptionId}\0${wakeId}`).digest("base64url").slice(0, 22)}`;

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

/** A Standard Webhooks secret: `whsec_` and the base64 of 24 to 64 bytes. */
function checkSecret(secret: unknown): string {
  const m = typeof secret === "string" ? SECRET.exec(secret) : null;
  const bytes = m?.[1] ? Buffer.from(m[1], "base64").length : 0;
  if (!m || bytes < 24 || bytes > 64)
    throw new EventError(EVENT_ERROR.invalidParams, "delivery.secret must be whsec_ and 24 to 64 base64 bytes");
  return secret as string;
}

const aadFor = (orgId: string, id: string) => `mcp-event-subscription|${orgId}|${id}`;

async function seal(deps: EventDeps, orgId: string, id: string, secret: string) {
  const wrapper = deps.keyWrappers[0];
  if (!wrapper) throw new Error("no key wrapper");
  return sealSecret(wrapper, secret, aadFor(orgId, id));
}

type Subscription = typeof mcpEventSubscriptions.$inferSelect;

/** The secrets that sign a delivery now: the current one, and during a rotation's grace the one before. */
async function secretsOf(deps: Pick<EventDeps, "keyWrappers">, s: Subscription, now = Date.now()) {
  const current = await openSecret(
    deps.keyWrappers,
    { ciphertext: s.secretCiphertext, wrappedDataKey: s.secretWrappedDataKey, kekId: s.secretKekId },
    aadFor(s.orgId, s.id),
  );
  const out = [current];
  if (
    s.previousCiphertext &&
    s.previousWrappedDataKey &&
    s.previousKekId &&
    s.previousUntil &&
    s.previousUntil.getTime() > now
  ) {
    out.push(
      await openSecret(
        deps.keyWrappers,
        { ciphertext: s.previousCiphertext, wrappedDataKey: s.previousWrappedDataKey, kekId: s.previousKekId },
        aadFor(s.orgId, s.id),
      ),
    );
  }
  return out;
}

/** Standard Webhooks headers signed with each secret (space-separated `v1,` signatures). */
function signedHeaders(secrets: string[], id: string, body: string, subscriptionId: string) {
  const signed = secrets.map((secret) => signWebhook(secret, id, body));
  const first = signed[0] as ReturnType<typeof signWebhook>;
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": first["webhook-timestamp"],
    "webhook-signature": signed.map((h) => h["webhook-signature"]).join(" "),
    "x-mcp-subscription-id": subscriptionId,
  };
}

/** A failed request as a category: the address refused, a timeout, a TLS failure, else a refused connection. */
function categoryOf(error: unknown): FailureCategory {
  const e = error as { name?: string; code?: string; message?: string };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  const text = `${e?.code ?? ""} ${e?.message ?? ""}`.toLowerCase();
  if (/cert|tls|ssl|self.signed/.test(text)) return "tls_error";
  return "connection_refused";
}

const statusCategory = (status: number): FailureCategory => (status >= 500 ? "http_5xx" : "http_4xx");

/** Reads at most `max` bytes of a body as text. */
async function readSome(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, max).toString("utf8");
}

/**
 * The anti-flooding handshake: a signed `{"type":"verification","challenge"}` POST, answered by a 2xx echoing
 * `{"challenge"}` (compared in constant time). Limited per destination host.
 */
async function verifyEndpoint(deps: EventDeps, url: string, subscriptionId: string, secret: string) {
  if (deps.rateLimiter) {
    const host = new URL(url).hostname;
    const r = await deps.rateLimiter.consume(`mcp-events:verify:${host}`, EVENT_LIMITS.verificationsPerHostMinute);
    if (!r.allowed)
      throw new EventError(EVENT_ERROR.resourceExhausted, "Too many callback verifications for this host", {
        limit: "verifications",
      });
  }
  const challenge = randomBytes(32).toString("base64url");
  const body = JSON.stringify({ type: "verification", challenge });
  const id = `msg_verification_${randomBytes(12).toString("base64url")}`;
  let res: Response;
  try {
    res = await deps.fetch(url, {
      method: "POST",
      headers: signedHeaders([secret], id, body, subscriptionId),
      body,
      redirect: "error",
      signal: AbortSignal.timeout(EVENT_LIMITS.timeoutMs),
    });
  } catch (error) {
    if (error instanceof OutboundAddressError)
      throw new EventError(EVENT_ERROR.invalidParams, "delivery.url is not a public https address");
    throw new EventError(EVENT_ERROR.callbackEndpoint, "The callback endpoint could not be reached", {
      reason: categoryOf(error),
    });
  }
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel().catch(() => {});
    throw new EventError(EVENT_ERROR.callbackEndpoint, "The callback endpoint refused the verification", {
      reason: statusCategory(res.status),
    });
  }
  let echoed: unknown;
  try {
    echoed = (JSON.parse(await readSome(res, EVENT_LIMITS.challengeBytes)) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  const a = Buffer.from(typeof echoed === "string" ? echoed : "");
  const b = Buffer.from(challenge);
  if (a.length !== b.length || !timingSafeEqual(a, b))
    throw new EventError(EVENT_ERROR.callbackEndpoint, "The callback endpoint did not echo the challenge", {
      reason: "challenge_failed",
    });
}

const grantOf = (ttl: unknown) => {
  if (ttl === undefined) return EVENT_LIMITS.defaultTtlMs;
  if (ttl === null) return EVENT_LIMITS.maxTtlMs;
  const n = typeof ttl === "number" && Number.isFinite(ttl) ? ttl : EVENT_LIMITS.defaultTtlMs;
  return Math.min(EVENT_LIMITS.maxTtlMs, Math.max(EVENT_LIMITS.minTtlMs, n));
};

interface SubscribeParams {
  name?: unknown;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown };
  cursor?: unknown;
  ttlMs?: unknown;
}

function checkTarget(params: SubscribeParams) {
  if (params.name !== AGENT_WAKE_EVENT) throw new EventError(EVENT_ERROR.notFound, "Unknown event", { kind: "event" });
  const args = params.arguments ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length > 0)
    throw new EventError(EVENT_ERROR.invalidParams, "agent.wake takes no arguments");
  const delivery = params.delivery;
  if (delivery?.mode !== undefined && delivery.mode !== "webhook")
    throw new EventError(EVENT_ERROR.unsupported, "Only webhook delivery", {
      feature: "deliveryMode",
      value: delivery.mode,
    });
  const raw = typeof delivery?.url === "string" ? delivery.url.trim() : "";
  if (!raw || raw.length > EVENT_LIMITS.urlChars)
    throw new EventError(EVENT_ERROR.invalidParams, "delivery.url is required");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EventError(EVENT_ERROR.invalidParams, "delivery.url is not a URL");
  }
  if (url.protocol !== "https:") throw new EventError(EVENT_ERROR.invalidParams, "delivery.url must be https");
  return { name: AGENT_WAKE_EVENT, args: {} as Record<string, unknown>, url: url.href };
}

function requireWrite(p: ExternalAgentPrincipal) {
  if (!p.scopes.includes("write"))
    throw new EventError(EVENT_ERROR.forbidden, "This connection may only read", { reason: "read_only" });
}

/**
 * `events/subscribe` (webhook): idempotent over the key. A new subscription, or one whose (principal, url) wasn't
 * verified lately, is verified by the challenge before it is stored; a refresh grants its lifetime again, takes the new
 * secret (the old one signs too for a grace) and turns a suspended delivery back on.
 */
export async function subscribeEvent(deps: EventDeps, p: ExternalAgentPrincipal, params: SubscribeParams) {
  requireWrite(p);
  const target = checkTarget(params);
  const secret = checkSecret(params.delivery?.secret);
  // A host that resolves to an internal address is refused before anything is sent to it, even one the operator lets
  // workspaces reach (a callback is the agent's credentials holder's, never a workspace's person's).
  try {
    await assertPublicCallbackUrl(target.url, deps.resolveHost);
  } catch {
    throw new EventError(EVENT_ERROR.invalidParams, "delivery.url is not a public https address");
  }
  const id = subscriptionIdOf(p.principal, target.url, target.name, target.args);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + grantOf(params.ttlMs));
  const [existing] = await deps.db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, id));
  const live = existing && existing.expiresAt > now ? existing : undefined;
  // Before the endpoint is challenged (nothing is sent past the cap), and again under the lock right before the write.
  if (!live) await assertUnderCap(deps.db, p, id, now);
  const [verifiedLately] = await deps.db
    .select({ verifiedAt: mcpEventSubscriptions.verifiedAt })
    .from(mcpEventSubscriptions)
    .where(
      and(
        eq(mcpEventSubscriptions.principal, p.principal),
        eq(mcpEventSubscriptions.url, target.url),
        gt(mcpEventSubscriptions.verifiedAt, new Date(now.getTime() - EVENT_LIMITS.verifiedForMs)),
      ),
    )
    .orderBy(desc(mcpEventSubscriptions.verifiedAt))
    .limit(1);
  if (!verifiedLately) await verifyEndpoint(deps, target.url, id, secret);
  // The last real challenge's time, never a refresh's: the endpoint is challenged again 24 hours after it.
  const verifiedAt = verifiedLately?.verifiedAt ?? now;
  const sealed = await seal(deps, p.orgId, id, secret);
  const fields = {
    secretCiphertext: sealed.ciphertext,
    secretWrappedDataKey: sealed.wrappedDataKey,
    secretKekId: sealed.kekId,
    verifiedAt,
    expiresAt,
    active: true,
    failedSince: null,
    updatedAt: now,
  };
  const rotated =
    live && (await secretsOf(deps, live).catch(() => [] as string[]))[0] !== secret
      ? {
          previousCiphertext: live.secretCiphertext,
          previousWrappedDataKey: live.secretWrappedDataKey,
          previousKekId: live.secretKekId,
          previousUntil: new Date(now.getTime() + EVENT_LIMITS.rotationGraceMs),
        }
      : {};
  await deps.db.transaction(async (tx) => {
    // The credentials it was asked with may have ended while the endpoint was verified (a token rotated or revoked, a
    // connection disconnected): their owner's row is locked and read again here, so either that ending commits first
    // and nothing is written, or it waits for this write and deletes it with the rest.
    if (!(await principalStillLive(tx, p)))
      throw new EventError(EVENT_ERROR.forbidden, "These credentials were revoked", { reason: "revoked" });
    // The cap again, under that lock: every write of this principal's subscriptions takes it, so two new ones at once
    // are counted one after the other, never both against the count taken before either was verified.
    const [current] = await tx
      .select({ expiresAt: mcpEventSubscriptions.expiresAt })
      .from(mcpEventSubscriptions)
      .where(eq(mcpEventSubscriptions.id, id));
    if (!current || current.expiresAt <= now) await assertUnderCap(tx, p, id, now);
    await tx
      .insert(mcpEventSubscriptions)
      .values({
        id,
        orgId: p.orgId,
        agentId: p.agentId,
        principal: p.principal,
        grantId: p.grantId,
        grantGeneration: p.grantGeneration,
        name: target.name,
        arguments: target.args,
        url: target.url,
        ...fields,
      })
      .onConflictDoUpdate({
        target: mcpEventSubscriptions.id,
        set: {
          ...fields,
          ...rotated,
          grantGeneration: p.grantGeneration,
          // An expired row is a fresh subscription: its old delivery record goes.
          ...(live ? {} : { lastDeliveryAt: null, lastError: null, createdAt: now }),
        },
      });
  });
  return {
    resultType: "complete" as const,
    id,
    refreshBefore: expiresAt.toISOString(),
    // Wakes carry no replay position: what came while away is read with read_inbox.
    cursor: null,
    truncated: false,
    ...(live
      ? {
          deliveryStatus: {
            active: true,
            lastDeliveryAt: live.lastDeliveryAt?.toISOString() ?? null,
            lastError: live.lastError,
            ...(live.failedSince ? { failedSince: live.failedSince.toISOString() } : {}),
          },
        }
      : {}),
  };
}

/** Refuses a new subscription past `EVENT_LIMITS.perPrincipal` live ones of this principal (this one left out). */
async function assertUnderCap(db: Executor, p: ExternalAgentPrincipal, id: string, now: Date) {
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mcpEventSubscriptions)
    .where(
      and(
        eq(mcpEventSubscriptions.principal, p.principal),
        gt(mcpEventSubscriptions.expiresAt, now),
        ne(mcpEventSubscriptions.id, id),
      ),
    );
  if (count >= EVENT_LIMITS.perPrincipal)
    throw new EventError(EVENT_ERROR.resourceExhausted, "Too many subscriptions", {
      limit: "subscriptions",
      max: EVENT_LIMITS.perPrincipal,
    });
}

/**
 * Whether the credentials behind a principal still stand, their owner's row locked until the caller's transaction
 * ends: a connection's grant not revoked, still the agent's and of the generation the request was authenticated in
 * (a disconnect and a reconnect, which keeps its id, make a new one), with the access token the request came with
 * still live; or the agent's own token still the one it was (`tokenPrincipal`). Rotating, revoking or disconnecting
 * updates that same row first, so it is ordered with this.
 */
async function principalStillLive(tx: Executor, p: ExternalAgentPrincipal) {
  if (p.grantId) {
    const [grant] = await tx
      .select({ revokedAt: appGrants.revokedAt, agentId: appGrants.agentId, generation: appGrants.generation })
      .from(appGrants)
      .where(eq(appGrants.id, p.grantId))
      .for("update");
    if (!grant || grant.revokedAt || grant.agentId !== p.agentId || grant.generation !== p.grantGeneration)
      return false;
    if (!p.tokenId) return false;
    const [token] = await tx
      .select({ id: appTokens.id })
      .from(appTokens)
      .where(
        and(
          eq(appTokens.id, p.tokenId),
          eq(appTokens.grantId, p.grantId),
          eq(appTokens.kind, "access"),
          isNull(appTokens.revokedAt),
          or(isNull(appTokens.expiresAt), gt(appTokens.expiresAt, new Date())),
        ),
      );
    return !!token;
  }
  const [row] = await tx
    .select({ tokenHash: externalAgents.tokenHash })
    .from(externalAgents)
    .where(eq(externalAgents.agentId, p.agentId))
    .for("update");
  return !!row?.tokenHash && tokenPrincipal(p.agentId, row.tokenHash) === p.principal;
}

/** `events/unsubscribe`: by the same key; `NotFound` when nothing matches. */
export async function unsubscribeEvent(
  deps: Pick<EventDeps, "db">,
  p: ExternalAgentPrincipal,
  params: SubscribeParams,
) {
  requireWrite(p);
  const target = checkTarget(params);
  const id = subscriptionIdOf(p.principal, target.url, target.name, target.args);
  const gone = await deps.db
    .delete(mcpEventSubscriptions)
    .where(and(eq(mcpEventSubscriptions.id, id), eq(mcpEventSubscriptions.principal, p.principal)))
    .returning({ id: mcpEventSubscriptions.id });
  if (gone.length === 0) throw new EventError(EVENT_ERROR.notFound, "No such subscription", { kind: "subscription" });
  return { resultType: "complete" as const };
}

/** A personal external agent whose credentials a rollback parked (`personal_agent_parked_credentials`, ADR 0283 §11). */
async function parkedAgent(db: Executor, agentId: string) {
  const [row] = await db
    .select({ agentId: personalAgentParkedCredentials.agentId })
    .from(personalAgentParkedCredentials)
    .where(eq(personalAgentParkedCredentials.agentId, agentId));
  return Boolean(row);
}

/**
 * The admission of one delivery, read fresh right before it is sent: the subscription still live, active and verified,
 * the agent still an external agent, not archived nor held and
 * its workspace active; for a connection, the grant live, of the generation the subscription was made in and its
 * person still managing the agent; for the agent's own token, still that token (else the subscription is deleted).
 * `parked`: a rollback parked its connection or token (ADR 0283 §11): kept, and the delivery tried again later.
 */
async function admittedSubscription(deps: EventDeps, id: string): Promise<Subscription | "parked" | null> {
  const [s] = await deps.db
    .select({ sub: mcpEventSubscriptions, external: agents.external, archivedAt: agents.archivedAt })
    .from(mcpEventSubscriptions)
    .innerJoin(agents, eq(agents.id, mcpEventSubscriptions.agentId))
    .where(eq(mcpEventSubscriptions.id, id));
  if (!s?.external || s.archivedAt) return null;
  const sub = s.sub;
  if (sub.expiresAt <= new Date() || !sub.active || !sub.verifiedAt) return null;
  // Nothing leaves while the workspace is paused or being deleted, or the agent is held: the wake waits in its inbox.
  // Read now, never from a cache: a hold set a moment ago by another process stops this delivery.
  if (await standingRefusal(deps.db, sub.orgId, sub.agentId, { fresh: true })) return null;
  if (!sub.grantId) {
    // A personal one's token acts only while its owner is a member (ADR 0283 §10), read fresh.
    const [agent] = await deps.db.select().from(agents).where(eq(agents.id, sub.agentId));
    if (!agent || !(await personalOwnerActive(deps.db, agent))) return null;
    // The agent's own token: only while it is still the token that subscribed (rotated or revoked, it ends here).
    const [row] = await deps.db
      .select({ tokenHash: externalAgents.tokenHash })
      .from(externalAgents)
      .where(eq(externalAgents.agentId, sub.agentId));
    // Parked by a rollback (ADR 0283 §11): its row comes back as it was, the token with it; nothing ends meanwhile.
    if (!row && (await parkedAgent(deps.db, sub.agentId))) return "parked";
    if (!row?.tokenHash || tokenPrincipal(sub.agentId, row.tokenHash) !== sub.principal) {
      await deps.db.delete(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, sub.id));
      return null;
    }
    return sub;
  }
  const [grant] = await deps.db
    .select({
      revokedAt: appGrants.revokedAt,
      revokedBy: appGrants.revokedBy,
      generation: appGrants.generation,
      orgId: appGrants.orgId,
      userId: appGrants.userId,
      agentId: appGrants.agentId,
    })
    .from(appGrants)
    .where(eq(appGrants.id, sub.grantId));
  // Parked by a rollback, not ended (ADR 0283 §11): back with its generation, its subscriptions with it.
  if (grant && parkedGrant(grant) && grant.generation === sub.grantGeneration) return "parked";
  // Ended, or ended and connected again since it was made (a new generation): this one is the old connection's.
  if (!grant || grant.revokedAt || grant.generation !== sub.grantGeneration) {
    await deps.db.delete(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, sub.id));
    return null;
  }
  // The connection acts as the agent only while the person who made it still manages it (as `/mcp` checks).
  if (grant.agentId !== sub.agentId || !(await grantAgent(deps.db, grant, { fresh: true }))) return null;
  return sub;
}

/**
 * Delivers one wake to one subscription (job `mcp_event.deliver`): still live, active and verified, its connection not
 * revoked and its person still managing the agent, the workspace active and the agent not held. A 2xx is delivered;
 * `410` (the receiver doesn't want this event) ends this delivery without counting against the subscription; `413` is
 * final; anything else, a timeout or a refused connection is tried again by the outbox. The outcome is kept on the
 * subscription as a category; failing for an hour suspends it until the client refreshes.
 */
export async function deliverWakeEvent(deps: EventDeps, subscriptionId: string, wakeId: string) {
  const [found] = await deps.db
    .select()
    .from(mcpEventSubscriptions)
    .where(eq(mcpEventSubscriptions.id, subscriptionId));
  if (!found || found.expiresAt <= new Date() || !found.active || !found.verifiedAt) return;
  // What is sent is read and signed first; who may receive it is checked last, right before the send, so a hold, a
  // disconnect or a lost right that lands meanwhile stops it (only the request's own time is left between them).
  const wake = await wakeById(deps.db, wakeId);
  if (!wake || wake.agentId !== found.agentId) return;
  const eventId = deliveryIdOf(found.id, wakeId);
  // A personal one's event carries ids only, as its webhook does (ADR 0283 §10): no words or names leave by POST.
  const [owner] = await deps.db.select({ scope: agents.scope }).from(agents).where(eq(agents.id, found.agentId));
  const body = JSON.stringify({
    eventId,
    name: found.name,
    timestamp: wake.view.created_at,
    data: owner?.scope === "personal" ? idsOnlyWake(wake.view) : wake.view,
    cursor: null,
  });
  const secrets = await secretsOf(deps, found);
  const sub = await admittedSubscription(deps, subscriptionId);
  // Parked: tried again later, sent once its connection is back (the wake stays in its inbox meanwhile).
  if (sub === "parked") throw new Error("connection parked by a rollback");
  if (!sub) return;
  // The wake read again last: one sealed or moved meanwhile is the next try's, rebuilt (ADR 0283 §13).
  const again = await wakeById(deps.db, wakeId);
  if (!again || again.agentId !== found.agentId) return;
  if (JSON.stringify(again.view) !== JSON.stringify(wake.view)) throw new Error("wake changed while delivering");
  // Refreshed with a new secret meanwhile: signed again on the next try, with both secrets of the rotation.
  if (sub.secretCiphertext !== found.secretCiphertext) throw new Error("subscription refreshed while delivering");
  const now = new Date();
  const record = (error: FailureCategory | null) =>
    deps.db
      .update(mcpEventSubscriptions)
      .set(
        error
          ? {
              lastError: error,
              failedSince: sql`coalesce(${mcpEventSubscriptions.failedSince}, now())`,
              // Failing for a while: suspended until the client's next refresh.
              active: sql`coalesce(${mcpEventSubscriptions.failedSince}, now()) > now() - ${EVENT_LIMITS.suspendAfterMs / 1000}::int * interval '1 second'`,
            }
          : { lastDeliveryAt: now, lastError: null, failedSince: null },
      )
      .where(eq(mcpEventSubscriptions.id, sub.id));
  let status: number;
  try {
    const res = await deps.fetch(sub.url, {
      method: "POST",
      headers: signedHeaders(secrets, eventId, body, sub.id),
      body,
      redirect: "error",
      signal: AbortSignal.timeout(EVENT_LIMITS.timeoutMs),
    });
    status = res.status;
    await res.body?.cancel().catch(() => {});
  } catch (error) {
    await record(categoryOf(error));
    if (error instanceof OutboundAddressError) throw new PermanentJobError("callback address refused");
    throw error;
  }
  if (status >= 200 && status < 300) return record(null);
  // A 410 ends this one delivery (the receiver doesn't want this event) and says nothing about the endpoint's health.
  if (status === 410) throw new PermanentJobError("callback answered 410");
  await record(statusCategory(status));
  if (status === 413) throw new PermanentJobError("callback answered 413");
  throw new Error(`callback answered ${status}`);
}

/** Drops subscriptions past their lifetime. Returns how many. */
export async function sweepEventSubscriptions(db: Database, now = new Date()): Promise<number> {
  const gone = await db
    .delete(mcpEventSubscriptions)
    .where(lt(mcpEventSubscriptions.expiresAt, now))
    .returning({ id: mcpEventSubscriptions.id });
  return gone.length;
}
