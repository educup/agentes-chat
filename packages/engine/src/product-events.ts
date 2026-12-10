import { ANALYTICS_LIBRARY, type AnalyticsCall, type ProductAnalyticsSender } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, ne, schema, sql } from "@agenteschat/db";
import { resolveLocale } from "@agenteschat/i18n/locale";
import { type EnqueueInput, enqueue, enqueueBatch } from "./outbox";

/**
 * Product analytics (ADR 0274), the server's part: what happens inside the workspaces, whatever app it was done from
 * (web, phone, desktop, an agent, the API), sent by this server alone to the collector at `ANALYTICS_API_URL`. (The
 * apps' views and events are their tracker's, `@agenteschat/analytics`, forwarded as they come.) Each event names the
 * account that did it (its id) and carries ids, counts and choices, never a name or anything anyone wrote; the
 * person's e-mail and language go in `identify`, when the collector hasn't had them from this process. A `first_*`
 * event goes once per workspace, with the first of its kind: its activation, step by step.
 *
 * Queued on the outbox (`PRODUCT_EVENT_JOB`), never in the way of what it describes: a failure to queue is dropped.
 * The job sends only while the person allows it (`ALLOWED`), so turning it off holds back what was queued too. With no collector at boot nothing is queued at all (`enableProductEvents`).
 */
export const PRODUCT_EVENT_JOB = "product_analytics.track";
/** A deleted account's person leaves the collector (`enqueueAnalyticsDelete`). */
export const PRODUCT_DELETE_JOB = "product_analytics.delete";
/** The backoff tops out at 3 h: telling the collector keeps trying through an outage for about 30 days. */
const DELETE_ATTEMPTS = 240;

/** What the person chose, else on only where nobody has to ask first. */
const ALLOWED = sql<boolean>`coalesce(${schema.users.productAnalytics}, not ${schema.users.productAnalyticsAsk})`;

/** Every event the server sends, by name: one list, so a collector's dashboards can be set up from it. */
export type ProductEvent =
  | "signed_up"
  | "workspace_created"
  | "connector_connected"
  | "first_connector_connected"
  | "skill_added"
  | "first_skill_added"
  | "agent_created"
  | "routine_created"
  | "first_routine_created"
  | "ai_account_connected"
  | "first_ai_account_connected"
  | "computer_connected"
  | "first_computer_connected"
  | "invitation_sent"
  | "first_invitation_sent"
  | "member_joined"
  | "first_member_joined"
  | "plan_started";

/** An event's properties: ids, counts and choices only. */
export type ProductEventProps = Record<string, string | number | boolean>;

let enabled = false;

/** At boot, with a collector (`Adapters.productAnalytics`): until then, and in tests, nothing is queued. */
export function enableProductEvents(on = true) {
  enabled = on;
}

/** Whether events are queued at all: a hook that reads something only for them skips it otherwise. */
export const productEventsOn = () => enabled;

/** One event to send, with its own id (a collector drops a repeat) and when. */
export interface ProductEventItem {
  type: "track";
  id: string;
  event: string;
  props: ProductEventProps;
  at: string;
}

export interface ProductEventInput {
  /** The workspace it happened in; null for the account itself (`signed_up`). */
  orgId: string | null;
  /** Who did it; none (a routine, the system): nothing is sent. */
  userId: string | null | undefined;
  event: ProductEvent;
  props?: ProductEventProps;
  /** Sent once for this key, whoever else gets there too (two paths that see the same thing happen). */
  once?: string;
  /**
   * The workspace's first of its kind: `event` goes too when `is` says so, read after the thing was made (so `is` sees
   * it: one of its kind is the first). Queued once per workspace whatever `is` says later.
   */
  first?: { event: ProductEvent; is: (db: Executor) => Promise<boolean> };
}

/** The outbox job that sends `payload`. */
const jobOf = (orgId: string | null, payload: ProductEventPayload): EnqueueInput => ({
  orgId,
  kind: PRODUCT_EVENT_JOB,
  payload: payload as unknown as Record<string, unknown>,
  maxAttempts: 5,
});

/**
 * Queues one event (and its workspace's first, when it is one). It never throws. Best with the database once the change
 * committed; inside the change's transaction (where the hook has only that) the job commits with it.
 */
export async function productEvent(db: Executor, input: ProductEventInput): Promise<void> {
  const userId = input.userId;
  if (!enabled || !userId) return;
  try {
    // A savepoint inside the change's transaction (a transaction of its own outside one): a statement that fails here
    // rolls back to it and leaves the change's transaction as it was. Without it, Postgres would refuse every later
    // statement of that transaction, and its commit would end as a rollback.
    await db.transaction(async (tx) => {
      const at = new Date().toISOString();
      const props: ProductEventProps = { ...input.props, ...(input.orgId ? { workspace: input.orgId } : {}) };
      // A key makes the outbox keep one job for it (`once`, a workspace's first).
      const job = (event: ProductEvent, key: string | null): EnqueueInput => ({
        ...jobOf(input.orgId, { userId, items: [{ type: "track", id: crypto.randomUUID(), event, props, at }] }),
        ...(key ? { dedupeKey: `${PRODUCT_EVENT_JOB}:${event}:${key}` } : {}),
      });
      const jobs = [job(input.event, input.once ?? null)];
      if (input.first && input.orgId && (await input.first.is(tx))) jobs.push(job(input.first.event, input.orgId));
      await enqueueBatch(tx, jobs);
    });
  } catch {
    // Analytics never fails what it describes.
  }
}

/** How many rows of a count came back (`count(*)::int`), 0 for none. */
const counted = (rows: { n: number }[]) => rows[0]?.n ?? 0;
const n = sql<number>`count(*)::int`;

/**
 * `first.is` for each kind, read after the new one was made: removed and revoked ones count too, so a workspace's first
 * is its first ever.
 */
export const firstIn = {
  /** Apps of every kind: catalog and custom connections, mailboxes and databases. */
  connector: (orgId: string) => async (db: Executor) => {
    const [apps, mail, databases] = await Promise.all([
      db.select({ n }).from(schema.connectorConnections).where(eq(schema.connectorConnections.orgId, orgId)),
      db.select({ n }).from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, orgId)),
      db.select({ n }).from(schema.dbConnections).where(eq(schema.dbConnections.orgId, orgId)),
    ]);
    return counted(apps) + counted(mail) + counted(databases) <= 1;
  },
  skill: (orgId: string) => async (db: Executor) =>
    counted(await db.select({ n }).from(schema.skills).where(eq(schema.skills.orgId, orgId))) <= 1,
  /** Routines people set up: not a reminder, nor a dashboard widget's refresh. */
  routine: (orgId: string) => async (db: Executor) =>
    counted(
      await db
        .select({ n })
        .from(schema.routines)
        .where(
          and(
            eq(schema.routines.orgId, orgId),
            sql`coalesce(${schema.routines.target}->>'type', '') <> 'widget'`,
            sql`${schema.routines.target}->'reminder' is null`,
          ),
        ),
    ) <= 1,
  /** AI of every kind: API keys and plans signed in on a computer (not one still signing in). */
  aiAccount: (orgId: string) => async (db: Executor) => {
    const [keys, plans] = await Promise.all([
      db.select({ n }).from(schema.providerCredentials).where(eq(schema.providerCredentials.orgId, orgId)),
      db
        .select({ n })
        .from(schema.machineAccounts)
        .where(and(eq(schema.machineAccounts.orgId, orgId), ne(schema.machineAccounts.status, "signing_in"))),
    ]);
    return counted(keys) + counted(plans) <= 1;
  },
  /** Computers people connected (not the server's own, nor one the Cloud provides). */
  computer: (orgId: string) => async (db: Executor) =>
    counted(
      await db
        .select({ n })
        .from(schema.machines)
        .where(and(eq(schema.machines.orgId, orgId), eq(schema.machines.kind, "connected"))),
    ) <= 1,
  /** E-mail invitations and invite links. */
  invitation: (orgId: string) => async (db: Executor) => {
    const [mails, links] = await Promise.all([
      db.select({ n }).from(schema.organizationInvitations).where(eq(schema.organizationInvitations.orgId, orgId)),
      db.select({ n }).from(schema.organizationInviteLinks).where(eq(schema.organizationInviteLinks.orgId, orgId)),
    ]);
    return counted(mails) + counted(links) <= 1;
  },
  /** The first person in after whoever made the workspace. */
  member: (orgId: string) => async (db: Executor) =>
    counted(
      await db.select({ n }).from(schema.organizationMembers).where(eq(schema.organizationMembers.orgId, orgId)),
    ) <= 2,
};

export interface ProductEventPayload {
  userId: string;
  items: ProductEventItem[];
}

/** How many people this process remembers having said to the collector. */
const IDENTIFIED_MAX = 10_000;
/** Who this process said to the collector, with what: `identify` goes again when any of it changes. */
const identified = new Set<string>();

/** Forgets who was said (a test starts afresh). */
export function forgetIdentified() {
  identified.clear();
}

function rememberIdentified(key: string) {
  identified.add(key);
  if (identified.size > IDENTIFIED_MAX) {
    const oldest = identified.values().next().value;
    if (oldest !== undefined) identified.delete(oldest);
  }
}

/**
 * The `PRODUCT_EVENT_JOB` handler: sends the job's events (after an `identify` when this process hasn't said the person
 * with these traits) unless the person turned analytics off meanwhile, or the collector is gone (a restart without it).
 * A collector's refusal is dropped; a failure to reach it throws, for a retry.
 */
export async function sendProductEvents(
  deps: { db: Database; sender: ProductAnalyticsSender | null | undefined },
  payload: ProductEventPayload,
): Promise<void> {
  if (!deps.sender || !Array.isArray(payload.items) || payload.items.length === 0) return;
  const [person] = await deps.db
    .select({ on: ALLOWED, email: schema.users.email, locale: schema.users.locale })
    .from(schema.users)
    .where(eq(schema.users.id, payload.userId));
  if (!person?.on) return;
  const traits = { email: person.email, ...(person.locale ? { language: resolveLocale(person.locale) } : {}) };
  const context = { traits, library: { name: ANALYTICS_LIBRARY } };
  const said = JSON.stringify([payload.userId, traits.email, traits.language ?? null]);
  const calls: AnalyticsCall[] = [];
  if (!identified.has(said)) {
    calls.push({
      type: "identify",
      messageId: crypto.randomUUID(),
      userId: payload.userId,
      traits,
      timestamp: new Date().toISOString(),
      context,
    });
  }
  for (const item of payload.items) {
    calls.push({
      type: "track",
      messageId: item.id,
      userId: payload.userId,
      event: item.event,
      properties: item.props,
      timestamp: item.at,
      context,
    });
  }
  if ((await deps.sender.send(calls)) === "sent") rememberIdentified(said);
}

export interface ProductDeletePayload {
  userId: string;
  email: string;
  /** The call's id, the same on each retry. */
  id: string;
  at: string;
}

/**
 * Queues telling the collector to delete a person, in the transaction that deletes their account, before its row goes:
 * the job keeps their address. Whatever they chose, since it may hold what came before a no.
 */
export async function enqueueAnalyticsDelete(tx: Executor, userId: string) {
  if (!enabled) return;
  const [row] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId));
  if (!row) return;
  const payload: ProductDeletePayload = {
    userId,
    email: row.email,
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
  };
  // No org_id: the job outlives every workspace.
  await enqueue(tx, { orgId: null, kind: PRODUCT_DELETE_JOB, payload: { ...payload }, maxAttempts: DELETE_ATTEMPTS });
}

/**
 * The `PRODUCT_DELETE_JOB` handler: one `delete` call. Unlike an event it isn't dropped when the collector refuses it (a
 * wrong key, a collector switched off or from before `delete`) or when none is set any more: the job tries again.
 */
export async function sendProductDelete(
  sender: ProductAnalyticsSender | null | undefined,
  payload: ProductDeletePayload,
): Promise<void> {
  const answer = await sender?.send([
    {
      type: "delete",
      messageId: payload.id,
      userId: payload.userId,
      timestamp: payload.at,
      context: { traits: { email: payload.email }, library: { name: ANALYTICS_LIBRARY } },
    },
  ]);
  if (answer !== "sent") throw new Error(`product analytics: a delete didn't go (${answer ?? "no collector"})`);
}
