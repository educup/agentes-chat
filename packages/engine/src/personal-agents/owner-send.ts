import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { personAgentDmKey } from "../dms";
import { audienceOfAnchors, storedAudience } from "./reach";

/**
 * Whether a personal agent's run may send from its owner's own mailbox though it reached something private (ADR 0283,
 * twenty-fourth round, the owner's choice): the run is held to that owner alone, the agent is theirs, and where it
 * answers only they read. Such a send always asks its owner first, on a card only they see (`ownerApprovesWhenHeld`);
 * anywhere wider it stays refused.
 */
export async function ownerAloneHolds(
  db: Executor,
  ctx: { orgId: string; agentId: string; runId?: string | null; channelId?: string | null },
  owner: string,
): Promise<boolean> {
  if (!ctx.runId || !ctx.channelId) return false;
  const kept = await storedAudience(db, ctx.orgId, ctx.runId);
  if (kept?.length !== 1 || kept[0] !== owner) return false;
  return ownerDmAlone(db, ctx, owner);
}

/**
 * Where `ownerAloneHolds` lets a run go, whatever it holds yet (twenty-ninth round): the agent is `owner`'s personal
 * agent and it answers in their DM with it, which only they read. A call judged before it takes anything in (R5).
 */
export async function ownerDmAlone(
  db: Executor,
  ctx: { orgId: string; agentId: string; channelId?: string | null },
  owner: string,
): Promise<boolean> {
  if (!ctx.channelId) return false;
  const [agent] = rowsOf<{ scope: string; owner: string | null }>(
    await db.execute(sql`select scope, owner_user_id as owner from agents
      where org_id = ${ctx.orgId}::uuid and id = ${ctx.agentId}::uuid`),
  );
  if (agent?.scope !== "personal" || agent.owner !== owner) return false;
  // Their DM with this very agent (twenty-fifth round): not any conversation that happens to have one reader.
  const [channel] = rowsOf<{ kind: string; dm_key: string | null }>(
    await db.execute(
      sql`select kind, dm_key from channels where org_id = ${ctx.orgId}::uuid and id = ${ctx.channelId}::uuid`,
    ),
  );
  if (channel?.kind !== "dm" || channel.dm_key !== personAgentDmKey(owner, ctx.agentId)) return false;
  const readers = await audienceOfAnchors(db, ctx.orgId, [ctx.channelId]);
  return readers.length === 1 && readers[0] === owner;
}
