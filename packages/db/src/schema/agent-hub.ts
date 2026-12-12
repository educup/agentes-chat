import {
  boolean,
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
import { channels } from "./chat";
import { orgRoles } from "./tenancy";

const scope = () => ({ orgId: uuid().notNull(), agentId: uuid().notNull() });
const now = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const object = () => jsonb().$type<Record<string, unknown>>();
export const agentHubInstallations = pgTable(
  "agent_hub_installations",
  {
    ...scope(),
    enabled: boolean().notNull().default(false),
    policyVersion: integer().notNull().default(0),
    revision: integer().notNull().default(0),
    manifest: object(),
    verifiedUrl: text(),
    delivery: text().notNull().default("poll"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.agentId] }),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [agents.orgId, agents.id] }).onDelete("cascade"),
  ],
);
const installation = [agentHubInstallations.orgId, agentHubInstallations.agentId] as const;
export const agentHubRevisions = pgTable(
  "agent_hub_revisions",
  { ...scope(), revision: integer().notNull(), manifest: object().notNull(), createdAt: now() },
  (t) => [
    primaryKey({ columns: [t.orgId, t.agentId, t.revision] }),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [...installation] }).onDelete("cascade"),
  ],
);
export const agentHubBindings = pgTable(
  "agent_hub_bindings",
  {
    ...scope(),
    id: uuid().defaultRandom().notNull(),
    source: text().$type<"agent" | "workspace">().notNull(),
    name: text().notNull(),
    title: text().notNull(),
    description: text().notNull(),
    effect: text().$type<"read" | "write" | "destructive">().notNull(),
    inputSchema: object().notNull(),
    revision: integer().notNull(),
    active: boolean().notNull().default(false),
    syncedAt: now(),
    config: object().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.agentId, t.id] }),
    unique().on(t.orgId, t.agentId, t.source, t.name),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [...installation] }).onDelete("cascade"),
  ],
);
export const agentHubRules = pgTable(
  "agent_hub_rules",
  {
    ...scope(),
    bindingId: uuid().notNull(),
    roleId: uuid().notNull(),
    decision: text().$type<"allow" | "deny" | "approve">().notNull(),
    context: text().$type<"any" | "dm" | "channel" | "case">().notNull(),
    channelId: uuid(),
  },
  (t) => [
    unique("agent_hub_rule_scope")
      .on(t.orgId, t.agentId, t.bindingId, t.roleId, t.context, t.channelId)
      .nullsNotDistinct(),
    foreignKey({
      columns: [t.orgId, t.agentId, t.bindingId],
      foreignColumns: [agentHubBindings.orgId, agentHubBindings.agentId, agentHubBindings.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.roleId], foreignColumns: [orgRoles.orgId, orgRoles.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.channelId], foreignColumns: [channels.orgId, channels.id] }).onDelete("cascade"),
  ],
);
export const agentHubActivity = pgTable(
  "agent_hub_activity",
  {
    ...scope(),
    id: uuid().defaultRandom().primaryKey(),
    at: now(),
    action: text().notNull(),
    actorId: text(),
    bindingId: uuid(),
    decision: text(),
    policyVersion: integer().notNull(),
  },
  (t) => [
    index().on(t.orgId, t.agentId, t.at),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [...installation] }).onDelete("cascade"),
  ],
);
export const agentHubOperations = pgTable(
  "agent_hub_operations",
  {
    ...scope(),
    operationId: text().notNull(),
    principal: text().notNull(),
    wakeId: uuid().notNull(),
    messageId: uuid().notNull(),
    bindingId: text().notNull(),
    revision: integer().notNull(),
    tool: text().notNull(),
    source: text().notNull(),
    requesterId: text().notNull(),
    digest: text().notNull(),
    payload: object(),
    policyHash: text().notNull(),
    state: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    claimId: uuid(),
    receiptId: text(),
    createdAt: now(),
    updatedAt: now(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.agentId, t.operationId] }),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [agents.orgId, agents.id] }).onDelete("cascade"),
    index().on(t.orgId, t.agentId, t.state, t.expiresAt),
  ],
);
