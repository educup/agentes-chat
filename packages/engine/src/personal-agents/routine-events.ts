import { and, type Executor, eq, isNull, schema } from "@agenteschat/db";
import { decideHeld, markRead } from "./admit";

/*
 * What a routine run's prompt shows of the event that fired it (ADR 0283 §13, seventeenth and eighteenth rounds, R1):
 * mail, a Telegram message, a pull request, a Sentry issue or a deploy, a call to the routine's own address. Each
 * carries where it came from (`source`, set where it is fired), and the prompt shows its data only when
 * - the routine's creator may still read that source (a person's own connection is theirs alone; one that is gone or
 *   revoked, or an event with no source it should have, reads as nothing), and
 * - for a personal agent's run, the source fits everyone the run answers: a mailbox or a person's own connection is that
 *   person's alone (admitted with that audience, taken in); anything else from outside (a webhook's body, a pull
 *   request, an issue) is shown and reaches the run, since nothing places it in a conversation every member reads.
 * Otherwise the prompt reads only the event's type and how many came (`deniedEvent`, an allowlist).
 */

/** Where an event came from, as it is fired. */
export type RoutineEventSource =
  | { kind: "mailbox"; id: string }
  | { kind: "connection"; id: string }
  | { kind: "endpoint"; id: string }
  | { kind: "github"; repo: string }
  | { kind: "hook" };

/** Events that come from outside and must name their source; any other passes untouched (chat, tasks, calendar). */
const SOURCED = new Set([
  "email.received",
  "telegram.message",
  "sentry.issue_created",
  "deploy.succeeded",
  "github.pr_opened",
  "github.pr_updated",
  "github.pr_comment",
  "github.pr_closed",
  "webhook.received",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** How many things one event stands for: mail merged into one run, calls gathered, events joined. */
function countOf(event: Record<string, unknown>) {
  const listed = Array.isArray(event.messages)
    ? event.messages.length
    : Array.isArray(event.calls)
      ? event.calls.length
      : Array.isArray(event.events)
        ? event.events.length
        : 1;
  return listed + (typeof event.extra === "number" && event.extra > 0 ? event.extra : 0);
}

/** The event with nothing but its type and how many came: what a run reads of a source it may not. */
export const deniedEvent = (event: Record<string, unknown>) => ({
  type: str(event.type),
  count: countOf(event),
  withheld: true,
});

/** The source an event names, else the one its type implies (mail: its account; a call to the routine's address). */
export function sourceOfEvent(event: Record<string, unknown>): RoutineEventSource | null {
  const s = event.source as Partial<RoutineEventSource & { id: unknown; repo: unknown }> | undefined;
  if (s && typeof s === "object") {
    if ((s.kind === "connection" || s.kind === "endpoint" || s.kind === "mailbox") && UUID.test(str(s.id)))
      return { kind: s.kind, id: str(s.id) };
    if (s.kind === "github" && str(s.repo)) return { kind: "github", repo: str(s.repo) };
    if (s.kind === "hook") return { kind: "hook" };
  }
  if (event.type === "email.received" && UUID.test(str(event.accountId)))
    return { kind: "mailbox", id: str(event.accountId) };
  if (event.type === "webhook.received") return { kind: "hook" };
  return null;
}

/**
 * Whose alone a source is (a mailbox's connector, a person's own connection), "workspace" for one the workspace
 * keeps, or null when the routine's creator may no longer read it (or it is gone).
 */
async function sourceAudience(
  db: Executor,
  orgId: string,
  creatorUserId: string | null,
  source: RoutineEventSource,
): Promise<string[] | "workspace" | null> {
  if (source.kind === "mailbox") {
    const [account] = await db
      .select({ owner: schema.mailAccounts.createdByUserId })
      .from(schema.mailAccounts)
      .where(and(eq(schema.mailAccounts.orgId, orgId), eq(schema.mailAccounts.id, source.id)));
    // A mailbox no one connected can't be placed.
    return account?.owner ? [account.owner] : null;
  }
  if (source.kind === "connection") {
    const [c] = await db
      .select({ owner: schema.connectorConnections.ownerUserId })
      .from(schema.connectorConnections)
      .where(
        and(
          eq(schema.connectorConnections.orgId, orgId),
          eq(schema.connectorConnections.id, source.id),
          isNull(schema.connectorConnections.revokedAt),
        ),
      );
    if (!c) return null;
    if (!c.owner) return "workspace";
    // A person's own connection: its events are theirs, for their routines alone.
    return c.owner === creatorUserId ? [c.owner] : null;
  }
  if (source.kind === "endpoint") {
    const [e] = await db
      .select({ id: schema.webhookEndpoints.id })
      .from(schema.webhookEndpoints)
      .where(and(eq(schema.webhookEndpoints.orgId, orgId), eq(schema.webhookEndpoints.id, source.id)));
    return e ? "workspace" : null;
  }
  return "workspace";
}

/**
 * `event` as the prompt of run `run` (a routine's, by `creatorUserId`) may show it: whole, or `deniedEvent`. A personal
 * agent's run that is shown it takes it in (its source's audience) and is marked reached. Before the first model call.
 */
export async function routineEventAsRun<T extends Record<string, unknown> | null>(
  db: Executor,
  run: { orgId: string; id: string },
  agent: { scope: string },
  creatorUserId: string | null,
  event: T,
): Promise<T> {
  if (!event || !SOURCED.has(str(event.type))) return event;
  const source = sourceOfEvent(event);
  const audience = source ? await sourceAudience(db, run.orgId, creatorUserId, source) : null;
  if (!audience) return deniedEvent(event) as unknown as T;
  if (agent.scope !== "personal") return event;
  if (audience !== "workspace") {
    const decision = await decideHeld(db, run.orgId, run.id, [{ id: "event", audience }]);
    if (!decision.admitted.has("event")) return deniedEvent(event) as unknown as T;
    await decision.takeIn(["event"], { mark: false });
  }
  // Read from outside its conversation, and placed in none every member reads: reached (`unknown`).
  await markRead(db, run.orgId, run.id, [{ id: "event", unknown: true }]);
  return event;
}
