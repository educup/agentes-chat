import { and, type Database, eq, isNull, lt, or, schema } from "@agenteschat/db";
import type { AppScope } from "../apps/urls";
import { sha256 } from "../crypto";
import { getMembership } from "../organizations";
import { EXTERNAL_TOKEN_PREFIX, managesExternalAgent } from "./manage";

const { agents, externalAgents, organizations } = schema;

/**
 * Who an MCP request acts as when it is an external agent (ADR 0281): through its own token (`agx_`), or through an
 * OAuth connection a person who manages it (for a personal one, its owner) made "as this agent" on the consent screen.
 * Never a person.
 */
export interface ExternalAgentPrincipal {
  kind: "external_agent";
  /** Discovery hint only. Every call checks enrollment again. */
  hubEnabled?: boolean;
  orgId: string;
  orgName: string;
  agentId: string;
  name: string;
  handle: string;
  /**
   * The subscription key's principal: `grant:<id>`, or `token:<agentId>:<token id>` (`tokenPrincipal`), so what one
   * token subscribed is never another's: a rotated or revoked token's subscriptions stop at dispatch even if one was
   * written as the token changed.
   */
  principal: string;
  /** The OAuth connection behind it; null with its own token. */
  grantId: string | null;
  /**
   * The connection's generation when this request was authenticated (`app_grants.generation`) and the access token it
   * came with; null with its own token. What it writes is checked against both, under the grant's row lock.
   */
  grantGeneration: number | null;
  tokenId: string | null;
  /** `read` and `write` (its own token has both). */
  scopes: AppScope[];
}

export const isExternalAgentPrincipal = (p: object): p is ExternalAgentPrincipal =>
  (p as { kind?: unknown }).kind === "external_agent";

/** A token's subscription principal: the agent and an id derived from the token's stored hash. */
export const tokenPrincipal = (agentId: string, tokenHash: string) =>
  `token:${agentId}:${sha256(`mcp-event-principal\0${tokenHash}`).slice(0, 16)}`;

/** The bearer is an external agent's own token (`agx_`). */
export const isExternalAgentBearer = (header: string | undefined | null) =>
  /^Bearer\s+agx_\S+$/i.test(header?.trim() ?? "");

async function principalOf(
  db: Database,
  agent: typeof agents.$inferSelect,
  via: {
    principal: string;
    grantId: string | null;
    grantGeneration: number | null;
    tokenId: string | null;
    scopes: AppScope[];
  },
): Promise<ExternalAgentPrincipal> {
  const [org] = await db
    .select({ name: organizations.name, hubEnabled: schema.agentHubInstallations.enabled })
    .from(organizations)
    .leftJoin(
      schema.agentHubInstallations,
      and(eq(schema.agentHubInstallations.orgId, organizations.id), eq(schema.agentHubInstallations.agentId, agent.id)),
    )
    .where(eq(organizations.id, agent.orgId));
  // Seen: the settings page says when it last called (at most one write a minute).
  await db
    .update(externalAgents)
    .set({ lastSeenAt: new Date() })
    .where(
      and(
        eq(externalAgents.agentId, agent.id),
        or(isNull(externalAgents.lastSeenAt), lt(externalAgents.lastSeenAt, new Date(Date.now() - 60_000))),
      ),
    );
  return {
    kind: "external_agent",
    orgId: agent.orgId,
    orgName: org?.name ?? "",
    ...(org?.hubEnabled ? { hubEnabled: true } : {}),
    agentId: agent.id,
    name: agent.name,
    handle: agent.handle,
    ...via,
  };
}

const usable = (agent: typeof agents.$inferSelect | undefined): agent is typeof agents.$inferSelect =>
  !!agent && agent.external && !agent.archivedAt && !agent.deletedAt;

/**
 * A personal external agent acts only while its owner is still a member, not blocked, and no admin holds it (ADR 0283
 * §6, §10): read fresh, never from the membership cache, by its token, every connection's call and every delivery. True
 * for a workspace agent (its own rules apply).
 */
export async function personalOwnerActive(
  db: Database,
  agent: Pick<typeof agents.$inferSelect, "scope" | "ownerUserId" | "orgId" | "adminHoldAt">,
): Promise<boolean> {
  if (agent.scope !== "personal") return true;
  if (!agent.ownerUserId || agent.adminHoldAt) return false;
  return (await getMembership(db, agent.ownerUserId, agent.orgId, { fresh: true })) !== null;
}

/** The external agent an `agx_` bearer names, still an external agent here; null: a 401. Never reads cookies. */
export async function authenticateExternalAgent(
  db: Database,
  header: string | undefined | null,
): Promise<ExternalAgentPrincipal | null> {
  const raw = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "")?.[1] ?? "";
  if (!raw.startsWith(EXTERNAL_TOKEN_PREFIX) || raw.length > 128) return null;
  const [found] = await db
    .select({ agent: agents, tokenHash: externalAgents.tokenHash })
    .from(externalAgents)
    .innerJoin(agents, eq(agents.id, externalAgents.agentId))
    .where(eq(externalAgents.tokenHash, sha256(raw)));
  if (!found?.tokenHash || !usable(found.agent)) return null;
  if (!(await personalOwnerActive(db, found.agent))) return null;
  return principalOf(db, found.agent, {
    principal: tokenPrincipal(found.agent.id, found.tokenHash),
    grantId: null,
    grantGeneration: null,
    tokenId: null,
    scopes: ["read", "write"],
  });
}

/**
 * An OAuth connection made as an external agent (`app_grants.agent_id`): the agent, while it is still an external agent
 * here and the person who connected it still manages it. Null: a 401 (the app signs in again).
 */
export async function grantAgentPrincipal(
  db: Database,
  grant: { id: string; orgId: string; userId: string; agentId: string | null; generation: number },
  scopes: readonly string[],
  /** The access token the request came with. */
  tokenId: string,
): Promise<ExternalAgentPrincipal | null> {
  const agent = await grantAgent(db, grant);
  if (!agent) return null;
  return principalOf(db, agent, {
    principal: `grant:${grant.id}`,
    grantId: grant.id,
    grantGeneration: grant.generation,
    tokenId,
    scopes: (["read", "write"] as const).filter((s) => scopes.includes(s)),
  });
}

/**
 * The external agent a connection made as it still acts as: the agent is still an external agent here, and the person
 * who connected it is still a member who manages it (`managesExternalAgent`: for a personal one, its owner, and the
 * agent not held by an admin, ADR 0283 §10). Null otherwise: `/mcp` answers 401, and its event deliveries stop
 * (`deliverWakeEvent` checks this before every one).
 */
export async function grantAgent(
  db: Database,
  grant: { orgId: string; userId: string; agentId: string | null },
  options: { fresh?: boolean } = {},
): Promise<typeof agents.$inferSelect | null> {
  if (!grant.agentId) return null;
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.orgId, grant.orgId), eq(agents.id, grant.agentId)));
  if (!usable(agent)) return null;
  // `fresh` (a delivery): their rights as they are now, never a cached membership another process already changed.
  const membership = await getMembership(db, grant.userId, grant.orgId, { fresh: options.fresh === true });
  if (!membership || !managesExternalAgent(agent, grant.userId, membership)) return null;
  if (!(await personalOwnerActive(db, agent))) return null;
  return agent;
}
