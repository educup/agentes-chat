import { isDeepStrictEqual } from "node:util";
import { and, type Database, eq, inArray, schema } from "@agenteschat/db";
import { ConflictError, ForbiddenError } from "../errors";
import { principalStillLive } from "../external-agents/events";
import type { ExternalAgentPrincipal } from "../external-agents/principal";
import { standingRefusal } from "../standing";
import { activity, type Binding, bindings, installs, type Scope, scopeOf, within } from "./core";
import { type Manifest, parseManifest } from "./manifest";

export const stale = () => new ConflictError("Refresh this agent and review the new revision", "revision_conflict");
export async function current(db: Database, p: Scope) {
  const [row] = await db.select().from(installs).where(within(installs, p)).for("update");
  if (!row?.enabled) throw new ForbiddenError("Agent enrollment required", "not_enrolled");
  return row;
}
export async function checkPrincipal(db: Database, p: ExternalAgentPrincipal, write: boolean) {
  if (
    !p.scopes.includes(write ? "write" : "read") ||
    !(await principalStillLive(db, p)) ||
    (await standingRefusal(db, p.orgId, p.agentId, { fresh: true }))
  )
    throw new ForbiddenError();
  await current(db, p);
}
export type Entry = Pick<Binding, "name" | "title" | "effect" | "description" | "inputSchema" | "config">;
// A binding id identifies immutable semantics. Replacing the row also drops all its role rules.
export async function replaceCatalog(
  db: Database,
  p: Scope,
  source: Binding["source"],
  revision: number,
  entries: Entry[],
) {
  const before = await db
    .select()
    .from(bindings)
    .where(and(within(bindings, p), eq(bindings.source, source)));
  const retained = new Map<string, Binding>();
  const fresh: Entry[] = [];
  const byName = new Map(before.map((b) => [b.name, b]));
  for (const entry of entries) {
    const old = byName.get(entry.name);
    if (
      old &&
      old.title === entry.title &&
      old.effect === entry.effect &&
      old.description === entry.description &&
      isDeepStrictEqual(old.inputSchema, entry.inputSchema) &&
      isDeepStrictEqual(old.config, entry.config)
    )
      retained.set(entry.name, old);
    else fresh.push(entry);
  }
  const removed = before.filter((b) => !retained.has(b.name)).map((b) => b.id);
  if (removed.length) await db.delete(bindings).where(and(within(bindings, p), inArray(bindings.id, removed)));
  if (retained.size)
    await db
      .update(bindings)
      .set({ syncedAt: new Date(), ...(source === "agent" ? { revision } : {}) })
      .where(and(within(bindings, p), eq(bindings.source, source)));
  if (fresh.length)
    await db.insert(bindings).values(fresh.map((entry) => ({ ...entry, ...scopeOf(p), source, revision })));
  return !!(removed.length || fresh.length);
}
export async function status(db: Database, p: Scope) {
  const row = await current(db, p);
  const items = await db
    .select({ name: bindings.name, active: bindings.active })
    .from(bindings)
    .where(and(within(bindings, p), eq(bindings.source, "agent")))
    .orderBy(bindings.name);
  let delivery = row.delivery;
  if (delivery === "verified") {
    const [connection] = await db.select().from(schema.externalAgents).where(within(schema.externalAgents, p));
    if (!row.verifiedUrl || row.verifiedUrl !== connection?.webhookUrl || connection.webhookAuth !== "hmac")
      delivery = "pending_verification";
  }
  return {
    revision: row.revision,
    delivery,
    tools: {
      pending: items.filter((t) => !t.active).map((t) => t.name),
      active: items.filter((t) => t.active).map((t) => t.name),
    },
  };
}
export async function acceptManifest(db: Database, p: Scope, manifest: Manifest, actorId: string | null) {
  const row = await current(db, p);
  const { revision, delivery } = manifest;
  if (revision <= row.revision) {
    if (revision === row.revision && isDeepStrictEqual(row.manifest, manifest)) return status(db, p);
    throw stale();
  }
  await db.insert(schema.agentHubRevisions).values({ ...scopeOf(p), revision, manifest });
  await replaceCatalog(
    db,
    p,
    "agent",
    revision,
    manifest.tools.map((t) => ({ ...t, config: {} })),
  );
  const verified = delivery.mode === "webhook" && delivery.url === row.verifiedUrl && row.delivery === "verified";
  const policyVersion = row.policyVersion + 1;
  await db
    .update(installs)
    .set({
      revision,
      manifest,
      policyVersion,
      verifiedUrl: verified ? row.verifiedUrl : null,
      delivery: delivery.mode === "webhook" ? (verified ? "verified" : "pending_verification") : delivery.mode,
    })
    .where(within(installs, p));
  await db.insert(activity).values({ ...scopeOf(p), action: "manifest", actorId, policyVersion });
  return status(db, p);
}
export async function agentManifest(db: Database, p: ExternalAgentPrincipal, input?: unknown) {
  return db.transaction(async (tx) => {
    await checkPrincipal(tx, p, input !== undefined);
    if (input !== undefined) return acceptManifest(tx, p, parseManifest(input), null);
    const row = await current(tx, p);
    return { manifest: row.manifest, ...(await status(tx, p)) };
  });
}
