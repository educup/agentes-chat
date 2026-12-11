import { type KeyWrapper, OutboundAddressError } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, schema, sql } from "@agenteschat/db";
import { appsUrls } from "../apps/urls";
import { isLockTimeout } from "../errors";
import { signWebhook } from "../integrations/webhook";
import { dispatchCallback } from "../net-guard";
import { PermanentJobError } from "../outbox";
import { standingRefusal } from "../standing";
import {
  limitWakeLockWait,
  lockWakeAgent,
  recordUnsentWakeFailure,
  WAKE_AGENT_COLUMNS,
  WakeDispatchRefused,
  wakeAgentRefusal,
} from "./admission";
import { webhookKeyOf, webhookSecretsOf } from "./manage";
import { personalOwnerActive } from "./principal";
import { renderWakeBody, WAKE_INSTRUCTIONS, WakeBodyError } from "./templates";
import { AGENT_WAKE_EVENT, idsOnlyWake, type WakeView, wakeById } from "./wakes";

const { agents, externalAgents, organizations } = schema;

export interface ExternalWebhookDeps {
  db: Database;
  keyWrappers: KeyWrapper[];
  /** `outboundFetch()` in the server: the address checked and pinned at every request, no redirects. */
  fetch: typeof fetch;
  publicUrl: string;
}

const TIMEOUT_MS = 10_000;

type Row = typeof schema.externalAgents.$inferSelect;
/** A wake as a webhook sends it: a test wake (ADR 0281 §5) says so. */
type SentWake = WakeView & { test?: true };

/**
 * The request a wake is sent as, signed and authenticated as its webhook's mode says (ADR 0281 §5): ADR 0281's body,
 * or the webhook's own body template filled JSON-escaped; `bearer` and `header` send the key, `hmac` signs with
 * Standard Webhooks (`webhook-id` the wake's id, one `v1,` signature per secret during a rotation's overlap, every
 * one made at the one timestamp the request carries). Null when it has no address or no secret; throws when its secret
 * doesn't open (sealed for another origin, mode or header), and `WakeBodyError` when its body template can't be filled
 * (not a JSON object, or past `WAKE_BODY_SENT_MAX_BYTES` filled).
 */
export async function webhookRequest(
  deps: Pick<ExternalWebhookDeps, "keyWrappers" | "publicUrl">,
  row: Row,
  agent: { id: string; handle: string; name: string },
  wake: SentWake,
  options: { personal?: boolean } = {},
): Promise<{ url: string; init: RequestInit } | null> {
  if (!row.webhookUrl) return null;
  // A header mode without its name never falls back to another way of sending the secret.
  if (row.webhookAuth === "header" && !row.webhookHeaderName) return null;
  // The body first: one that can't be filled sends nothing, and no secret is opened for it.
  const mcpUrl = appsUrls(deps.publicUrl).resource;
  // A personal one's webhook carries ids only (ADR 0283 §10): no words, names or snippet of its owner's conversations
  // leave by POST, nor its own handle; the agent reads them through `/mcp`, which checks again. Dedupe by `wake_id`.
  const personal = options.personal === true;
  const body = row.webhookBody
    ? renderWakeBody(row.webhookBody, {
        agent: personal ? "" : agent.handle,
        wake_id: wake.wake_id,
        message_id: wake.message_id,
        snippet: personal ? "" : wake.untrusted_snippet,
        mcp_url: mcpUrl,
        instructions: WAKE_INSTRUCTIONS,
      })
    : JSON.stringify({
        type: AGENT_WAKE_EVENT,
        id: wake.wake_id,
        agent: personal ? { id: agent.id } : agent,
        wake: personal ? { ...idsOnlyWake(wake), ...(wake.test ? { test: true } : {}) } : wake,
        mcp_url: mcpUrl,
        // What to do with it, for an agent reading this body as its whole prompt (a routine's trigger).
        instructions: WAKE_INSTRUCTIONS,
        ...(wake.test ? { test: true } : {}),
      });
  const secrets =
    row.webhookAuth === "hmac"
      ? await webhookSecretsOf(deps.keyWrappers, row)
      : [await webhookKeyOf(deps.keyWrappers, row)].filter((k): k is string => !!k);
  const key = secrets[0];
  if (!key) return null;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-agentes-wake-id": wake.wake_id,
    ...(wake.test ? { "x-agentes-test": "1" } : {}),
  };
  if (row.webhookAuth === "hmac") {
    // One timestamp for the request: each secret's signature is over the same `webhook-timestamp` it publishes.
    const nowMs = Date.now();
    const signed = secrets.map((secret) => signWebhook(secret, wake.wake_id, body, nowMs));
    const first = signed[0] as ReturnType<typeof signWebhook>;
    headers["webhook-id"] = wake.wake_id;
    headers["webhook-timestamp"] = first["webhook-timestamp"];
    headers["webhook-signature"] = signed.map((h) => h["webhook-signature"]).join(" ");
  } else if (row.webhookAuth === "header") {
    headers[(row.webhookHeaderName as string).toLowerCase()] = key;
  } else {
    headers.authorization = `Bearer ${key}`;
  }
  return {
    url: row.webhookUrl,
    init: { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) },
  };
}

/** How one webhook request went: its status, or why it never got one (`network`, `address_refused`). */
export type WebhookOutcome =
  | { status: number; error: string | null }
  | { status: null; error: string; cause: unknown; dispatched: boolean };

/** The configuration used for authentication and the body, independent of delivery status and MCP token changes. */
function webhookMatches(row: Row) {
  const e = externalAgents;
  return and(
    eq(e.orgId, row.orgId),
    eq(e.agentId, row.agentId),
    sql`${e.webhookUrl} is not distinct from ${row.webhookUrl}`,
    sql`${e.webhookAuth} is not distinct from ${row.webhookAuth}`,
    sql`${e.webhookHeaderName} is not distinct from ${row.webhookHeaderName}`,
    sql`${e.webhookBody} is not distinct from ${row.webhookBody}`,
    sql`${e.webhookKeyCiphertext} is not distinct from ${row.webhookKeyCiphertext}`,
    sql`${e.webhookWrappedDataKey} is not distinct from ${row.webhookWrappedDataKey}`,
    sql`${e.webhookKekId} is not distinct from ${row.webhookKekId}`,
    sql`${e.webhookPreviousCiphertext} is not distinct from ${row.webhookPreviousCiphertext}`,
    sql`${e.webhookPreviousWrappedDataKey} is not distinct from ${row.webhookPreviousWrappedDataKey}`,
    sql`${e.webhookPreviousKekId} is not distinct from ${row.webhookPreviousKekId}`,
    sql`${e.webhookPreviousUntil} is not distinct from ${row.webhookPreviousUntil?.toISOString() ?? null}::timestamptz`,
  );
}

/** Sends a prepared request, reading nothing of the answer. */
export async function sendWebhookRequest(
  deps: Pick<ExternalWebhookDeps, "db" | "fetch">,
  row: Row,
  request: { url: string; init: RequestInit },
  /** Read again in the admission's transaction, right before the send: a reason not to send, or null. */
  recheck?: (tx: Executor) => Promise<"changed" | "revoked" | null>,
): Promise<WebhookOutcome> {
  let dispatched = false;
  try {
    const res = await dispatchCallback(deps.fetch, request.url, request.init, (start) =>
      deps.db.transaction(async (tx) => {
        await limitWakeLockWait(tx);
        await lockWakeAgent(tx, row.orgId, row.agentId);
        const [current] = await tx
          .select({ ...WAKE_AGENT_COLUMNS, matches: sql<boolean>`(${webhookMatches(row)})` })
          .from(externalAgents)
          .innerJoin(agents, eq(agents.id, externalAgents.agentId))
          .innerJoin(organizations, eq(organizations.id, externalAgents.orgId))
          .where(and(eq(externalAgents.orgId, row.orgId), eq(externalAgents.agentId, row.agentId)))
          .for("share", { of: externalAgents });
        const refusal = current ? wakeAgentRefusal(current) : "changed";
        if (refusal || !current?.matches) throw new WakeDispatchRefused(refusal ?? "changed");
        // A personal one's webhook only while its owner is a member that no admin holds (ADR 0283 §10), read now.
        const [agent] = await tx.select().from(agents).where(eq(agents.id, row.agentId));
        if (!agent || !(await personalOwnerActive(tx as Database, agent))) throw new WakeDispatchRefused("revoked");
        const again = recheck ? await recheck(tx) : null;
        if (again) throw new WakeDispatchRefused(again);
        start();
        dispatched = true;
      }),
    );
    await res.body?.cancel().catch(() => {});
    return { status: res.status, error: res.status >= 200 && res.status < 300 ? null : `http_${res.status}` };
  } catch (error) {
    const reason =
      error instanceof WakeDispatchRefused
        ? error.reason
        : error instanceof OutboundAddressError
          ? "address_refused"
          : "network";
    return { status: null, error: reason, cause: error, dispatched };
  }
}

/**
 * Sends one wake to the agent's outgoing webhook (job `external_agent.webhook`): a small JSON body POSTed and
 * authenticated as its mode says (`webhookRequest`; a Grok Bot routine's webhook trigger takes `bearer`). The body
 * says what woke it and where to read it; the agent reads the message and answers through `/mcp`. A 2xx is delivered;
 * a network failure, a 408, a 429 or a 5xx is tried again by the outbox; any other answer is final. The outcome shows
 * on its settings.
 */
export async function deliverExternalWebhook(deps: ExternalWebhookDeps, agentId: string, wakeId: string) {
  const [row] = await deps.db
    .select({
      external: externalAgents,
      isExternal: agents.external,
      archivedAt: agents.archivedAt,
      handle: agents.handle,
      name: agents.name,
      scope: agents.scope,
    })
    .from(externalAgents)
    .innerJoin(agents, eq(agents.id, externalAgents.agentId))
    .where(eq(externalAgents.agentId, agentId));
  if (!row?.isExternal || row.archivedAt || !row.external.webhookUrl) return;
  const wake = await wakeById(deps.db, wakeId);
  if (!wake || wake.agentId !== agentId) return;
  const record = (error: string | null, db: Executor = deps.db) =>
    db
      .update(externalAgents)
      .set({ webhookLastAt: new Date(), webhookLastError: error })
      .where(webhookMatches(row.external));
  const { orgId } = row.external;
  const recordUnsent = (error: string) => recordUnsentWakeFailure(deps.db, orgId, agentId, (tx) => record(error, tx));
  let request: Awaited<ReturnType<typeof webhookRequest>>;
  try {
    request = await webhookRequest(deps, row.external, { id: agentId, handle: row.handle, name: row.name }, wake.view, {
      personal: row.scope === "personal",
    });
  } catch (error) {
    // A body that can't be filled never will be: shown on its settings, not tried again.
    if (!(error instanceof WakeBodyError)) throw error;
    if (!(await recordUnsent(error.reason))) return;
    throw new PermanentJobError(`webhook ${error.reason}`);
  }
  if (!request || (await standingRefusal(deps.db, orgId, agentId, { fresh: true }))) return;
  // Read again right before the send: the wake unchanged (sealed or moved meanwhile, the next try rebuilds it, ADR 0283
  // §13).
  const out = await sendWebhookRequest(deps, row.external, request, async (tx) => {
    const again = await wakeById(tx, wakeId);
    if (!again || again.agentId !== agentId) return "revoked";
    if (JSON.stringify(again.view) !== JSON.stringify(wake.view)) return "changed";
    return null;
  });
  if (out.status === null) {
    if (out.cause instanceof WakeDispatchRefused) {
      // Moved, re-keyed or its wake changed meanwhile: the next try sends it as it is now. Removed: nothing to send.
      if (out.cause.reason !== "changed") return;
      const [still] = await deps.db
        .select({ url: externalAgents.webhookUrl })
        .from(externalAgents)
        .where(eq(externalAgents.agentId, agentId));
      if (still?.url) throw new Error("webhook changed while delivering");
      return;
    }
    if (isLockTimeout(out.cause)) throw out.cause;
    if (out.dispatched) await record(out.error);
    else if (!(await recordUnsent(out.error))) return;
    if (out.error === "address_refused") throw new PermanentJobError("webhook address refused");
    throw out.cause;
  }
  await record(out.error);
  const { status } = out;
  if (status >= 200 && status < 300) return;
  if (status === 408 || status === 429 || status >= 500) throw new Error(`webhook answered ${status}`);
  throw new PermanentJobError(`webhook answered ${status}`);
}
