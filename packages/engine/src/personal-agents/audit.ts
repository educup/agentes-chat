import { schema, sql } from "@agenteschat/db";
import { RULE_REMOVED_AUDIT } from "../approval-rules";

const { agents, agentRuns, auditLog, channels, routines } = schema;

/** Audit IDs are text because a target may be a tool name. Compare UUIDs as text for those references. */
export function personalAuditVisibleSql(viewerId: string | null) {
  // A personal agent's routine's rows, by the owner recorded as they were written (`recordAudit`).
  // A person's own key's rows (ADR 0283 §8, `keyOwner`): only its owner reads that they hold one and what they did.
  return sql`not (${auditLog.targetType} = 'routine' and ${auditLog.details} ? 'routineOwner'
      and (${viewerId === null} or ${auditLog.details} ->> 'routineOwner' is distinct from ${viewerId}))
    and not (${auditLog.targetType} = 'credential' and ${auditLog.details} ? 'keyOwner'
      and (${viewerId === null} or ${auditLog.details} ->> 'keyOwner' is distinct from ${viewerId}))
    and not exists (
    select 1 from ${agents} pa where pa.org_id = ${auditLog.orgId}
      and pa.scope = 'personal' and (${viewerId === null} or pa.owner_user_id is distinct from ${viewerId})
      and (
        (${auditLog.actorType} = 'agent' and pa.id::text = ${auditLog.actorId})
        or exists (select 1 from ${agentRuns} ar where ar.org_id = pa.org_id
          and ar.id = ${auditLog.runId} and ar.agent_id = pa.id)
        or exists (select 1 from ${channels} dc where dc.org_id = pa.org_id and dc.kind = 'dm'
          and (dc.id = ${auditLog.channelId}
            or (${auditLog.targetType} in ('channel', 'conversation') and dc.id::text = ${auditLog.targetId}))
          and concat('a:', pa.id) = any(string_to_array(dc.dm_key, '|')))
        or (${auditLog.targetType} = 'agent' and pa.id::text = ${auditLog.targetId}
          and (${viewerId === null} or ${auditLog.action} in ('agent.handle_ceded', ${RULE_REMOVED_AUDIT})))
        or (${auditLog.action} = 'run.continued' and pa.id::text = ${auditLog.details}->>'agentId')
        or (${auditLog.targetType} = 'routine' and (pa.id::text = ${auditLog.details}->>'agentId'
          or exists (select 1 from ${routines} rt where rt.org_id = pa.org_id
            and rt.id::text = ${auditLog.targetId} and rt.agent_id = pa.id)))
      )
  )`;
}
