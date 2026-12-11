import type { PubSub } from "@agenteschat/adapters";
import { type Database, type Executor, rowsOf, schema, sql } from "@agenteschat/db";
import { recordAudit } from "../audit";
import { caches } from "../cache";
import type { MachineHub } from "../machine-hub";

const { agents } = schema;

/** A personal agent archived because its owner left (`archivePersonalAgentsOf`). */
export interface LeftPersonalAgent {
  id: string;
  orgId: string;
  name: string;
  ownerUserId: string;
}

/**
 * Its owner leaves the workspace or deletes their account (ADR 0283 §6): their personal agents go with them, never to
 * an heir (`heirOf` skips them). In the caller's transaction, each live one is archived and audited `agent.archived`
 * (reason `owner_left`); an archived one keeps its row for its messages and its handle in its owner's namespace, so an
 * owner invited back finds and may restore them. What it holds outside this row ends here as each arrives: its
 * `agx_` token and connections (ADR 0281 §4, `revokeAppGrants` by `agent_id`), and its owner's own API keys (§8),
 * revoked with their sealed secrets deleted (`revokePersonalKeysOf`), whether or not an agent thinks with them. Its
 * work stops after the transaction (`stopLeftPersonalAgents`).
 */
export async function archivePersonalAgentsOf(
  tx: Executor,
  orgIds: readonly string[],
  ownerUserId: string,
): Promise<LeftPersonalAgent[]> {
  if (orgIds.length === 0) return [];
  const gone = rowsOf<{ id: string; org_id: string; name: string; handle: string }>(
    await tx.execute(sql`update ${agents} set archived_at = now(), updated_at = now()
      where org_id = any(${`{${orgIds.join(",")}}`}::uuid[]) and scope = 'personal'
        and owner_user_id = ${ownerUserId} and archived_at is null and deleted_at is null
      returning id, org_id, name, handle`),
  );
  for (const a of gone) {
    await recordAudit(tx, {
      orgId: a.org_id,
      actor: { type: "system", id: null },
      action: "agent.archived",
      target: { type: "agent", id: a.id },
      details: { name: a.name, handle: a.handle, reason: "owner_left" },
    });
  }
  const { revokePersonalKeysOf } = await import("./keys");
  for (const orgId of orgIds) await revokePersonalKeysOf(tx, orgId, ownerUserId, null);
  return gone.map((a) => ({ id: a.id, orgId: a.org_id, name: a.name, ownerUserId }));
}

/**
 * After the transaction that archived them: their queued wakes and runs are canceled, their routines pause, they leave
 * every task, and every cache that held them as live forgets them. Best effort, each on its own.
 */
export async function stopLeftPersonalAgents(
  deps: { db: Database; pubsub?: PubSub; hub?: Pick<MachineHub, "call"> },
  left: readonly LeftPersonalAgent[],
) {
  if (left.length === 0) return;
  const { stopOrgWork } = await import("../cancel");
  const { pauseRoutinesOf } = await import("../routine-firing");
  const { unassignGone } = await import("../issues");
  const { publishAgentsChanged } = await import("../events");
  for (const a of left) {
    caches.standing.delete(`${a.orgId}:${a.id}`);
    caches.agents.delete(`${a.orgId}:${a.id}`);
    caches.scopes.deletePrefix(`${a.orgId}:${a.id}:`);
    await stopOrgWork(deps, a.orgId, "agent_archived", "deleted", a.id).catch(() => null);
    await pauseRoutinesOf(deps, a.orgId, { agentId: a.id }).catch(() => 0);
    await unassignGone(deps, a.orgId, { type: "agent", id: a.id }).catch(() => null);
  }
  for (const orgId of new Set(left.map((a) => a.orgId))) caches.agents.delete(`${orgId}:team`);
  // A personal agent's change goes to its owner's topic alone (`publishAgentsChanged`).
  for (const key of new Set(left.map((a) => `${a.orgId}|${a.ownerUserId}`))) {
    const [orgId = "", ownerUserId = ""] = key.split("|");
    await publishAgentsChanged(deps.pubsub, orgId, { scope: "personal", ownerUserId });
  }
}
