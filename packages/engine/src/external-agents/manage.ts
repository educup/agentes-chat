import type { KeyWrapper, PubSub } from "@agenteschat/adapters";
import { and, type Database, desc, eq, gt, inArray, isNull, schema, sql } from "@agenteschat/db";
import { type Agent, agentView, createAgent, NEW_AGENT_DEFAULTS } from "../agents";
import { revokeAppGrants } from "../apps/revoke";
import { randomBase62 } from "../apps/urls";
import { isPersonalAgent, managesAgent, ownsAgent } from "../audience";
import { recordAudit } from "../audit";
import { openSecret, type SealedSecret, sealSecret, sha256 } from "../crypto";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { assertPublicCallbackUrl, type ResolveHost } from "../net-guard";
import { type Membership, requireActiveMembership, requireChangePermission } from "../organizations";
import { closedRefusal } from "../standing";

const { agents, appGrants, externalAgents, mcpEventSubscriptions } = schema;

/**
 * External agents (ADR 0281): agents whose brain lives outside agentes.chat. A workspace member people mention, DM and
 * add to channels like any agent, but no model runs for it here: it is woken (its MCP event subscriptions, its
 * outgoing webhook) and reads and posts through `/mcp` as itself. A workspace's are made and managed by who may
 * `manage_agents`; a personal one (ADR 0283 §10) by its owner alone, any member, and nobody else.
 */
export const EXTERNAL_TOKEN_PREFIX = "agx_";

export const EXTERNAL_LIMITS = {
  /** External agents in one workspace. */
  perOrg: 25,
  webhookUrl: 2048,
  /** A pasted bearer key (a Grok Bot routine's key is far shorter). */
  webhookKey: 512,
} as const;

export interface ExternalDeps {
  db: Database;
  keyWrappers: KeyWrapper[];
  pubsub?: PubSub;
  /** Tests: DNS for the webhook address check. */
  resolveHost?: ResolveHost;
}

/** How the settings page shows one external agent: its connections and how it is reached. */
export interface ExternalAgentView {
  agent: ReturnType<typeof agentView>;
  /** Its own `/mcp` token's last four characters; null: none. */
  tokenHint: string | null;
  tokenCreatedAt: string | null;
  /** The live OAuth connections made as it (a ChatGPT dot, a client that signed in on the consent screen). */
  connections: { id: string; name: string; brand: string | null; connectedBy: string; lastUsedAt: string | null }[];
  /** Live MCP event subscriptions (SEP-3415) and how their deliveries go. */
  subscriptions: {
    id: string;
    name: string;
    host: string;
    expiresAt: string;
    active: boolean;
    verified: boolean;
    lastDeliveryAt: string | null;
    lastError: string | null;
  }[];
  webhook: { url: string; keyHint: string | null; lastAt: string | null; lastError: string | null } | null;
  lastSeenAt: string | null;
  lastWakeAt: string | null;
  createdAt: string;
}

type Row = typeof externalAgents.$inferSelect;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/**
 * The webhook key's associated data names the origin it was given for: a key opens only for the address it was pasted
 * with, so a new origin can never be sent the old key (`updateExternalWebhook` asks for a new one).
 */
const aadFor = (orgId: string, agentId: string, url: string) =>
  `external-agent-webhook|${orgId}|${agentId}|${originOf(url)}`;
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};
const newToken = () => `${EXTERNAL_TOKEN_PREFIX}${randomBase62(43)}`;
const HIDDEN = /[\p{Cc}\p{Cf}\s]/gu;

/** The outgoing webhook's bearer key, opened for its address's origin; null without one. */
export async function webhookKeyOf(keyWrappers: KeyWrapper[], row: Row): Promise<string | null> {
  if (!row.webhookUrl || !row.webhookKeyCiphertext || !row.webhookWrappedDataKey || !row.webhookKekId) return null;
  const s: SealedSecret = {
    ciphertext: row.webhookKeyCiphertext,
    wrappedDataKey: row.webhookWrappedDataKey,
    kekId: row.webhookKekId,
  };
  return openSecret(keyWrappers, s, aadFor(row.orgId, row.agentId, row.webhookUrl));
}

async function sealedKey(deps: ExternalDeps, orgId: string, agentId: string, url: string, key: string) {
  const wrapper = deps.keyWrappers[0];
  if (!wrapper) throw new Error("no key wrapper");
  const s = await sealSecret(wrapper, key, aadFor(orgId, agentId, url));
  return {
    webhookKeyCiphertext: s.ciphertext,
    webhookWrappedDataKey: s.wrappedDataKey,
    webhookKekId: s.kekId,
    webhookKeyHint: key.slice(-4),
  };
}

/**
 * Who manages an external agent's credentials (its token, its webhook, the apps connected as it): for a workspace one,
 * who may `manage_agents` where it reaches (`managesAgent`); for a personal one, its owner alone (ADR 0283 §2, §10),
 * never an admin, who only holds or deletes it.
 */
export const managesExternalAgent = (
  agent: Parameters<typeof managesAgent>[0],
  userId: string,
  membership: Pick<Membership, "permissions" | "roleIds"> | null | undefined,
) =>
  isPersonalAgent(agent)
    ? !!membership && ownsAgent(agent, userId, membership.roleIds)
    : managesAgent(agent, userId, membership);

/**
 * The gate of a change to an external agent's credentials: for a workspace one `manage_agents` in an open workspace
 * (`requireChangePermission`); for a personal one any member, its owner checked by `managed`, in an open workspace.
 */
async function requireChange(db: Database, actorId: string, orgId: string, agentId: string) {
  const [row] = await db
    .select({ scope: agents.scope })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
  if (row?.scope !== "personal") return requireChangePermission(db, actorId, orgId, "manage_agents");
  const membership = await requireActiveMembership(db, actorId, orgId);
  const closed = closedRefusal(membership.standing);
  if (closed) throw closed;
  return membership;
}

/** The agent and its external row, for one who manages it; 404 for an agent that isn't external or isn't here. */
async function managed(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [found] = await db
    .select({ agent: agents, row: externalAgents })
    .from(agents)
    .innerJoin(externalAgents, eq(externalAgents.agentId, agents.id))
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId), isNull(agents.deletedAt)));
  if (!found) throw new NotFoundError("External agent not found", "external_agent.not_found");
  if (!managesExternalAgent(found.agent, actorId, membership)) throw new ForbiddenError();
  return found;
}

async function viewOf(db: Database, agent: Agent, row: Row): Promise<ExternalAgentView> {
  const now = new Date();
  const [connections, subscriptions] = await Promise.all([
    db
      .select({
        id: appGrants.id,
        name: appGrants.displayName,
        brand: appGrants.brand,
        connectedBy: appGrants.userId,
        lastUsedAt: appGrants.lastUsedAt,
      })
      .from(appGrants)
      .where(and(eq(appGrants.agentId, agent.id), isNull(appGrants.revokedAt)))
      .orderBy(desc(appGrants.consentedAt)),
    db
      .select()
      .from(mcpEventSubscriptions)
      .where(and(eq(mcpEventSubscriptions.agentId, agent.id), gt(mcpEventSubscriptions.expiresAt, now)))
      .orderBy(desc(mcpEventSubscriptions.updatedAt)),
  ]);
  return {
    agent: agentView(agent),
    tokenHint: row.tokenHash ? row.tokenHint : null,
    tokenCreatedAt: row.tokenHash ? iso(row.tokenCreatedAt) : null,
    connections: connections.map((c) => ({ ...c, lastUsedAt: iso(c.lastUsedAt) })),
    subscriptions: subscriptions.map((s) => ({
      id: s.id,
      name: s.name,
      host: hostOf(s.url),
      expiresAt: s.expiresAt.toISOString(),
      active: s.active,
      verified: s.verifiedAt !== null,
      lastDeliveryAt: iso(s.lastDeliveryAt),
      lastError: s.lastError,
    })),
    webhook: row.webhookUrl
      ? {
          url: row.webhookUrl,
          keyHint: row.webhookKeyHint,
          lastAt: iso(row.webhookLastAt),
          lastError: row.webhookLastError,
        }
      : null,
    lastSeenAt: iso(row.lastSeenAt),
    lastWakeAt: iso(row.lastWakeAt),
    createdAt: row.createdAt.toISOString(),
  };
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** The workspace's external agents its reader manages (their own personal ones among them), newest first. */
export async function listExternalAgents(db: Database, actorId: string, orgId: string): Promise<ExternalAgentView[]> {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const rows = await db
    .select({ agent: agents, row: externalAgents })
    .from(agents)
    .innerJoin(externalAgents, eq(externalAgents.agentId, agents.id))
    .where(and(eq(agents.orgId, orgId), isNull(agents.deletedAt), isNull(agents.archivedAt)))
    .orderBy(desc(externalAgents.createdAt));
  const mine = rows.filter((r) => managesExternalAgent(r.agent, actorId, membership));
  return Promise.all(mine.map((r) => viewOf(db, r.agent, r.row)));
}

export async function getExternalAgent(db: Database, actorId: string, orgId: string, agentId: string) {
  const { agent, row } = await managed(db, actorId, orgId, agentId);
  return viewOf(db, agent, row);
}

async function checkWebhook(deps: ExternalDeps, input: { webhookUrl?: string | null; webhookKey?: string | null }) {
  let url: string | null | undefined = input.webhookUrl === undefined ? undefined : null;
  if (input.webhookUrl) {
    if (input.webhookUrl.length > EXTERNAL_LIMITS.webhookUrl)
      throw new ValidationError("Address too long", "url.invalid");
    // Public only: the operator's allow-lists are for what a workspace's people reach, never a wake's destination.
    url = (await assertPublicCallbackUrl(input.webhookUrl.trim(), deps.resolveHost)).toString();
  }
  let key: string | null | undefined = input.webhookKey === undefined ? undefined : null;
  if (input.webhookKey) {
    // Pasted as the routine shows it, maybe with "Bearer " before it: the key alone is kept.
    const cleaned = input.webhookKey.replace(/^\s*bearer\s+/i, "").replace(HIDDEN, "");
    if (!cleaned || cleaned.length > EXTERNAL_LIMITS.webhookKey)
      throw new ValidationError("That key can't be used", "external_agent.webhook_key");
    key = cleaned;
  }
  return { url, key };
}

const audit = (
  db: Parameters<typeof recordAudit>[0],
  orgId: string,
  actorId: string,
  action: string,
  agentId: string,
  details = {},
) =>
  recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action,
    target: { type: "agent", id: agentId },
    details,
  });

export interface ExternalAgentInput {
  name: string;
  handle: string;
  role?: string;
  webhookUrl?: string | null;
  webhookKey?: string | null;
  /**
   * `personal` (ADR 0283 §2, §10): the maker's own, any member, talking only to them, in their handle namespace; at most
   * `PERSONAL_LIMITS.external` of their live personal agents, apart from the workspace's `EXTERNAL_LIMITS.perOrg`.
   * Default `workspace`, for who may `manage_agents`.
   */
  scope?: "workspace" | "personal";
}

/**
 * A new external agent: an agent (`agents.external`) with its own `/mcp` token (`agx_…`, returned once, only its sha256
 * kept) and, optionally, an outgoing webhook and its bearer key (sealed). A workspace's (owned by its maker, answering
 * everyone as a team's agent does) is made by who may `manage_agents`, at most `EXTERNAL_LIMITS.perOrg`; a personal one
 * (ADR 0283 §2, §10) by any member for themselves, while the workspace allows personal agents, at most
 * `PERSONAL_LIMITS.external` live ones of theirs (within their `PERSONAL_LIMITS.perPerson`). `token: false`: none is
 * made (the consent page's "+ new personal agent" connects it by OAuth at once, and shows no token).
 */
export async function createExternalAgent(
  deps: ExternalDeps,
  actorId: string,
  orgId: string,
  input: ExternalAgentInput,
  options: { token?: boolean } = {},
) {
  const own = input.scope === "personal";
  // A personal one: any member, checked with the workspace's switch and their limits by `createAgent`.
  if (own) await requireActiveMembership(deps.db, actorId, orgId);
  else await requireChangePermission(deps.db, actorId, orgId, "manage_agents");
  const webhook = await checkWebhook(deps, input);
  if (webhook.url && !webhook.key)
    throw new ValidationError("A webhook needs its key", "external_agent.webhook_key_required");
  const token = options.token === false ? null : newToken();
  // The agent, its external row and its caps commit together, under the workspace's handle lock that `createAgent`
  // takes: two made at once are counted one after the other (a personal one's 10 by `createAgent` itself, ADR 0283).
  const agent = await createAgent(
    deps.db,
    actorId,
    orgId,
    own
      ? { name: input.name, handle: input.handle, role: input.role ?? "", scope: "personal" }
      : { name: input.name, handle: input.handle, role: input.role ?? "", audienceMode: "everyone" },
    NEW_AGENT_DEFAULTS,
    {
      pubsub: deps.pubsub,
      external: true,
      alongside: async (tx, made) => {
        if (!own) {
          // The workspace's 25, apart from members' personal ones (ADR 0283 §2).
          const [{ count } = { count: 0 }] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(externalAgents)
            .innerJoin(agents, eq(agents.id, externalAgents.agentId))
            .where(and(eq(externalAgents.orgId, orgId), isNull(agents.deletedAt), eq(agents.scope, "workspace")));
          if (count >= EXTERNAL_LIMITS.perOrg)
            throw new ConflictError(
              `At most ${EXTERNAL_LIMITS.perOrg} external agents in a workspace`,
              "external_agent.too_many",
            );
        }
        await tx.insert(externalAgents).values({
          agentId: made.id,
          orgId,
          ...(token ? { tokenHash: sha256(token), tokenHint: token.slice(-4), tokenCreatedAt: new Date() } : {}),
          webhookUrl: webhook.url ?? null,
          ...(webhook.url && webhook.key ? await sealedKey(deps, orgId, made.id, webhook.url, webhook.key) : {}),
          createdByUserId: actorId,
        });
        await audit(tx, orgId, actorId, "external_agent.created", made.id, {
          name: made.name,
          handle: made.handle,
          webhook: webhook.url != null,
          ...(own ? { scope: "personal" } : {}),
        });
      },
    },
  );
  return { externalAgent: await getExternalAgent(deps.db, actorId, orgId, agent.id), token };
}

/**
 * Sets or clears its outgoing webhook. A new address on the same origin keeps the key it has unless a new one comes; a
 * new origin needs a new key (the kept one is never sent anywhere else). Clearing the address drops the key. A key
 * alone replaces the one kept. Decided on the row as it is, locked: two edits at once go one after the other, so the
 * kept key is always sealed for the origin it is stored with.
 */
export async function updateExternalWebhook(
  deps: ExternalDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  input: { webhookUrl?: string | null; webhookKey?: string | null },
) {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managed(deps.db, actorId, orgId, agentId);
  const webhook = await checkWebhook(deps, input);
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(externalAgents)
      .where(and(eq(externalAgents.orgId, orgId), eq(externalAgents.agentId, agentId)))
      .for("update");
    if (!row) throw new NotFoundError("External agent not found", "external_agent.not_found");
    const url = webhook.url === undefined ? row.webhookUrl : webhook.url;
    if (url && !webhook.key && !row.webhookKeyCiphertext)
      throw new ValidationError("A webhook needs its key", "external_agent.webhook_key_required");
    if (url && !webhook.key && row.webhookUrl && originOf(url) !== originOf(row.webhookUrl))
      throw new ValidationError("A new address needs its key again", "external_agent.webhook_key_required");
    const clearing = url === null;
    await tx
      .update(externalAgents)
      .set({
        webhookUrl: url,
        ...(clearing
          ? {
              webhookKeyCiphertext: null,
              webhookWrappedDataKey: null,
              webhookKekId: null,
              webhookKeyHint: null,
              webhookLastAt: null,
              webhookLastError: null,
            }
          : webhook.key && url
            ? await sealedKey(deps, orgId, agentId, url, webhook.key)
            : {}),
        ...(url !== row.webhookUrl ? { webhookLastAt: null, webhookLastError: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(externalAgents.agentId, agentId));
    await audit(
      tx,
      orgId,
      actorId,
      clearing ? "external_agent.webhook_removed" : "external_agent.webhook_set",
      agentId,
      {
        ...(clearing ? {} : { host: hostOf(url ?? ""), keyChanged: webhook.key != null }),
      },
    );
  });
  return getExternalAgent(deps.db, actorId, orgId, agentId);
}

/** A new `/mcp` token for it: the old one stops at once. Shown once. */
export async function rotateExternalToken(deps: ExternalDeps, actorId: string, orgId: string, agentId: string) {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managed(deps.db, actorId, orgId, agentId);
  const token = newToken();
  await deps.db.transaction(async (tx) => {
    await tx
      .update(externalAgents)
      .set({ tokenHash: sha256(token), tokenHint: token.slice(-4), tokenCreatedAt: new Date(), updatedAt: new Date() })
      .where(eq(externalAgents.agentId, agentId));
    // What the old token subscribed goes with it. The row update above holds the agent's row until this commits, so a
    // subscription written by the old token waits for it and then finds the token gone (`subscribeEvent`); and a
    // token's subscriptions carry its id (`tokenPrincipal`), so any left behind are refused at dispatch.
    await tx
      .delete(mcpEventSubscriptions)
      .where(and(eq(mcpEventSubscriptions.agentId, agentId), isNull(mcpEventSubscriptions.grantId)));
    await audit(tx, orgId, actorId, "external_agent.token_created", agentId, { hint: token.slice(-4) });
  });
  return { externalAgent: await getExternalAgent(deps.db, actorId, orgId, agentId), token };
}

/** Revokes its `/mcp` token (its OAuth connections stay): it can't call with it, and its subscriptions end. */
export async function revokeExternalToken(deps: ExternalDeps, actorId: string, orgId: string, agentId: string) {
  await requireChange(deps.db, actorId, orgId, agentId);
  const { row } = await managed(deps.db, actorId, orgId, agentId);
  await deps.db.transaction(async (tx) => {
    await tx
      .update(externalAgents)
      .set({ tokenHash: null, tokenHint: null, tokenCreatedAt: null, updatedAt: new Date() })
      .where(eq(externalAgents.agentId, agentId));
    await tx
      .delete(mcpEventSubscriptions)
      .where(and(eq(mcpEventSubscriptions.agentId, agentId), isNull(mcpEventSubscriptions.grantId)));
    await audit(tx, orgId, actorId, "external_agent.token_revoked", agentId, { hint: row.tokenHint });
  });
  return getExternalAgent(deps.db, actorId, orgId, agentId);
}

/** Disconnects one OAuth connection made as it; its subscriptions end with it. */
export async function disconnectExternalConnection(
  deps: ExternalDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  grantId: string,
) {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managed(deps.db, actorId, orgId, agentId);
  const [grant] = await deps.db
    .select({ name: appGrants.displayName })
    .from(appGrants)
    .where(
      and(
        eq(appGrants.orgId, orgId),
        eq(appGrants.id, grantId),
        eq(appGrants.agentId, agentId),
        isNull(appGrants.revokedAt),
      ),
    );
  if (!grant) throw new NotFoundError("Connection not found", "external_agent.connection_not_found");
  await deps.db.transaction(async (tx) => {
    // The one way a grant ends: its tokens and its event subscriptions go with it.
    const gone = await revokeAppGrants(
      tx,
      and(eq(appGrants.orgId, orgId), eq(appGrants.id, grantId), eq(appGrants.agentId, agentId)),
      { type: "person", id: actorId },
    );
    if (gone === 0) throw new NotFoundError("Connection not found", "external_agent.connection_not_found");
    await audit(tx, orgId, actorId, "external_agent.disconnected", agentId, { app: grant.name });
  });
  return getExternalAgent(deps.db, actorId, orgId, agentId);
}

/** The external agents among these ids (the run hand-off and the router read it). */
export async function externalAgentIds(db: Database, orgId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, ids), eq(agents.external, true)));
  return new Set(rows.map((r) => r.id));
}
