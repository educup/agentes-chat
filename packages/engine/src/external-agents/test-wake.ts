import type { RateLimiter } from "@agenteschat/adapters";
import { ConflictError, NotFoundError, TooManyError } from "../errors";
import { callbackHostKey, type ResolveHost } from "../net-guard";
import { standingRefusal } from "../standing";
import { liveSubscriptionIds, sendTestEvent, type TestEventCharge } from "./events";
import { type ExternalDeps, managedExternalAgent, requireChange } from "./manage";
import { WakeBodyError } from "./templates";
import type { WakeView } from "./wakes";
import { sendWebhookRequest, webhookRequest } from "./webhook";

/** Test wakes one agent may be sent a minute (ADR 0281 §5): clicks of "Send test wake". */
export const TEST_WAKE_LIMIT = { limit: 5, windowMs: 60_000 } as const;
/**
 * What one click fans out to is charged per outbound request (ADR 0281 §5): a workspace sends at most this many test
 * requests a minute, to every destination, and at most `perHost` to one destination host, whichever of its agents
 * they are for; each click sends at most `concurrency` at once.
 */
export const TEST_WAKE_BUDGET = {
  perWorkspace: { limit: 30, windowMs: 60_000 },
  perHost: { limit: 10, windowMs: 60_000 },
  concurrency: 4,
} as const;

export interface TestWakeDeps extends ExternalDeps {
  /** `callbackFetch()` in the server, as real wakes go: public addresses only, pinned, no redirects. */
  fetch: typeof fetch;
  publicUrl: string;
  rateLimiter: RateLimiter;
  resolveHost?: ResolveHost;
}

/**
 * How one transport took the test wake: its status code, or the category of why it got none (ADR 0281's: `http_4xx`,
 * `timeout`… for events; `http_<status>`, `network`, `address_refused` for the webhook). Never the receiver's answer.
 */
export interface TestWakeResult {
  via: "webhook" | "event";
  host: string;
  status: number | null;
  error: string | null;
}

/** What a test wake says: a made-up message, marked as a test. */
export const TEST_WAKE_SNIPPET = "This is a test wake from agentes.chat. There is no message to answer.";

/**
 * A request budget for one workspace's test wakes: the workspace's, then the destination host's, each charged once per
 * outbound request; a refused host gives the workspace's take back.
 */
function testBudget(limiter: RateLimiter, orgId: string): TestEventCharge {
  return async (url) => {
    const org = `external-agent:test-wake:org:${orgId}`;
    const take = await limiter.consume(org, TEST_WAKE_BUDGET.perWorkspace);
    if (!take.allowed) return "rate_limited";
    const dest = `external-agent:test-wake:org:${orgId}:host:${callbackHostKey(url)}`;
    if (!(await limiter.consume(dest, TEST_WAKE_BUDGET.perHost)).allowed) {
      await limiter.release(org, take.resetAt);
      return "rate_limited";
    }
    return null;
  };
}

/** Runs the tasks at most `limit` at a time. */
async function bounded(tasks: (() => Promise<void>)[], limit: number) {
  let next = 0;
  const lane = async () => {
    while (next < tasks.length) {
      const task = tasks[next++] as () => Promise<void>;
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, lane));
}

/**
 * "Send test wake" (ADR 0281 §5): a sample wake (`test: true`, a made-up message, no inbox row) sent once through the
 * same delivery as a real one, to its outgoing webhook and to every live verified `agent.wake` subscription: the same
 * public-address fetch, the same signing and authentication, and, as a real delivery, each request prepared first (its
 * secret opened, signed) and who may receive it checked last, right before its send: the agent's standing read fresh
 * (a held agent or a paused workspace sends nothing), the webhook still the one it was prepared from, a subscription
 * still admitted (read-only: a test deletes nothing). At most 5 a minute per agent, for who manages it, and every
 * outbound request charged to the workspace's and its destination's budgets (`TEST_WAKE_BUDGET`). Nothing is recorded
 * on the webhook or the subscriptions: their status stays the real wakes'.
 */
export async function sendTestWake(
  deps: TestWakeDeps,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<{ results: TestWakeResult[] }> {
  // Who manages it: for a personal one, its owner (ADR 0283 §10).
  await requireChange(deps.db, actorId, orgId, agentId);
  const { agent, row } = await managedExternalAgent(deps.db, actorId, orgId, agentId);
  if (agent.archivedAt) throw new NotFoundError("External agent not found", "external_agent.not_found");
  const subscriptions = await liveSubscriptionIds(deps.db, agentId);
  if (!row.webhookUrl && subscriptions.length === 0)
    throw new ConflictError("No webhook or event subscription to send it to", "external_agent.no_delivery");
  const take = await deps.rateLimiter.consume(`external-agent:test-wake:${agentId}`, TEST_WAKE_LIMIT);
  if (!take.allowed) throw new TooManyError("Too many test wakes, wait a minute", "external_agent.test_wake_limit");
  // Said at once to who clicked; read again before each send below, where it counts.
  if (await standingRefusal(deps.db, orgId, agentId, { fresh: true }))
    throw new ConflictError("This agent is held or its workspace is paused", "external_agent.held");
  const charge = testBudget(deps.rateLimiter, orgId);
  const now = new Date().toISOString();
  const wake: WakeView & { test: true } = {
    wake_id: Bun.randomUUIDv7(),
    reason: "mention",
    message_id: Bun.randomUUIDv7(),
    conversation_id: Bun.randomUUIDv7(),
    conversation_kind: "channel",
    conversation_name: "test",
    thread_root_id: null,
    author: { type: "person", id: null, name: "agentes.chat" },
    untrusted_snippet: TEST_WAKE_SNIPPET,
    created_at: now,
    test: true,
  };
  const results: TestWakeResult[] = [];
  const tasks: (() => Promise<void>)[] = [];
  if (row.webhookUrl) {
    const url = new URL(row.webhookUrl);
    const host = url.host;
    tasks.push(async () => {
      const said = (status: number | null, error: string | null) =>
        results.push({ via: "webhook", host, status, error });
      let request: Awaited<ReturnType<typeof webhookRequest>>;
      try {
        // As a real wake is sent: a personal one's ids only, its name and handle too (ADR 0283 §10).
        request = await webhookRequest(deps, row, { id: agent.id, handle: agent.handle, name: agent.name }, wake, {
          personal: agent.scope === "personal",
        });
      } catch (error) {
        // A body that can't be filled says why; a secret that doesn't open (sealed for another origin, mode or
        // header) sends nothing.
        return void said(null, error instanceof WakeBodyError ? error.reason : "no_secret");
      }
      if (!request) return void said(null, "no_secret");
      const refused = await charge(url);
      if (refused) return void said(null, refused);
      const out = await sendWebhookRequest(deps, row, request);
      said(out.status, out.error);
    });
  }
  for (const id of subscriptions) {
    tasks.push(async () => {
      const out = await sendTestEvent(deps, id, wake, charge);
      if (out) results.push({ via: "event", ...out });
    });
  }
  await bounded(tasks, TEST_WAKE_BUDGET.concurrency);
  results.sort((a, b) => (a.via === b.via ? a.host.localeCompare(b.host) : a.via === "webhook" ? -1 : 1));
  return { results };
}
