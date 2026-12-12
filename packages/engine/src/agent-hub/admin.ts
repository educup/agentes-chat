import { and, type Database, desc, eq, inArray, isNull, schema } from "@agenteschat/db";
import { z } from "zod";
import { requireChannelAccess } from "../channels";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { managesExternalAgent, requireChange } from "../external-agents/manage";
import { callbackFetch } from "../net-guard";
import { getMembership } from "../organizations";
import type { ToolGateway } from "../tools/gateway";
import { acceptManifest, current, replaceCatalog, stale, status } from "./catalog";
import { activity, asTool, bindings, decisions, installs, rules, type Scope, scopeOf, within } from "./core";
import { activate, challenge, type DeliveryDeps } from "./delivery";
import { workspaceBindings } from "./gateway";
import { discoverManifest, hubManifest, hubUrl } from "./manifest";

const { agents, orgRoles } = schema;
const rule = z.strictObject({
  bindingId: z.uuid(),
  roleId: z.uuid(),
  decision: z.enum(["allow", "approve", "deny"]),
  context: z.enum(["any", "dm", "channel", "case"]),
  channelId: z.uuid().nullish(),
});
const save = z.strictObject({
  policyVersion: z.int().nonnegative(),
  rules: z.array(rule).max(10000),
  activeBindingIds: z.array(z.uuid()).max(2000),
});
const simulate = z.strictObject({
  userId: z.string().min(1).max(256),
  channelId: z.uuid(),
  bindingId: z.uuid(),
  messageId: z.uuid().optional(),
});
async function manager(db: Database, p: Scope, actorId: string, write: boolean) {
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(eq(agents.id, p.agentId), eq(agents.orgId, p.orgId), isNull(agents.deletedAt), isNull(agents.archivedAt)),
    );
  if (!agent) throw new NotFoundError();
  if (write) await requireChange(db, actorId, p.orgId, p.agentId);
  const member = await getMembership(db, actorId, p.orgId, { fresh: true });
  if (
    !member ||
    !managesExternalAgent(agent, actorId, member) ||
    (agent.scope === "personal" && agent.ownerUserId !== actorId)
  )
    throw new ForbiddenError();
  return agent;
}
async function rolesFor(db: Database, orgId: string) {
  return db
    .select({ id: orgRoles.id, name: orgRoles.name })
    .from(orgRoles)
    .where(and(eq(orgRoles.orgId, orgId), eq(orgRoles.kind, "custom")))
    .orderBy(orgRoles.position);
}
async function detail(db: Database, p: Scope) {
  const [row] = await db.select().from(installs).where(within(installs, p)).for("share");
  const manifest = row?.manifest ? hubManifest.parse(row.manifest) : null;
  const catalog = await db.select().from(bindings).where(within(bindings, p)).orderBy(bindings.source, bindings.name);
  const policy = await db.select().from(rules).where(within(rules, p));
  const history = await db
    .select({
      at: activity.at,
      action: activity.action,
      actorId: activity.actorId,
      bindingId: activity.bindingId,
      decision: activity.decision,
    })
    .from(activity)
    .where(within(activity, p))
    .orderBy(desc(activity.at))
    .limit(50);
  return {
    enabled: row?.enabled ?? false,
    revision: row?.revision ?? 0,
    policyVersion: row?.policyVersion ?? 0,
    delivery: row?.enabled ? (await status(db, p)).delivery : "poll",
    proposedUrl: manifest?.delivery.mode === "webhook" ? manifest.delivery.url : null,
    roles: await rolesFor(db, p.orgId),
    tools: catalog.map(asTool),
    rules: policy.map(({ agentId: _, orgId: __, ...r }) => r),
    activity: history.map((item) => ({ ...item, at: item.at.toISOString() })),
  };
}
async function writePolicy(db: Database, p: Scope, actorId: string, input: z.output<typeof save>) {
  const row = await current(db, p);
  if (row.policyVersion !== input.policyVersion) throw stale();
  const roles = new Set((await rolesFor(db, p.orgId)).map((r) => r.id));
  const catalog = await db.select().from(bindings).where(within(bindings, p));
  const known = new Set(catalog.map((b) => b.id));
  const active = new Set(input.activeBindingIds);
  if (active.size !== input.activeBindingIds.length || input.activeBindingIds.some((id) => !known.has(id)))
    throw stale();
  const pairs = new Set<string>();
  const checked = new Set<string>();
  for (const r of input.rules) {
    const key = JSON.stringify([r.bindingId, r.roleId, r.context, r.channelId ?? null]);
    if (!roles.has(r.roleId) || !known.has(r.bindingId) || pairs.has(key)) throw stale();
    pairs.add(key);
    if (r.channelId && !checked.has(r.channelId)) {
      await requireChannelAccess(db, actorId, p.orgId, r.channelId);
      checked.add(r.channelId);
    }
  }
  await db.delete(rules).where(within(rules, p));
  if (input.rules.length) await db.insert(rules).values(input.rules.map((r) => ({ ...scopeOf(p), ...r })));
  for (const enabled of [true, false]) {
    const ids = catalog.filter((b) => b.active !== enabled && active.has(b.id) === enabled).map((b) => b.id);
    if (ids.length)
      await db
        .update(bindings)
        .set({ active: enabled })
        .where(and(within(bindings, p), inArray(bindings.id, ids)));
  }
  await db
    .update(installs)
    .set({ policyVersion: row.policyVersion + 1 })
    .where(within(installs, p));
}

export async function manageHub(
  deps: DeliveryDeps & { tools?: ToolGateway },
  actorId: string,
  scope: Scope,
  action: string,
  body: unknown,
) {
  const p = scopeOf(scope);
  const { db } = deps;
  const write = action !== "get" && action !== "simulate";
  const agent = await manager(db, p, actorId, write);
  if (action === "get") return db.transaction((tx) => detail(tx, p));
  if (action === "simulate") {
    const input = simulate.parse(body);
    await requireChannelAccess(db, actorId, p.orgId, input.channelId);
    try {
      const result = (await decisions(db, p, input)).find((b) => b.binding.id === input.bindingId);
      if (result) return result.result;
    } catch (error) {
      if (!(error instanceof ForbiddenError || error instanceof NotFoundError)) throw error;
    }
    return { decision: "deny", roleIds: [], reason: "out_of_scope" };
  }
  if (action !== "enroll") await current(db, p);
  if (!agent.external && (action === "discover" || action === "verify")) throw new ForbiddenError();
  const manifest =
    action === "discover"
      ? await discoverManifest(
          deps.fetch ?? callbackFetch({ resolveHost: deps.resolveHost }),
          z.strictObject({ url: hubUrl }).parse(body).url,
        )
      : null;
  const workspace =
    action === "sync" && deps.tools ? await workspaceBindings(db, deps.tools, p.orgId, p.agentId, actorId) : null;
  const revision = action === "verify" ? z.strictObject({ revision: z.int().positive() }).parse(body).revision : null;
  let verified: ({ url: string } & Awaited<ReturnType<typeof challenge>>) | undefined;
  if (revision) {
    const row = await current(db, p);
    if (row.revision !== revision) throw stale();
    const { delivery } = hubManifest.parse(row.manifest);
    if (delivery.mode !== "webhook" || (await status(db, p)).delivery === "verified") throw stale();
    verified = { url: delivery.url, ...(await challenge(deps, p.orgId, p.agentId, delivery.url)) };
  }
  const endpoint = verified;
  return db.transaction(async (tx) => {
    await manager(tx, p, actorId, true);
    if (action === "enroll") {
      const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(body);
      await tx
        .insert(installs)
        .values({ ...p, enabled, policyVersion: 1 })
        .onConflictDoNothing();
      const [row] = await tx.select().from(installs).where(within(installs, p)).for("update");
      if (!row) throw stale();
      if (row.enabled !== enabled) {
        await tx
          .update(installs)
          .set({ enabled, policyVersion: row.policyVersion + 1 })
          .where(within(installs, p));
        if (!enabled) {
          await tx.delete(rules).where(within(rules, p));
          await tx.update(bindings).set({ active: false }).where(within(bindings, p));
        }
      }
    } else if (manifest) await acceptManifest(tx, p, manifest, actorId);
    else if (endpoint) {
      const row = await current(tx, p);
      if (row.revision !== revision || (await status(tx, p)).delivery === "verified") throw stale();
      await activate({ ...deps, db: tx }, p.orgId, p.agentId, endpoint.url, endpoint.columns);
      await tx.update(installs).set({ delivery: "verified", verifiedUrl: endpoint.url }).where(within(installs, p));
    } else if (workspace) {
      const row = await current(tx, p);
      if (new Set(workspace.map((t) => t.name)).size !== workspace.length)
        throw new ValidationError("Ambiguous workspace catalog");
      const policyVersion = row.policyVersion + 1;
      if (
        await replaceCatalog(
          tx,
          p,
          "workspace",
          policyVersion,
          workspace.map(({ connectionId, revisionHash, requiresApproval, ...tool }) => ({
            ...tool,
            config: { connectionId, revisionHash, requiresApproval, name: tool.name },
          })),
        )
      )
        await tx.update(installs).set({ policyVersion }).where(within(installs, p));
    } else if (action === "save") await writePolicy(tx, p, actorId, save.parse(body));
    else throw new NotFoundError();
    if (!manifest) {
      const [row] = await tx.select().from(installs).where(within(installs, p));
      if (!row) throw stale();
      await tx.insert(activity).values({
        ...p,
        action: action === "enroll" && !row.enabled ? "disable" : action,
        actorId,
        policyVersion: row.policyVersion,
      });
    }
    return { ...(await detail(tx, p)), ...(endpoint ? { webhookSecret: endpoint.secret } : {}) };
  });
}
