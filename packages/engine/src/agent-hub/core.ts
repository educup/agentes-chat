import { and, type Database, eq, isNull, schema, sql } from "@agenteschat/db";
import { canTalkTo, speakerOf } from "../audience";
import { isChannelMember, requireChannelAccess } from "../channels";
import { ForbiddenError, NotFoundError } from "../errors";
import { getRequestAccess } from "../external-agents/approvals";
import type { ExternalAgentPrincipal } from "../external-agents/principal";
import { externalReadable, externalReadsSql } from "../external-agents/reach";
import { wakeById } from "../external-agents/wakes";
import { can } from "../organizations";
import { standingRefusal } from "../standing";

export { deliverDecision } from "./delivery";
export { validArguments } from "./manifest";

export const {
  agentHubInstallations: installs,
  agentHubBindings: bindings,
  agentHubRules: rules,
  agentHubActivity: activity,
} = schema;
const { agents, messages } = schema;
export type Scope = { orgId: string; agentId: string };
export type Binding = typeof bindings.$inferSelect;
type Rule = typeof rules.$inferSelect;
type Request = { userId: string; channelId: string; messageId?: string };
export const scopeOf = ({ orgId, agentId }: Scope) => ({ orgId, agentId });
export const within = (
  t: typeof installs | typeof bindings | typeof rules | typeof activity | typeof schema.externalAgents,
  p: Scope,
) => and(eq(t.orgId, p.orgId), eq(t.agentId, p.agentId));
export const asTool = ({ orgId: _, agentId: __, config: ___, id, syncedAt, ...rest }: Binding) => ({
  ...rest,
  bindingId: id,
  syncedAt: syncedAt.toISOString(),
});
export type AuthorizedBinding = ReturnType<typeof asTool> & {
  decision: "allow" | "approve";
  policyVersion: number;
  roleIds: string[];
  config: Binding["config"];
};
const denied = (reason: string) => ({ decision: "deny" as const, reason, roleIds: [] as string[] });
export function evaluateRules(
  rows: Pick<Rule, "roleId" | "decision" | "context" | "channelId">[],
  roles: string[],
  context: { dm: boolean; channelId: string; isCase: boolean },
) {
  const matching = rows.filter(
    (r) =>
      roles.includes(r.roleId) &&
      (!r.channelId || r.channelId === context.channelId) &&
      (r.context === "any" ||
        (r.context === "dm" && context.dm) ||
        (r.context === "channel" && !context.dm) ||
        (r.context === "case" && context.isCase)),
  );
  for (const decision of ["deny", "approve", "allow"] as const) {
    const roleIds = matching
      .filter((r) => r.decision === decision)
      .map((r) => r.roleId)
      .sort();
    if (roleIds.length) return { decision, roleIds, reason: `role_${decision}` };
  }
  return denied("no_grant");
}

async function contextFor(db: Database, p: Scope, q: Request) {
  const { orgId, agentId } = p;
  const { userId, channelId, messageId } = q;
  const { channel, membership } = await requireChannelAccess(db, userId, orgId, channelId);
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.orgId, orgId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        isNull(agents.adminHoldAt),
      ),
    );
  if (
    !agent ||
    channel.archivedAt ||
    !can(membership, "post") ||
    !can(membership, "talk_to_agents") ||
    !canTalkTo(agent, userId, speakerOf(membership)) ||
    (agent.scope === "personal" && agent.ownerUserId !== userId) ||
    !(await isChannelMember(db, orgId, channelId, userId)) ||
    (await standingRefusal(db, orgId, agentId, { fresh: true }))
  )
    return null;
  if (agent.external) {
    const [member] = await db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(
          eq(schema.channels.orgId, orgId),
          eq(schema.channels.id, channelId),
          externalReadsSql(sql`${agentId}::uuid`, sql`${schema.channels.id}`),
        ),
      );
    if (!member) return null;
  }
  if (messageId) {
    const [source] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.channelId, channelId),
          eq(messages.id, messageId),
          eq(messages.authorUserId, userId),
          eq(messages.authorType, "person"),
          eq(messages.origin, "app"),
          isNull(messages.editedAt),
          externalReadable(agentId),
        ),
      );
    if (!source) return null;
  }
  return {
    roles: membership.roleIds,
    dm: channel.kind === "dm",
    private: channel.kind === "dm" || channel.visibility === "private",
    channelId,
    isCase: channel.layout === "forum" && !!messageId,
    owner: agent.ownerUserId === userId,
    external: agent.external,
  };
}

export async function decisions(db: Database, p: Scope, q: Request) {
  const [installation] = await db.select().from(installs).where(within(installs, p)).for("share");
  if (!installation?.enabled) return [];
  const context = await contextFor(db, p, q);
  if (!context) return [];
  const catalog = await db.select().from(bindings).where(within(bindings, p));
  const policy = await db.select().from(rules).where(within(rules, p));
  return catalog.map((binding) => {
    let result = binding.active
      ? evaluateRules(
          policy.filter((r) => r.bindingId === binding.id),
          context.roles,
          context,
        )
      : denied("inactive");
    if (
      result.decision !== "deny" &&
      binding.source === "workspace" &&
      (binding.effect !== "read" || binding.config.requiresApproval === true)
    ) {
      result =
        context.external && !context.owner
          ? denied("owner_required")
          : { ...result, decision: "approve", reason: "provider_approval" };
    }
    if (context.external && result.decision === "approve" && !context.private) result = denied("private_required");
    return { binding, result, policyVersion: installation.policyVersion };
  });
}
export async function availableBindings(db: Database, p: Scope, q: Request): Promise<AuthorizedBinding[]> {
  const out: AuthorizedBinding[] = [];
  for (const { binding, result, policyVersion } of await decisions(db, p, q)) {
    if (result.decision !== "deny")
      out.push({
        ...asTool(binding),
        config: binding.config,
        decision: result.decision,
        roleIds: result.roleIds,
        policyVersion,
      });
  }
  return out;
}
export async function authorizeBinding(db: Database, p: Scope, q: Request, bindingId: string) {
  return (await availableBindings(db, p, q)).find((b) => b.bindingId === bindingId) ?? null;
}
export async function managedToolDecision(
  db: Database,
  orgId: string,
  agentId: string,
  userId: string,
  channelId: string,
  connectionId: string,
  name: string,
  revisionHash?: string,
): Promise<"unmanaged" | "allow" | "deny" | "approval"> {
  const p = { orgId, agentId };
  const [installation] = await db.select().from(installs).where(within(installs, p));
  if (!installation) return "unmanaged";
  if (!installation.enabled || !userId || !channelId || !connectionId || !name || !revisionHash) return "deny";
  const binding = (await availableBindings(db, p, { userId, channelId })).find(
    (b) =>
      b.source === "workspace" &&
      b.name === name &&
      b.config.connectionId === connectionId &&
      b.config.revisionHash === revisionHash,
  );
  return binding?.decision === "approve" ? "approval" : (binding?.decision ?? "deny");
}
export async function availableForWake(
  db: Database,
  p: ExternalAgentPrincipal,
  input: { wake_id: string; message_id: string },
) {
  const wake = await wakeById(db, input.wake_id);
  if (
    !wake ||
    wake.orgId !== p.orgId ||
    wake.agentId !== p.agentId ||
    wake.view.message_id !== input.message_id ||
    wake.view.author.type !== "person"
  )
    throw new NotFoundError();
  const access = await getRequestAccess(db, p, input.message_id);
  if (access.actor_id !== wake.view.author.id || access.channel_id !== wake.view.conversation_id)
    throw new ForbiddenError();
  const items = await availableBindings(db, p, {
    userId: access.actor_id,
    channelId: access.channel_id,
    messageId: input.message_id,
  });
  return {
    tools: items.map((b) => ({
      source: b.source,
      name: b.name,
      binding_id: b.bindingId,
      revision: b.revision,
      requires_approval: b.decision === "approve",
      inputSchema: b.inputSchema,
      title: b.title,
      description: b.description,
      effect: b.effect,
    })),
  };
}
