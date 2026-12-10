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

/**
 * Of `tools`, those whose connected app's notes (its MCP server's instructions) run `run` may read (ADR 0283 §13,
 * eighteenth round, R1): a person's own connection is theirs alone, so a personal agent's run gets its notes only where
 * everyone it answers is that person (admitted with that audience, taken in, marked); a workspace connection's notes
 * pass as before. Any other agent's run: all of them.
 */
export async function connectorNotesAsRun<T extends { connectionId?: string | null; serverInstructions?: string }>(
  db: Executor,
  run: { orgId: string; id: string },
  agent: { scope: string },
  tools: readonly T[],
): Promise<T[]> {
  const ids = [
    ...new Set(tools.flatMap((t) => (t.connectionId && t.serverInstructions ? [t.connectionId] : []))),
  ].filter((id) => UUID.test(id));
  if (agent.scope !== "personal" || ids.length === 0) return [...tools];
  const { inArray } = await import("@agenteschat/db");
  const owners = await db
    .select({ id: schema.connectorConnections.id, owner: schema.connectorConnections.ownerUserId })
    .from(schema.connectorConnections)
    .where(and(eq(schema.connectorConnections.orgId, run.orgId), inArray(schema.connectorConnections.id, ids)));
  const ownerOf = new Map(owners.map((c) => [c.id, c.owner]));
  const owned = ids.filter((id) => ownerOf.get(id));
  const decision = await decideHeld(
    db,
    run.orgId,
    run.id,
    owned.map((id) => ({ id, audience: [ownerOf.get(id) as string] })),
  );
  // A connection that isn't found here can't be placed: its notes stay out.
  const shown = new Set(ids.filter((id) => ownerOf.has(id) && (!ownerOf.get(id) || decision.admitted.has(id))));
  const taken = owned.filter((id) => shown.has(id));
  await decision.takeIn(taken, { mark: false });
  await markRead(
    db,
    run.orgId,
    run.id,
    taken.map((id) => ({ id, unknown: true })),
  );
  return tools.filter((t) => !t.connectionId || !t.serverInstructions || shown.has(t.connectionId));
}

/**
 * Of a chat routine's events (a message or a reaction in a channel it hears), those a personal agent's run may read
 * where it reports (ADR 0283 §13, eighteenth round, R1): every reader there reads the channel it came from, and a
 * message held to an audience fits them. Decided with no side effect; `chatEventsShown` takes in and marks those the
 * prompt renders. Any other agent's run: all of them.
 */
export async function chatEventsAsRun<T extends { messageId: string; channel: { id: string } }>(
  db: Executor,
  run: { orgId: string; id: string },
  personal: boolean,
  events: readonly T[],
): Promise<{ events: T[]; takeIn: (shown: readonly T[]) => Promise<void> }> {
  if (!personal || events.length === 0) return { events: [...events], takeIn: async () => {} };
  const { inArray } = await import("@agenteschat/db");
  const { anchorsOfRun } = await import("./consultation-audience");
  const { audienceOfAnchors } = await import("./reach");
  const ids = [...new Set(events.map((e) => e.messageId))];
  const rows = await db
    .select({
      id: schema.messages.id,
      channelId: schema.messages.channelId,
      threadId: schema.messages.threadId,
      audience: schema.messages.audience,
      runId: schema.messages.agentRunId,
    })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, run.orgId), inArray(schema.messages.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const readers = await audienceOfAnchors(db, run.orgId, await anchorsOfRun(db, run.orgId, run.id));
  const readersOf = new Map<string, Set<string>>();
  for (const place of new Set(events.map((e) => e.channel.id)))
    readersOf.set(place, new Set(await audienceOfAnchors(db, run.orgId, [place])));
  const decision = await decideHeld(
    db,
    run.orgId,
    run.id,
    rows.map((r) => ({ id: r.id, messageId: r.id, audience: r.audience, producerRunId: r.runId })),
  );
  const fit = events.filter(
    (e) =>
      byId.has(e.messageId) &&
      decision.admitted.has(e.messageId) &&
      readers.length > 0 &&
      readers.every((id) => readersOf.get(e.channel.id)?.has(id)),
  );
  return {
    events: fit,
    async takeIn(shown) {
      const got = shown.map((e) => e.messageId).filter((id) => byId.has(id));
      if (got.length === 0) return;
      await decision.takeIn(got, { mark: false });
      await markRead(
        db,
        run.orgId,
        run.id,
        got.map((id) => {
          const r = byId.get(id);
          return { id, messageId: id, channelId: r?.channelId, threadRootId: r?.threadId ?? null };
        }),
      );
    },
  };
}
