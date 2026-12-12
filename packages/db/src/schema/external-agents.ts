import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { appGrants } from "./apps";
import { users } from "./auth";
import { channels } from "./chat";
import { organizations } from "./tenancy";

/**
 * External agents (ADR 0281): an agent row (`agents.external`) whose brain lives outside agentes.chat. This row holds
 * how it is reached and how it signs in: its own `/mcp` token for headless clients, and an outgoing wake webhook with a
 * bearer key (a Grok Bot routine's "POST to" and key). Connections made on the consent screen "as this agent" are
 * `app_grants` rows with `agent_id`.
 */
export const externalAgents = pgTable(
  "external_agents",
  {
    agentId: uuid()
      .primaryKey()
      .references(() => agents.id, { onDelete: "cascade" }),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** sha256 of its own `/mcp` token (`agx_…`, shown once). Null: none (OAuth connections still work). */
    tokenHash: text().unique(),
    /** The token's last four characters, to tell which one is in use. */
    tokenHint: text(),
    tokenCreatedAt: timestamp({ withTimezone: true }),
    /** Where a wake is POSTed, authenticated as `webhook_auth` says. Null: no outgoing webhook. */
    webhookUrl: text(),
    /** The key (bearer key, `whsec_` secret or header value), sealed with the workspace's key (envelope encryption). */
    webhookKeyCiphertext: text(),
    webhookWrappedDataKey: text(),
    webhookKekId: text(),
    /** The key's last four characters, for the settings page. */
    webhookKeyHint: text(),
    /**
     * How the webhook authenticates (ADR 0281 §5): `bearer` (the key as `Authorization: Bearer`), `hmac` (Standard
     * Webhooks signatures with a `whsec_` secret the server made) or `header` (the key as the value of
     * `webhook_header_name`). The secret is sealed for the origin, the mode and the header's name together.
     */
    webhookAuth: text().$type<"bearer" | "hmac" | "header">().notNull().default("bearer"),
    webhookHeaderName: text(),
    /** A request body template of the receiver's own shape (ADR 0281 §5); null: ADR 0281's default body. */
    webhookBody: text(),
    /** `hmac`: the secret it replaced, signing beside the new one until `webhook_previous_until` (a rotation's overlap). */
    webhookPreviousCiphertext: text(),
    webhookPreviousWrappedDataKey: text(),
    webhookPreviousKekId: text(),
    webhookPreviousUntil: timestamp({ withTimezone: true }),
    /** The template it was set up from (`EXTERNAL_TEMPLATES`); null: by hand. */
    template: text(),
    /** The last delivery's outcome, for the settings page. */
    webhookLastAt: timestamp({ withTimezone: true }),
    webhookLastError: text(),
    /** Its last call to `/mcp` as itself (any connection), bumped at most once a minute. */
    lastSeenAt: timestamp({ withTimezone: true }),
    /** Its last wake. */
    lastWakeAt: timestamp({ withTimezone: true }),
    /**
     * The last inbox position handed out (`external_agent_wakes.seq`). Taken by `update … returning` in the wake's own
     * transaction, so the row lock orders its wakes by commit: a reader past position n never misses one below it.
     */
    wakeSeq: bigint({ mode: "number" }).notNull().default(0),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index().on(t.orgId),
    check("external_agents_webhook_auth", sql`${t.webhookAuth} in ('bearer', 'hmac', 'header')`),
  ],
);

/**
 * A personal external agent's credentials, parked by the deploy before a server that predates personal agents serves
 * this database (ADR 0283 §11): its whole `external_agents` row (token, webhook, seq) and its OAuth grants as they were.
 * Parked, the older server finds no row to rotate or re-point; once a server with personal agents is back, the row
 * comes back as it was and every grant made or changed meanwhile is ended. Written and read only by the deploy's SQL.
 */
export const personalAgentParkedCredentials = pgTable("personal_agent_parked_credentials", {
  /** No foreign key: an agent deleted meanwhile simply isn't restored. */
  agentId: uuid().primaryKey(),
  /** Gone with its workspace. */
  orgId: uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** `to_jsonb(external_agents)` when it was parked. */
  external: jsonb().notNull(),
  /** Its live grants then: `[{ id, generation }]`. */
  grants: jsonb().notNull().default([]),
  parkedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Its inbox: one row per message that woke it (a mention, a DM, a reply in a thread it is in), in the order they were
 * committed (`seq`, the cursor). A wake carries the hop and stretch of the run that handed off to it, so what the agent
 * posts in answer stays within the agents' chain limits. Kept 30 days (`pruneExternalWakes`).
 */
export const externalAgentWakes = pgTable(
  "external_agent_wakes",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** The message that woke it (no foreign key: `messages` is partitioned, ADR 0009). */
    messageId: uuid().notNull(),
    channelId: uuid().notNull(),
    /** The thread it was in; null: the conversation's main timeline. */
    threadRootId: uuid(),
    /** `consultation` and `note`: another agent's question or hand-off in the two agents' DM (ADR 0283 §13). */
    reason: text().$type<"mention" | "dm" | "thread" | "consultation" | "note">().notNull(),
    /** Hop of a reply to it (the waking run's), and that run's stretch (ADR 0089). */
    hop: integer().notNull().default(1),
    stretchId: uuid(),
    /** Its place in the agent's inbox, from `external_agents.wake_seq`: increasing in commit order, maybe with gaps. */
    seq: bigint({ mode: "number" }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("external_agent_wakes_reason", sql`${t.reason} in ('mention', 'dm', 'thread', 'consultation', 'note')`),
    unique().on(t.agentId, t.messageId),
    unique().on(t.agentId, t.seq),
    index().on(t.createdAt),
    foreignKey({ columns: [t.orgId, t.channelId], foreignColumns: [channels.orgId, channels.id] }).onDelete("cascade"),
  ],
);

/**
 * An external agent's `idempotency_key`s (ADR 0281): claimed in the same transaction as the message it posts, so two
 * calls with one key at once post once (the second waits for the first's commit and gets its message). A key lives a
 * day; an older claim is taken again, and the daily prune drops them.
 */
export const externalAgentPosts = pgTable(
  "external_agent_posts",
  {
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    key: text().notNull(),
    /**
     * Where the key posts: the conversation and the thread (`<channel id>/<thread root id or nothing>`). The same key
     * asked for anywhere else is refused, never answered with this post.
     */
    target: text().notNull(),
    /** The message the key posted (no foreign key: `messages` is partitioned, ADR 0009); null until it is written. */
    messageId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.key] }), index().on(t.createdAt)],
);

/**
 * A webhook subscription to an MCP event (SEP-3415, ADR 0281), made by `events/subscribe` on `/mcp` as an external
 * agent. Its id is derived from its key (principal, url, name, arguments), so a subscribe again refreshes it. Kept in
 * Postgres (several servers deliver), with a finite lifetime the client refreshes; an expired one is swept.
 */
export const mcpEventSubscriptions = pgTable(
  "mcp_event_subscriptions",
  {
    /** `sub_` and 32 hex characters of the sha256 of the key. */
    id: text().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** Who subscribed: `grant:<id>` (an OAuth connection as the agent) or `token:<agentId>` (its own token). */
    principal: text().notNull(),
    /** The connection it came from: revoking it ends the subscription. */
    grantId: uuid().references(() => appGrants.id, { onDelete: "cascade" }),
    /** The connection's generation it was made in (`app_grants.generation`): delivered only while it is the same. */
    grantGeneration: integer(),
    name: text().notNull(),
    arguments: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    url: text().notNull(),
    /** The client's signing secret (`whsec_…`), sealed with the workspace's key. */
    secretCiphertext: text().notNull(),
    secretWrappedDataKey: text().notNull(),
    secretKekId: text().notNull(),
    /** The secret it replaced, signed with too until `previous_until` (a rotation's grace). */
    previousCiphertext: text(),
    previousWrappedDataKey: text(),
    previousKekId: text(),
    previousUntil: timestamp({ withTimezone: true }),
    /** The endpoint echoed a verification challenge (the anti-flooding handshake). */
    verifiedAt: timestamp({ withTimezone: true }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    /** Delivery suspended after failing for a while; a refresh turns it on again. */
    active: boolean().notNull().default(true),
    lastDeliveryAt: timestamp({ withTimezone: true }),
    /** A category (`timeout`, `http_4xx`…), never the endpoint's own answer. */
    lastError: text(),
    failedSince: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.agentId), index().on(t.principal), index().on(t.expiresAt)],
);

/** One private OAuth grant and one ordered inbox cursor per T3 agent (ADR 0294). */
export const t3Bindings = pgTable("t3_bindings", {
  agentId: uuid()
    .primaryKey()
    .references(() => externalAgents.agentId, { onDelete: "cascade" }),
  orgId: uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  owner: text()
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  origin: text().notNull(),
  generation: uuid().notNull().defaultRandom(),
  pending: text(),
  pendingUntil: timestamp({ withTimezone: true }),
  credential: jsonb().$type<{ ciphertext: string; wrappedDataKey: string; kekId: string }>(),
  expires: timestamp({ withTimezone: true }),
  environmentId: text(),
  threadId: text().unique(),
  allowedUsers: text().array().notNull().default([]),
  allowedChannels: uuid().array().notNull().default([]),
  cursor: bigint({ mode: "number" }).notNull().default(0),
  activeWake: uuid(),
  remoteRun: text(),
  state: text().notNull().default("authorizing"),
});

// The exact preview lives only on the reply. Its digest and operation survive message deletion.
export const externalApprovals = pgTable(
  "external_approvals",
  {
    managed: boolean().notNull().default(false),
    orgId: uuid().notNull(),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    operationId: text().notNull(),
    channelId: uuid().notNull(),
    postId: uuid().notNull(),
    sourceMessageId: uuid().notNull(),
    messageId: uuid().notNull(),
    requesterId: text().notNull(),
    roleIds: uuid().array().notNull(),
    digest: text().notNull(),
    status: text().notNull().default("pending"),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    decidedBy: text(),
    decidedAt: timestamp({ withTimezone: true }),
    claimedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.operationId] }),
    unique().on(t.orgId, t.messageId),
    foreignKey({ columns: [t.orgId, t.channelId], foreignColumns: [channels.orgId, channels.id] }).onDelete("cascade"),
    index().on(t.agentId, t.status, t.decidedAt),
  ],
);
