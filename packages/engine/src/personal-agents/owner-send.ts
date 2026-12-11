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
  /** A send from a mailbox (forty-first round): it must be `owner`'s alone too (`mailboxOwnerAlone`). */
  options: { mailbox?: string } = {},
): Promise<boolean> {
  if (!ctx.runId || !ctx.channelId) return false;
  const kept = await storedAudience(db, ctx.orgId, ctx.runId);
  if (kept?.length !== 1 || kept[0] !== owner) return false;
  if (options.mailbox && !(await mailboxOwnerAlone(db, ctx.orgId, options.mailbox, owner))) return false;
  return ownerDmAlone(db, ctx, owner);
}

/**
 * Whether mailbox `accountId` is `owner`'s alone (forty-first round): no agent but `owner`'s own personal agents holds
 * a mail grant on it, so what a send leaves there (its copy in Sent, Bcc included) is read by no one else. An
 * organization's mailbox (ADR 0038: `support@`, connected by one person and given to workspace agents) is not, nor one
 * whose address is connected in another workspace and given to anyone else there (forty-third round). A mail grant in
 * this workspace takes its audience lock (`agent_scopes_audience_lock`), so this holds through the send's transaction;
 * one in another workspace takes that workspace's, and is read again at the send.
 */
export async function mailboxOwnerAlone(db: Executor, orgId: string, accountId: string, owner: string) {
  // The same mailbox connected anywhere else, in any workspace (forty-third round): its Sent folder is the same one.
  const others = rowsOf<{ id: string }>(
    await db.execute(sql`select s.id from mail_accounts ma
      join mail_accounts o on o.id = ma.id or (ma.address <> '' and lower(o.address) = lower(ma.address)
        and o.revoked_at is null)
      join agent_scopes s on s.connection_id = o.id and s.org_id = o.org_id and s.scope like 'mail:%'
      join agents a on a.id = s.agent_id
      where ma.org_id = ${orgId}::uuid and ma.id = ${accountId}::uuid
        and not (a.scope = 'personal' and a.owner_user_id = ${owner})
      limit 1`),
  );
  return others.length === 0;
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
