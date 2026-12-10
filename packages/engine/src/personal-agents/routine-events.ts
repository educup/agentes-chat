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
  | { kind: "issue"; id: string }
  | { kind: "hook" };

/** Events that come from outside, or name a record, and must name their source; any other passes (chat, calendar). */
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
  "issue.created",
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
  if (event.type === "issue.created" && UUID.test(str(event.issueId))) return { kind: "issue", id: str(event.issueId) };
  if (event.type === "webhook.received") return { kind: "hook" };
  return null;
}

/** The routine a run is for, as the gate reads it. */
export interface GatedRoutine {
  id: string | null;
  agentId: string;
  creatorUserId: string | null;
}

/** Whether the routine's creator manages what the workspace shares (its connections, webhooks, GitHub): ADR §14. */
async function managesShared(db: Executor, orgId: string, creatorUserId: string | null) {
  if (!creatorUserId) return false;
  const { can, getMembership } = await import("../organizations");
  const membership = await getMembership(db as never, creatorUserId, orgId);
  return Boolean(membership && can(membership, "manage_connectors"));
}

/**
 * Whose alone a source is (a mailbox's connector, a person's own connection), "workspace" for one the workspace
 * keeps, or null when the routine may no longer read it, checked live (ADR 0283 §13, eighteenth and nineteenth rounds):
 * - a mailbox: still connected, the agent still reads it (`mail:read`), it still watches for the creator
 *   (`watchesFor`); a personal agent's routine only for its owner's own mailbox;
 * - a connection: still connected; a person's own only for their routines; the workspace's, for a personal agent's
 *   routine, only when its owner manages connections (ADR §14);
 * - a webhook endpoint or GitHub: the workspace's, on the same terms;
 * - a task: one the creator sees (everyone the run answers too, `routineEventAsRun`);
 * - the routine's own address: its own.
 */
async function sourceAudience(
  db: Executor,
  orgId: string,
  routine: GatedRoutine,
  personal: boolean,
  source: RoutineEventSource,
): Promise<string[] | "workspace" | null> {
  const shared = async () =>
    !personal || (await managesShared(db, orgId, routine.creatorUserId)) ? ("workspace" as const) : null;
  if (source.kind === "mailbox") {
    const [account] = await db
      .select()
      .from(schema.mailAccounts)
      .where(
        and(
          eq(schema.mailAccounts.orgId, orgId),
          eq(schema.mailAccounts.id, source.id),
          isNull(schema.mailAccounts.revokedAt),
        ),
      );
    // A mailbox no one connected can't be placed.
    if (!account?.createdByUserId) return null;
    const { hasScope } = await import("../tools/scopes");
    const { watchesFor } = await import("../mail/watches");
    if (!(await hasScope(db as never, orgId, routine.agentId, account.id, "mail:read"))) return null;
    if (!(await watchesFor(db as never, orgId, routine.agentId, account, routine.creatorUserId))) return null;
    if (personal && account.createdByUserId !== routine.creatorUserId) return null;
    return [account.createdByUserId];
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
    if (!c.owner) return shared();
    // A person's own connection: its events are theirs, for their routines alone.
    return c.owner === routine.creatorUserId ? [c.owner] : null;
  }
  if (source.kind === "endpoint") {
    const [e] = await db
      .select({ id: schema.webhookEndpoints.id })
      .from(schema.webhookEndpoints)
      .where(and(eq(schema.webhookEndpoints.orgId, orgId), eq(schema.webhookEndpoints.id, source.id)));
    return e ? shared() : null;
  }
  if (source.kind === "github") {
    // The agent's repositories, as they are now (twentieth round): one taken off its list since reads as nothing.
    const { agentRepositoryList, parseRepo, repoInList } = await import("../git/repos");
    const named = parseRepo(source.repo);
    if (!named) return null;
    const allowed = await agentRepositoryList(db, orgId, routine.agentId);
    if (allowed.length > 0 && !repoInList(allowed, named.owner, named.repo)) return null;
    return shared();
  }
  if (source.kind === "issue") {
    if (!routine.creatorUserId) return null;
    const { personSeesIssueId } = await import("../issues");
    return (await personSeesIssueId(db as never, routine.creatorUserId, orgId, source.id)) ? "workspace" : null;
  }
  return "workspace";
}

/**
 * Whether a message of mailbox `accountId` may still reach routine `routine` (twentieth round): the routine still
 * watches that mailbox (`mail_watches`), and the agent's mail rules (`agentMailPolicy`: senders, window) still let it
 * read it.
 */
async function mailStillWatched(
  db: Executor,
  orgId: string,
  routine: GatedRoutine,
  accountId: string,
  message: Record<string, unknown>,
) {
  if (routine.id) {
    const [watch] = await db
      .select({ id: schema.mailWatches.id, folder: schema.mailWatches.folder, filter: schema.mailWatches.filter })
      .from(schema.mailWatches)
      .where(
        and(
          eq(schema.mailWatches.orgId, orgId),
          eq(schema.mailWatches.routineId, routine.id),
          eq(schema.mailWatches.accountId, accountId),
        ),
      );
    if (!watch) return false;
    // Read in the folder the watch still reads (twenty-second round): one kept without its folder can't be placed.
    if (str(message.folder) !== watch.folder) return false;
    // Its filter as it is now (thirty-first round): a watch narrowed since keeps out what only its old filter matched.
    const { queuedMatchesFilter } = await import("../mail/inbound");
    if (!queuedMatchesFilter((watch.filter ?? {}) as never, message)) return false;
  }
  // The one mailbox policy check (thirty-fifth round, H1): its folder, sender (as it came) and window, as they are now.
  const { agentMailPolicy, mailPolicyRefusal } = await import("../mail/policies");
  const policy = await agentMailPolicy(db as never, orgId, routine.agentId, accountId);
  const kept = (message.match ?? {}) as { address?: unknown };
  const from = str(message.from);
  const address =
    typeof kept.address === "string" ? kept.address : (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
  const facts = { folder: str(message.folder) || null, address: address || null, date: str(message.date) };
  return mailPolicyRefusal(policy, facts, new Date()) === null;
}

/** The grant a native connector's event needs of the routine's agent, by event type (ADR 0170 §5). */
const NATIVE_EVENT_SCOPES: Record<string, { scope: string; verb: string }> = {
  "telegram.message": { scope: "telegram:messages.read", verb: "read_messages" },
};

/**
 * A native connector's event (a Telegram message to a bot), as webhook calls are read (ADR 0283 §13, thirty-fifth
 * round, H2): the audience stored with it as it came, intersected with who may read the connection now
 * (`sourceAudience`), only while the routine's agent holds its grant; one kept without an audience can't be placed. A
 * restricted one (a person's own bot's) reaches only a personal run held to it, never a workspace agent's run.
 */
async function nativeEventAudience(
  db: Executor,
  orgId: string,
  routine: GatedRoutine,
  personal: boolean,
  event: Record<string, unknown>,
  connectionId: string,
  scope: { scope: string; verb: string },
): Promise<string[] | "workspace" | null> {
  // The agent's effective access to the connection's reading tool (thirty-seventh round, M6): its `connector:*`
  // default, a tool's own allow or denial, and the scope, as the gateway decides a call.
  const [connection] = await db
    .select({
      toolPrefix: schema.connectorConnections.toolPrefix,
      connector: schema.connectorConnections.connector,
      label: schema.connectorConnections.label,
    })
    .from(schema.connectorConnections)
    .where(and(eq(schema.connectorConnections.orgId, orgId), eq(schema.connectorConnections.id, connectionId)));
  if (!connection) return null;
  const { grantedScopeKeys, isAllowed, toolAccess } = await import("../tools/scopes");
  const { exposedToolName } = await import("../connectors/mcp");
  const { toolPrefixOfConnection } = await import("../connectors/connections");
  const granted = await grantedScopeKeys(db, orgId, routine.agentId);
  // Named as the native tool is (`connectors/native`), so a tool's own allow or denial counts.
  const prefix = toolPrefixOfConnection(connection).replace(/-/g, "_");
  const tool = { name: exposedToolName(prefix, scope.verb), scope: scope.scope, connectionId };
  if (!isAllowed(toolAccess(granted, tool))) return null;
  const live = await sourceAudience(db, orgId, routine, personal, { kind: "connection", id: connectionId });
  if (!live) return null;
  const stored = (event.source as { audience?: unknown } | undefined)?.audience;
  if (stored !== "workspace" && !Array.isArray(stored)) return null;
  const was =
    stored === "workspace"
      ? ("workspace" as const)
      : (stored as unknown[]).filter((id): id is string => typeof id === "string");
  const effective = was === "workspace" ? live : live === "workspace" ? was : was.filter((id) => live.includes(id));
  if (effective === "workspace") return "workspace";
  if (effective.length === 0) return null;
  return personal ? effective : null;
}

/**
 * A call to a webhook routine's address, as its source decides (nineteenth round): one a connected app sent (its
 * `connectionId`) only while that connection is still connected and the routine may still take its events
 * (`connectorTriggerAllowed`, the connection's grant to the agent), with that connection's audience; any other, the
 * routine's own.
 */
async function callAudience(
  db: Executor,
  orgId: string,
  routine: GatedRoutine,
  personal: boolean,
  call: Record<string, unknown>,
  _runId: string,
): Promise<string[] | "workspace" | null> {
  const connectionId = str(call.connectionId);
  // A call sent to the routine's own address says so (`origin: "raw"`, twentieth round). One that names neither can't
  // be placed, whatever the routine is now (twenty-first round): switched from a connected app to its own address, its
  // hook no longer says the app was ever behind it.
  if (!connectionId) return call.origin === "raw" ? "workspace" : null;
  if (!UUID.test(connectionId) || !routine.id) return null;
  const { connectorTriggerAllowed, sourceOf } = await import("../connector-triggers");
  const [hook] = await db
    .select({ source: schema.routineHooks.source })
    .from(schema.routineHooks)
    .where(and(eq(schema.routineHooks.orgId, orgId), eq(schema.routineHooks.routineId, routine.id)));
  const source = sourceOf(hook?.source);
  if (!source || source.connectionId !== connectionId) return null;
  if (!(await connectorTriggerAllowed(db as never, orgId, routine.id, source))) return null;
  const live = await sourceAudience(db, orgId, routine, personal, { kind: "connection", id: connectionId });
  if (!live) return null;
  // Who it was for when it came (twenty-ninth round), intersected with who may read the connection now: both stored
  // forms through one intersection (thirty-first round, M7). A connected app's call kept without one can't be placed;
  // a connection moved to the workspace since doesn't widen what was one person's, nor one narrowed since what is now.
  const stored = call.audience;
  if (stored !== "workspace" && !Array.isArray(stored)) return null;
  const was =
    stored === "workspace"
      ? ("workspace" as const)
      : (stored as unknown[]).filter((id): id is string => typeof id === "string");
  const effective = was === "workspace" ? live : live === "workspace" ? was : was.filter((id) => live.includes(id));
  if (effective === "workspace") return "workspace";
  if (effective.length === 0) return null;
  // A restricted call reaches a personal run held to it (`decideHeld`); never a workspace agent's run, whose words and
  // ledger others read, whoever its report goes to now.
  return personal ? effective : null;
}

/**
 * `event` as the prompt of run `run` (of `routine`) may show it (ADR 0283 §13, eighteenth and nineteenth rounds, R1):
 * every event it carries (one, the joined `events`, a webhook's `calls`) decided on its own source, live; for a
 * personal agent's run also on its audience (a person's own source admitted with that person, a task only where
 * everyone the run answers sees it). What is kept is shown, rebuilt from the kept entries alone (their summary too);
 * nothing kept: `deniedEvent`. A personal agent's run takes in and is marked for what it is shown. Before the first
 * model call, and again where a tool reads the event (`read_webhook_call`).
 */
export async function routineEventAsRun<T extends Record<string, unknown> | null>(
  db: Executor,
  run: { orgId: string; id: string },
  agent: { scope: string },
  routine: GatedRoutine,
  event: T,
  /** `take: false`: decide alone (a tool's listing, a call it may not return): nothing taken in nor marked (R5). */
  options: { take?: boolean } = {},
): Promise<T> {
  return projected(await gatedEvent(db, run, agent, routine, event, options));
}

/**
 * What the run is shown of an admitted event (thirty-fifth round, M6): the bookkeeping the gate read is taken out after
 * admission (a queued message's `match`, the audience stored with an event's source), so the prompt's event block
 * holds the messages themselves.
 */
function projected<T extends Record<string, unknown> | null>(event: T): T {
  if (!event) return event;
  const plain = (e: Record<string, unknown>) => {
    const { match: _match, ...rest } = e;
    const source = rest.source as Record<string, unknown> | undefined;
    if (source && typeof source === "object" && "audience" in source) {
      const { audience: _audience, ...place } = source;
      return { ...rest, source: place };
    }
    return rest;
  };
  const out: Record<string, unknown> = plain(event as Record<string, unknown>);
  for (const key of ["messages", "events"])
    if (Array.isArray(out[key])) out[key] = (out[key] as Record<string, unknown>[]).map(plain);
  return out as T;
}

async function gatedEvent<T extends Record<string, unknown> | null>(
  db: Executor,
  run: { orgId: string; id: string },
  agent: { scope: string },
  routine: GatedRoutine,
  event: T,
  options: { take?: boolean },
): Promise<T> {
  if (!event || !SOURCED.has(str(event.type))) return event;
  const personal = agent.scope === "personal";
  const type = str(event.type);
  const joined = Array.isArray(event.events) ? (event.events as Record<string, unknown>[]) : null;
  const calls =
    type === "webhook.received" && Array.isArray(event.calls) ? (event.calls as Record<string, unknown>[]) : null;
  // Mail: each message by the mailbox it came from (`accountId`, else the event's: twentieth round), so a batch that
  // outlived a change of mailbox never reads one mailbox's mail as another's.
  const mails =
    type === "email.received" && Array.isArray(event.messages) ? (event.messages as Record<string, unknown>[]) : null;
  const entries = joined
    ? joined.map((e) => ({ ...e, type }))
    : calls
      ? calls
      : mails
        ? mails.map((m) => ({ ...m, type, accountId: str(m.accountId) || str(event.accountId) }))
        : [event as Record<string, unknown>];
  const audiences = await Promise.all(
    entries.map(async (e) => {
      if (calls) return callAudience(db, run.orgId, routine, personal, e, run.id);
      const source = sourceOfEvent(e);
      const scope = NATIVE_EVENT_SCOPES[str(e.type)];
      if (source?.kind === "connection" && scope)
        return nativeEventAudience(db, run.orgId, routine, personal, e, source.id, scope);
      const audience = source ? await sourceAudience(db, run.orgId, routine, personal, source) : null;
      if (
        audience &&
        mails &&
        source?.kind === "mailbox" &&
        !(await mailStillWatched(db, run.orgId, routine, source.id, e))
      )
        return null;
      return audience;
    }),
  );
  // A personal agent's run: a person's own source fits it only where everyone it answers is that person; a task,
  // only where everyone it answers sees it.
  const held = personal
    ? await decideHeld(
        db,
        run.orgId,
        run.id,
        audiences.flatMap((a, i) => (Array.isArray(a) ? [{ id: String(i), audience: a }] : [])),
      )
    : null;
  const issueFits = async (e: Record<string, unknown>) => {
    const source = sourceOfEvent(e);
    if (!personal || source?.kind !== "issue") return true;
    const { readersOfRun } = await import("./consultation-audience");
    const { personSeesIssueId } = await import("../issues");
    // The audience the run keeps (twenty-first round), someone who left the report's place since included.
    const readers = await readersOfRun(db, run.orgId, run.id);
    if (readers.length === 0) return false;
    for (const id of readers) if (!(await personSeesIssueId(db as never, id, run.orgId, source.id))) return false;
    return true;
  };
  const kept: number[] = [];
  for (const [i, a] of audiences.entries()) {
    if (!a) continue;
    if (personal && Array.isArray(a) && !held?.admitted.has(String(i))) continue;
    if (!(await issueFits(entries[i] as Record<string, unknown>))) continue;
    kept.push(i);
  }
  if (kept.length === 0) return deniedEvent(event) as unknown as T;
  if (personal && options.take !== false) {
    await held?.takeIn(kept.map(String), { mark: false });
    // Each shown entry places the run: a task by its own row, anything else from outside (`unknown`) reaches it.
    await markRead(
      db,
      run.orgId,
      run.id,
      kept.map((i) => {
        const source = calls ? null : sourceOfEvent(entries[i] as Record<string, unknown>);
        return source?.kind === "issue" ? { id: `e${i}`, refs: [source.id] } : { id: `e${i}`, unknown: true };
      }),
    );
  }
  if (kept.length === entries.length) return event;
  const dropped = entries.length - kept.length;
  const extra = (typeof event.extra === "number" ? event.extra : 0) + dropped;
  const keptEntries = kept.map(
    (i) => (joined ? joined[i] : calls ? calls[i] : mails ? mails[i] : event) as Record<string, unknown>,
  );
  if (calls) return { ...event, calls: keptEntries, extra, summary: `${keptEntries.length} webhook call(s)` } as T;
  if (mails)
    return {
      ...event,
      messages: keptEntries,
      extra,
      // Rebuilt from the kept messages alone: no mailbox's address, nothing of one left out.
      summary: [
        `${keptEntries.length + extra} new email(s):`,
        ...keptEntries.map((m) => `- ${str(m.date)} · ${str(m.from)} · "${str(m.subject)}" · id ${str(m.id)}`),
      ].join("\n"),
    } as T;
  return {
    type,
    events: keptEntries,
    extra,
    summary: [
      `${keptEntries.length + extra} events since the last run (newest last):`,
      ...keptEntries.map((e) => `- ${str(e.summary).slice(0, 300)}`),
      ...(extra > 0 ? [`(and ${extra} more not shown)`] : []),
    ].join("\n"),
  } as unknown as T;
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
  const { readersOfRun } = await import("./consultation-audience");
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
  // The audience the run keeps (twenty-first round), someone who left the report's place since included.
  const readers = await readersOfRun(db, run.orgId, run.id);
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
