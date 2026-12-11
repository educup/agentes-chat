import { type Executor, schema, sql } from "@agenteschat/db";
import { fileHeldFromSql } from "./personal-agents/admit";

export interface AuditEntry {
  orgId: string;
  actor: { type: "person" | "agent" | "system"; id: string | null };
  /** e.g. `storage.activated`, `artifact.version_created`. */
  action: string;
  target: { type: string; id: string | null };
  /** Never secrets: hints at most. */
  details?: Record<string, unknown>;
  /** An agent's: the run, its conversation and the person behind it (agent-audit.ts). */
  runId?: string | null;
  channelId?: string | null;
  onBehalfOfUserId?: string | null;
  outcome?: schema.AuditOutcome | null;
}

/**
 * What a row of a run held to an audience keeps of its details (ADR 0283 §13): ids, codes and flags, never what the run
 * typed (a tool's input, a title, a subject, a reason, a name). The audit is kept for good and admins read it.
 */
const HELD_AUDIT_KEEP: readonly string[] = [
  "kind",
  "connector",
  "behind",
  "refusal",
  "approvalId",
  "secretRequestId",
  "approvalRules",
  "approvalsLevel",
  "personalOf",
  "confidential",
  "agentId",
  "via",
  "trigger",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Appends to the org's audit log (in the caller's transaction when given one). A row a run held to an audience writes
 * keeps only `HELD_AUDIT_KEEP` of its details, decided in the same statement that writes it; so does one whose run
 * can't be found in this workspace.
 */
export async function recordAudit(db: Executor, entry: AuditEntry) {
  const details = entry.details ?? {};
  // A row that names a run keeps its details only for an existing run of this workspace known not held: a run that
  // can't be found, or an id that isn't one, keeps only what a held run's would (fail closed).
  const runId = entry.runId ? (UUID.test(entry.runId) ? entry.runId : "00000000-0000-0000-0000-000000000000") : null;
  const kept = {
    ...Object.fromEntries(Object.entries(details).filter(([key]) => HELD_AUDIT_KEEP.includes(key))),
    ...(details.input !== undefined ? { input: {} } : {}),
    held: true,
  };
  const own = JSON.stringify(details);
  const byRun = runId
    ? sql`case when exists (select 1 from agent_runs known_run where known_run.id = ${runId}::uuid
          and known_run.org_id = ${entry.orgId}::uuid and known_run.personal_audience is null)
          then ${own}::jsonb else ${JSON.stringify(kept)}::jsonb end`
    : sql`${own}::jsonb`;
  // A file a reached personal run wrote into (ADR 0283 §13, sixteenth round, M2): whoever acts on it (renames, trashes,
  // restores, purges, shares), its row keeps no title, name or size, decided in the statement that writes it.
  const shown =
    entry.target.type === "artifact" && entry.target.id && UUID.test(entry.target.id)
      ? sql`case when ${fileHeldFromSql(sql`${entry.target.id}::uuid`, null)} then ${JSON.stringify(kept)}::jsonb
          else ${byRun} end`
      : byRun;
  // A personal agent's routine (ADR 0283): its rows are its owner's alone, by the agent it belongs to as the row is
  // written (and any it named: `agentId`, `agentIds`), whatever agent it moves to later.
  const routineOwned =
    entry.target.type === "routine" && entry.target.id && UUID.test(entry.target.id)
      ? sql` || coalesce((select jsonb_build_object('routineOwner', pa.owner_user_id) from agents pa
          where pa.org_id = ${entry.orgId}::uuid and pa.scope = 'personal' and (
            pa.id = (select rt.agent_id from routines rt where rt.id = ${entry.target.id}::uuid)
            or pa.id::text = ${own}::jsonb ->> 'agentId'
            or coalesce(${own}::jsonb -> 'agentIds', '[]'::jsonb) ? pa.id::text)
          limit 1), '{}'::jsonb)`
      : sql``;
  await db.insert(schema.auditLog).values({
    orgId: entry.orgId,
    actorType: entry.actor.type,
    actorId: entry.actor.id,
    action: entry.action,
    targetType: entry.target.type,
    targetId: entry.target.id,
    details: sql`(${shown})${routineOwned}`,
    runId: entry.runId || null,
    channelId: entry.channelId || null,
    onBehalfOfUserId: entry.onBehalfOfUserId ?? null,
    outcome: entry.outcome ?? null,
  });
}

/**
 * A change to one of the installation's own secrets (`instance_secrets`): every workspace works with it, so each
 * workspace's log says who changed it.
 */
export async function auditEveryOrg(
  tx: Executor,
  secret: string,
  actor: AuditEntry["actor"],
  action: string,
  details: Record<string, unknown>,
) {
  const orgs = await tx.select({ id: schema.organizations.id }).from(schema.organizations);
  for (const org of orgs) {
    await recordAudit(tx, { orgId: org.id, actor, action, target: { type: "instance_secret", id: secret }, details });
  }
}
