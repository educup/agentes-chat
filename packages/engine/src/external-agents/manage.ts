import { randomBytes } from "node:crypto";
import type { KeyWrapper, PubSub } from "@agenteschat/adapters";
import { and, type Database, desc, eq, gt, inArray, isNull, schema, sql } from "@agenteschat/db";
import { type Agent, agentView, createAgent, NEW_AGENT_DEFAULTS } from "../agents";
import { revokeAppGrants } from "../apps/revoke";
import { appsUrls, randomBase62 } from "../apps/urls";
import { isPersonalAgent, managesAgent, ownsAgent } from "../audience";
import { recordAudit } from "../audit";
import { openSecret, type SealedSecret, sealSecret, sha256 } from "../crypto";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { assertPublicCallbackUrl, type ResolveHost } from "../net-guard";
import { type Membership, requireActiveMembership, requireChangePermission } from "../organizations";
import { closedRefusal } from "../standing";
import { checkWakeBody, templateById, WEBHOOK_AUTH_MODES, type WebhookAuth } from "./templates";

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
  /** A pasted bearer key or header value (a Grok Bot routine's key is far shorter). */
  webhookKey: 512,
  /** A custom header's name (`header` mode). */
  webhookHeaderName: 64,
  /** How long a rotated `whsec_` secret keeps signing beside the new one (ADR 0281 §5). */
  hmacOverlapMs: 86_400_000,
} as const;

/**
 * Header names `header` mode never sets (ADR 0281 §5): those the request itself is framed by, a cookie, and every name
 * of the two prefixes the server sets itself: `hmac` mode's signature headers (`webhook-*`) and its own (`x-agentes-*`).
 */
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "cookie",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
  "expect",
]);
const RESERVED_PREFIXES = ["webhook-", "x-agentes-"];
/** An HTTP header name: a token (RFC 9110 §5.6.2). */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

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
  webhook: {
    url: string;
    /** `bearer`, `hmac` or `header` (ADR 0281 §5). */
    auth: WebhookAuth;
    /** `header` mode's header name. */
    headerName: string | null;
    /** The key's (or header value's, or secret's) last four characters; null for a value under 12 characters. */
    keyHint: string | null;
    /** `hmac`: until when the previous secret still signs beside the new one; null: no rotation under way. */
    previousUntil: string | null;
    /** Its own body template; null: the default body. */
    body: string | null;
    lastAt: string | null;
    lastError: string | null;
  } | null;
  /** The template it was set up from; null: by hand. */
  template: string | null;
  lastSeenAt: string | null;
  lastWakeAt: string | null;
  createdAt: string;
}

type Row = typeof externalAgents.$inferSelect;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/**
 * The webhook secret's associated data names the origin it was given for, and how it is used: a key opens only for the
 * address it was pasted with, in the mode (and under the header's name) it was given for, so a new origin, mode or
 * header can never be sent the old secret (`updateExternalWebhook` asks for a new one). A bearer key's data is ADR
 * 0281's unchanged, so keys saved before the other modes still open.
 */
const aadFor = (orgId: string, agentId: string, url: string, auth: WebhookAuth = "bearer", header?: string | null) => {
  const base = `external-agent-webhook|${orgId}|${agentId}|${originOf(url)}`;
  if (auth === "bearer") return base;
  return auth === "header" ? `${base}|header|${(header ?? "").toLowerCase()}` : `${base}|hmac`;
};
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};
/** A secret's last four characters, only when they are at most a third of it (as the vault's `keyHintOf`). */
const keyHintOf = (value: string) => (value.length >= 12 ? value.slice(-4) : null);
const newToken = () => `${EXTERNAL_TOKEN_PREFIX}${randomBase62(43)}`;
const HIDDEN = /[\p{Cc}\p{Cf}\s]/gu;

const aadOfRow = (row: Row) =>
  aadFor(row.orgId, row.agentId, row.webhookUrl ?? "", row.webhookAuth, row.webhookHeaderName);

/**
 * The outgoing webhook's secret (a bearer key, a `whsec_` secret or a header's value), opened for its address's
 * origin, its mode and its header's name; null without one.
 */
export async function webhookKeyOf(keyWrappers: KeyWrapper[], row: Row): Promise<string | null> {
  if (!row.webhookUrl || !row.webhookKeyCiphertext || !row.webhookWrappedDataKey || !row.webhookKekId) return null;
  const s: SealedSecret = {
    ciphertext: row.webhookKeyCiphertext,
    wrappedDataKey: row.webhookWrappedDataKey,
    kekId: row.webhookKekId,
  };
  return openSecret(keyWrappers, s, aadOfRow(row));
}

/** `hmac`: the secrets that sign now, the current one and, during a rotation's overlap, the one before. */
export async function webhookSecretsOf(keyWrappers: KeyWrapper[], row: Row, now = Date.now()): Promise<string[]> {
  const current = await webhookKeyOf(keyWrappers, row);
  if (!current) return [];
  const out = [current];
  if (
    row.webhookPreviousCiphertext &&
    row.webhookPreviousWrappedDataKey &&
    row.webhookPreviousKekId &&
    row.webhookPreviousUntil &&
    row.webhookPreviousUntil.getTime() > now
  ) {
    out.push(
      await openSecret(
        keyWrappers,
        {
          ciphertext: row.webhookPreviousCiphertext,
          wrappedDataKey: row.webhookPreviousWrappedDataKey,
          kekId: row.webhookPreviousKekId,
        },
        aadOfRow(row),
      ),
    );
  }
  return out;
}

export async function sealedKey(
  deps: ExternalDeps,
  orgId: string,
  agentId: string,
  url: string,
  key: string,
  auth: WebhookAuth = "bearer",
  header: string | null = null,
) {
  const wrapper = deps.keyWrappers[0];
  if (!wrapper) throw new Error("no key wrapper");
  const s = await sealSecret(wrapper, key, aadFor(orgId, agentId, url, auth, header));
  return {
    webhookKeyCiphertext: s.ciphertext,
    webhookWrappedDataKey: s.wrappedDataKey,
    webhookKekId: s.kekId,
    // Its last four only when that is a small part of it: a short value keeps them to itself.
    webhookKeyHint: keyHintOf(key),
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
 * (`requireChangePermission`); for a personal one any member, its owner checked by `managedExternalAgent`, in an open
 * workspace.
 */
export async function requireChange(db: Database, actorId: string, orgId: string, agentId: string) {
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

/** A Standard Webhooks signing secret: `whsec_` and the base64 of 32 random bytes. */
const newHmacSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

const NO_PREVIOUS = {
  webhookPreviousCiphertext: null,
  webhookPreviousWrappedDataKey: null,
  webhookPreviousKekId: null,
  webhookPreviousUntil: null,
} as const;

/** The agent and its external row, for one who manages it; 404 for an agent that isn't external or isn't here. */
export async function managedExternalAgent(db: Database, actorId: string, orgId: string, agentId: string) {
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
          auth: row.webhookAuth,
          headerName: row.webhookAuth === "header" ? row.webhookHeaderName : null,
          keyHint: row.webhookKeyHint,
          previousUntil:
            row.webhookAuth === "hmac" && row.webhookPreviousUntil && row.webhookPreviousUntil > now
              ? row.webhookPreviousUntil.toISOString()
              : null,
          body: row.webhookBody,
          lastAt: iso(row.webhookLastAt),
          lastError: row.webhookLastError,
        }
      : null,
    template: row.template,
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
  const { agent, row } = await managedExternalAgent(db, actorId, orgId, agentId);
  return viewOf(db, agent, row);
}

/** What a webhook's settings may change; each field absent keeps what is stored. */
export interface ExternalWebhookInput {
  webhookUrl?: string | null;
  /** `bearer`: the key; `header`: the header's value. Pasted, sealed, never shown again. Ignored for `hmac`. */
  webhookKey?: string | null;
  webhookAuth?: WebhookAuth;
  webhookHeaderName?: string | null;
  /** A body template (`checkWakeBody`); null or empty: the default body. */
  webhookBody?: string | null;
}

/**
 * A pasted key as it is kept for its mode: a bearer key pasted as the routine shows it, maybe with "Bearer " before
 * it, is the key alone; a header's value keeps its inner spaces ("Token abc") and must be visible ASCII, which every
 * HTTP stack sends as is.
 */
function keyFor(auth: WebhookAuth, raw: string | null | undefined): string | null | undefined {
  if (!raw) return raw;
  const cleaned = auth === "header" ? raw.trim() : raw.replace(/^\s*bearer\s+/i, "").replace(HIDDEN, "");
  if (!cleaned || cleaned.length > EXTERNAL_LIMITS.webhookKey || (auth === "header" && !/^[\x20-\x7e]+$/.test(cleaned)))
    throw new ValidationError("That key can't be used", "external_agent.webhook_key");
  return cleaned;
}

/** A custom header's name: a token of at most 64 characters, never one that frames the request or signs it. */
function checkHeaderName(name: string): string {
  const clean = name.trim();
  const lower = clean.toLowerCase();
  if (
    !clean ||
    clean.length > EXTERNAL_LIMITS.webhookHeaderName ||
    !HEADER_TOKEN.test(clean) ||
    RESERVED_HEADERS.has(lower) ||
    RESERVED_PREFIXES.some((prefix) => lower.startsWith(prefix))
  )
    throw new ValidationError("That header can't be used", "external_agent.webhook_header");
  return clean;
}

type WebhookSettingsDeps = ExternalDeps & { publicUrl: string };

async function checkWebhook(deps: WebhookSettingsDeps, input: ExternalWebhookInput) {
  let url: string | null | undefined = input.webhookUrl === undefined ? undefined : null;
  if (input.webhookUrl) {
    if (input.webhookUrl.length > EXTERNAL_LIMITS.webhookUrl)
      throw new ValidationError("Address too long", "url.invalid");
    // Public only: the operator's allow-lists are for what a workspace's people reach, never a wake's destination.
    url = (await assertPublicCallbackUrl(input.webhookUrl.trim(), deps.resolveHost)).toString();
  }
  if (input.webhookAuth !== undefined && !WEBHOOK_AUTH_MODES.includes(input.webhookAuth))
    throw new ValidationError("Unknown authentication", "external_agent.webhook_auth");
  // Cleaned once the mode it is for is known (`keyFor`).
  const key: string | null | undefined = input.webhookKey === undefined ? undefined : input.webhookKey || null;
  const header =
    input.webhookHeaderName === undefined
      ? undefined
      : input.webhookHeaderName
        ? checkHeaderName(input.webhookHeaderName)
        : null;
  const body =
    input.webhookBody === undefined ? undefined : checkWakeBody(input.webhookBody, appsUrls(deps.publicUrl).resource);
  return { url, key, auth: input.webhookAuth, header, body };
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

export interface ExternalAgentInput extends ExternalWebhookInput {
  name: string;
  handle: string;
  role?: string;
  /** A listed template (`EXTERNAL_TEMPLATES`) it is set up from: its webhook's mode and body are the defaults. */
  template?: string | null;
  /**
   * `personal` (ADR 0283 §2, §10): the maker's own, any member, talking only to them, in their handle namespace; at most
   * `PERSONAL_LIMITS.external` of their live personal agents, apart from the workspace's `EXTERNAL_LIMITS.perOrg`.
   * Default `workspace`, for who may `manage_agents`.
   */
  scope?: "workspace" | "personal";
}

/**
 * The sealed columns for a webhook's secret in its mode: `hmac` makes a new `whsec_` secret (returned once), the
 * others seal the key given, which they need.
 */
async function secretColumns(
  deps: ExternalDeps,
  orgId: string,
  agentId: string,
  url: string,
  auth: WebhookAuth,
  header: string | null,
  key: string | null | undefined,
) {
  if (auth === "hmac") {
    const secret = newHmacSecret();
    return { columns: await sealedKey(deps, orgId, agentId, url, secret, auth, null), secret };
  }
  if (!key) throw new ValidationError("A webhook needs its key", "external_agent.webhook_key_required");
  if (auth === "header" && !header)
    throw new ValidationError("A header needs its name", "external_agent.webhook_header");
  return { columns: await sealedKey(deps, orgId, agentId, url, key, auth, header), secret: undefined };
}

/**
 * A new external agent: an agent (`agents.external`) with its own `/mcp` token (`agx_…`, returned once, only its sha256
 * kept) and, optionally, an outgoing webhook and its secret (sealed; for `hmac`, made here and returned once). A
 * workspace's (owned by its maker, answering everyone as a team's agent does) is made by who may `manage_agents`, at
 * most `EXTERNAL_LIMITS.perOrg`; a personal one (ADR 0283 §2, §10) by any member for themselves, while the workspace
 * allows personal agents, at most `PERSONAL_LIMITS.external` live ones of theirs (within their
 * `PERSONAL_LIMITS.perPerson`). `token: false`: none is made (the consent page's "+ new personal agent" connects it by
 * OAuth at once, and shows no token).
 */
export async function createExternalAgent(
  deps: WebhookSettingsDeps,
  actorId: string,
  orgId: string,
  input: ExternalAgentInput,
  options: { token?: boolean } = {},
) {
  const own = input.scope === "personal";
  // A personal one: any member, checked with the workspace's switch and their limits by `createAgent`.
  if (own) await requireActiveMembership(deps.db, actorId, orgId);
  else await requireChangePermission(deps.db, actorId, orgId, "manage_agents");
  const template = templateById(input.template);
  const webhook = await checkWebhook(deps, {
    ...input,
    webhookAuth: input.webhookAuth ?? template?.webhookAuth ?? undefined,
  });
  const auth: WebhookAuth = webhook.auth ?? "bearer";
  const header =
    auth === "header"
      ? (webhook.header ?? (template?.webhookHeader ? checkHeaderName(template.webhookHeader) : null))
      : null;
  // A catalog's own body is checked as one typed is.
  const body =
    webhook.body === undefined ? checkWakeBody(template?.body, appsUrls(deps.publicUrl).resource) : webhook.body;
  webhook.key = keyFor(auth, webhook.key);
  if (webhook.url && auth !== "hmac" && !webhook.key)
    throw new ValidationError("A webhook needs its key", "external_agent.webhook_key_required");
  if (webhook.url && auth === "header" && !header)
    throw new ValidationError("A header needs its name", "external_agent.webhook_header");
  const token = options.token === false ? null : newToken();
  let secret: string | undefined;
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
        const sealed = webhook.url
          ? await secretColumns(deps, orgId, made.id, webhook.url, auth, header, webhook.key)
          : null;
        secret = sealed?.secret;
        await tx.insert(externalAgents).values({
          agentId: made.id,
          orgId,
          ...(token ? { tokenHash: sha256(token), tokenHint: token.slice(-4), tokenCreatedAt: new Date() } : {}),
          webhookUrl: webhook.url ?? null,
          ...(webhook.url ? { webhookAuth: auth, webhookHeaderName: header, webhookBody: body } : {}),
          ...(sealed?.columns ?? {}),
          template: template?.id ?? null,
          createdByUserId: actorId,
        });
        await audit(tx, orgId, actorId, "external_agent.created", made.id, {
          name: made.name,
          handle: made.handle,
          webhook: webhook.url != null,
          ...(webhook.url ? { auth } : {}),
          ...(template ? { template: template.id } : {}),
          ...(own ? { scope: "personal" } : {}),
        });
      },
    },
  );
  return {
    externalAgent: await getExternalAgent(deps.db, actorId, orgId, agent.id),
    token,
    ...(secret ? { webhookSecret: secret } : {}),
  };
}

/**
 * Sets or clears its outgoing webhook. Its secret is bound to the address's origin, the mode and the header's name
 * (ADR 0281 §5): a new path on the same origin, or a new body, keeps it; a new origin, mode or header name needs a
 * new key (`bearer`, `header`), or makes a new secret, returned once (`hmac`), so a kept secret is never sent anywhere
 * else nor used another way. Clearing the address drops everything. Decided on the row as it is, locked: two edits at
 * once go one after the other, so the kept secret is always sealed for what is stored with it.
 */
export async function updateExternalWebhook(
  deps: WebhookSettingsDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  input: ExternalWebhookInput,
): Promise<ExternalAgentView & { webhookSecret?: string }> {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managedExternalAgent(deps.db, actorId, orgId, agentId);
  const webhook = await checkWebhook(deps, input);
  let made: string | undefined;
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(externalAgents)
      .where(and(eq(externalAgents.orgId, orgId), eq(externalAgents.agentId, agentId)))
      .for("update");
    if (!row) throw new NotFoundError("External agent not found", "external_agent.not_found");
    const url = webhook.url === undefined ? row.webhookUrl : webhook.url;
    if (url === null) {
      await tx
        .update(externalAgents)
        .set({
          webhookUrl: null,
          webhookAuth: "bearer",
          webhookHeaderName: null,
          webhookBody: null,
          webhookKeyCiphertext: null,
          webhookWrappedDataKey: null,
          webhookKekId: null,
          webhookKeyHint: null,
          webhookLastAt: null,
          webhookLastError: null,
          ...NO_PREVIOUS,
          updatedAt: new Date(),
        })
        .where(eq(externalAgents.agentId, agentId));
      await audit(tx, orgId, actorId, "external_agent.webhook_removed", agentId);
      return;
    }
    const auth = webhook.auth ?? row.webhookAuth;
    const header = auth === "header" ? (webhook.header === undefined ? row.webhookHeaderName : webhook.header) : null;
    if (auth === "header" && !header)
      throw new ValidationError("A header needs its name", "external_agent.webhook_header");
    const key = keyFor(auth, webhook.key);
    const rebound =
      !row.webhookUrl ||
      !row.webhookKeyCiphertext ||
      originOf(url) !== originOf(row.webhookUrl) ||
      auth !== row.webhookAuth ||
      (header ?? "").toLowerCase() !== (auth === "header" ? (row.webhookHeaderName ?? "").toLowerCase() : "");
    let secretColumnsNow = {};
    if (auth === "hmac") {
      // The server's own secret: made anew when the binding moves, kept otherwise (rotated on its own route).
      if (rebound) {
        const out = await secretColumns(deps, orgId, agentId, url, auth, null, null);
        secretColumnsNow = { ...out.columns, ...NO_PREVIOUS };
        made = out.secret;
      }
    } else if (key) {
      secretColumnsNow = { ...(await sealedKey(deps, orgId, agentId, url, key, auth, header)), ...NO_PREVIOUS };
    } else if (rebound) {
      throw new ValidationError(
        row.webhookUrl ? "A new address needs its key again" : "A webhook needs its key",
        "external_agent.webhook_key_required",
      );
    }
    await tx
      .update(externalAgents)
      .set({
        webhookUrl: url,
        webhookAuth: auth,
        webhookHeaderName: header,
        ...(webhook.body !== undefined ? { webhookBody: webhook.body } : {}),
        ...secretColumnsNow,
        ...(url !== row.webhookUrl || rebound ? { webhookLastAt: null, webhookLastError: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(externalAgents.agentId, agentId));
    await audit(tx, orgId, actorId, "external_agent.webhook_set", agentId, {
      host: hostOf(url),
      auth,
      ...(header ? { header } : {}),
      keyChanged: Object.keys(secretColumnsNow).length > 0,
      ...(webhook.body !== undefined ? { body: webhook.body !== null } : {}),
    });
  });
  const view = await getExternalAgent(deps.db, actorId, orgId, agentId);
  return made ? { ...view, webhookSecret: made } : view;
}

/**
 * `hmac`: a new `whsec_` secret, returned once. The one it replaces keeps signing beside it for 24 hours (Standard
 * Webhooks' several signatures), so the receiver can move to the new one without missing a wake; a rotation under way
 * drops the oldest.
 */
export async function rotateExternalWebhookSecret(deps: ExternalDeps, actorId: string, orgId: string, agentId: string) {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managedExternalAgent(deps.db, actorId, orgId, agentId);
  const secret = newHmacSecret();
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(externalAgents)
      .where(and(eq(externalAgents.orgId, orgId), eq(externalAgents.agentId, agentId)))
      .for("update");
    if (!row) throw new NotFoundError("External agent not found", "external_agent.not_found");
    if (!row.webhookUrl || row.webhookAuth !== "hmac" || !row.webhookKeyCiphertext)
      throw new ConflictError("Only a signed webhook has a secret to rotate", "external_agent.webhook_not_hmac");
    await tx
      .update(externalAgents)
      .set({
        ...(await sealedKey(deps, orgId, agentId, row.webhookUrl, secret, "hmac", null)),
        webhookPreviousCiphertext: row.webhookKeyCiphertext,
        webhookPreviousWrappedDataKey: row.webhookWrappedDataKey,
        webhookPreviousKekId: row.webhookKekId,
        webhookPreviousUntil: new Date(Date.now() + EXTERNAL_LIMITS.hmacOverlapMs),
        updatedAt: new Date(),
      })
      .where(eq(externalAgents.agentId, agentId));
    await audit(tx, orgId, actorId, "external_agent.webhook_set", agentId, {
      host: hostOf(row.webhookUrl),
      auth: "hmac",
      rotated: true,
    });
  });
  return { externalAgent: await getExternalAgent(deps.db, actorId, orgId, agentId), webhookSecret: secret };
}

/** A new `/mcp` token for it: the old one stops at once. Shown once. */
export async function rotateExternalToken(deps: ExternalDeps, actorId: string, orgId: string, agentId: string) {
  await requireChange(deps.db, actorId, orgId, agentId);
  await managedExternalAgent(deps.db, actorId, orgId, agentId);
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
  const { row } = await managedExternalAgent(deps.db, actorId, orgId, agentId);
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
  await managedExternalAgent(deps.db, actorId, orgId, agentId);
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
