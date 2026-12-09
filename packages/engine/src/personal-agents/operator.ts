import { type Executor, rowsOf, type SQL, schema, sql } from "@agenteschat/db";
import { personalActivityVisibleSql } from "../audience";

const { agentRuns, agents, channels, messages, notifications, operatorEvents, outbox } = schema;

/** Provenance in legacy JSON can be missing or arbitrary text. Keep indexed UUID lookups without unsafe casts. */
function uuid(value: SQL) {
  return sql`case when (${value}) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then (${value})::uuid end`;
}

function visibleConversation(org: SQL, viewerId: string | SQL | null, ...ids: SQL[]) {
  return sql`not exists (select 1 from ${channels}
    where ${channels.orgId} = ${org} and ${channels.id} in (${sql.join(ids, sql`, `)})
      and ${channels.kind} = 'dm' and exists (
        select 1 from ${agents} pa where pa.org_id = ${channels.orgId} and pa.scope = 'personal'
          and (${viewerId === null} or pa.owner_user_id is distinct from ${viewerId})
          and concat('a:', pa.id) = any(string_to_array(${channels.dmKey}, '|'))
      ))`;
}

function visibleRun(org: SQL, id: SQL, viewerId: string | SQL | null) {
  return sql`not exists (select 1 from ${agentRuns} where ${agentRuns.orgId} = ${org} and ${agentRuns.id} = ${id}
    and not (${personalActivityVisibleSql(org, sql`${agentRuns.agentId}`, viewerId)}
      and ${visibleConversation(org, viewerId, sql`${agentRuns.channelId}`)}))`;
}

const sourcedAgents = {
  approvalId: schema.approvals,
  handoffId: schema.browserHandoffs,
  missionId: schema.missions,
  questionId: schema.agentQuestions,
  routineId: schema.routines,
  secretRequestId: schema.secretRequests,
  taskId: schema.machineTasks,
  workId: schema.agentWorks,
};

/** Resolve source IDs even when the row predates personal-agent admission checks. */
export function personalSourceVisibleSql(org: SQL, source: SQL, viewerId: string | SQL | null) {
  const ref = (key: string) => uuid(sql`(${source})->>${key}::text`);
  const privateSource = (table: unknown, orgId: unknown, id: unknown, key: string, visible: SQL) =>
    sql`not exists (select 1 from ${table}
      where ${orgId} = ${org} and ${id} = ${ref(key)} and not (${visible}))`;
  const visibleAgent = (id: unknown) => personalActivityVisibleSql(org, sql`${id}`, viewerId);
  const checks = [
    visibleAgent(ref("agentId")),
    visibleConversation(org, viewerId, ref("channelId"), ref("dmId")),
    visibleRun(org, ref("runId"), viewerId),
    ...["messageId", "threadId"].map((key) =>
      privateSource(
        messages,
        messages.orgId,
        messages.id,
        key,
        sql`
        ${visibleAgent(messages.authorAgentId)}
        and ${visibleRun(org, sql`${messages.agentRunId}`, viewerId)}
        and ${visibleConversation(org, viewerId, sql`${messages.channelId}`)}`,
      ),
    ),
    ...Object.entries(sourcedAgents).map(([key, table]) =>
      privateSource(table, table.orgId, table.id, key, visibleAgent(table.agentId)),
    ),
    privateSource(
      schema.contextProposals,
      schema.contextProposals.orgId,
      schema.contextProposals.id,
      "proposalId",
      sql`
      ${visibleAgent(schema.contextProposals.agentId)} and ${visibleAgent(schema.contextProposals.proposedByAgentId)}`,
    ),
    privateSource(
      schema.deviceAccessRequests,
      schema.deviceAccessRequests.orgId,
      schema.deviceAccessRequests.id,
      "requestId",
      sql`
      ${visibleAgent(schema.deviceAccessRequests.agentId)} and ${visibleRun(org, sql`${schema.deviceAccessRequests.runId}`, viewerId)}`,
    ),
    privateSource(
      schema.skills,
      schema.skills.orgId,
      schema.skills.id,
      "skillId",
      sql`
      (${schema.skills.ownerUserId} is null or ${schema.skills.ownerUserId} = ${viewerId})
      and ${visibleAgent(schema.skills.ownerAgentId)}`,
    ),
  ];
  return sql`(${sql.join(checks, sql` and `)})`;
}

export const operatorEventVisibleSql = () => sql`(
  (${operatorEvents.type} <> 'account.failure'
    or (${operatorEventResourceId("agentId")} is not null and ${operatorEventResourceId("runId")} is not null))
  and (${operatorEvents.type} not in ('machine.wake_wanted', 'machine.wake_overdue')
    or (${operatorEvents.type} = 'machine.wake_wanted' and ${operatorEvents.data}->>'why' in ('view', 'call'))
    or ${operatorEvents.data}->'workspaceWake' = 'true'::jsonb)
  and ${personalSourceVisibleSql(sql`${operatorEvents.orgId}`, sql`${operatorEvents.data}`, null)}
)`;

export interface AccountTurnOrigin {
  agentId: string;
  runId: string;
}

/** Publish a turn only after establishing its workspace provenance. */
export async function workspaceAccountTurn(db: Executor, orgId: string, origin: AccountTurnOrigin) {
  const [row] = rowsOf<{ visible: boolean }>(
    await db.execute(sql`select exists (
      select 1 from ${agents}
      where ${agents.orgId} = ${orgId} and ${agents.id} = ${origin.agentId} and ${agents.scope} = 'workspace'
    ) and ${personalSourceVisibleSql(sql`${orgId}::uuid`, sql`${JSON.stringify(origin)}::jsonb`, null)} as visible`),
  );
  return row?.visible === true;
}

const { machineAccounts } = schema;
export const workspaceAccountSuccessAt =
  sql<Date | null>`(${machineAccounts.turnActivity}->'workspaceSuccess'->>'at')::timestamptz`.mapWith(
    (v: string | Date) => new Date(v),
  );
export const workspaceAccountFailureAt =
  sql<Date | null>`(${machineAccounts.turnActivity}->'workspaceFailure'->>'at')::timestamptz`.mapWith(
    (v: string | Date) => new Date(v),
  );
export const workspaceAccountFailureCause = sql<
  string | null
>`${machineAccounts.turnActivity}->'workspaceFailure'->>'cause'`;

/** Operator telemetry predates typed event payloads. */
export const operatorEventResourceId = (key: "agentId" | "runId" | "taskId") =>
  uuid(sql`${operatorEvents.data}->>${key}::text`);

export function personalNotificationVisibleSql(viewerId: string | SQL | null = null) {
  const org = sql`${notifications.orgId}`;
  return sql`(
    (${viewerId !== null} or ${notifications.kind} <> 'personal_agent')
    and (${viewerId !== null} or ${notifications.kind} <> 'usage_limit'
      or (not starts_with(${notifications.groupKey}, 'usage_limit:mine:')
        and not starts_with(${notifications.groupKey}, 'usage_limit:reached:')))
    and ${personalSourceVisibleSql(org, sql`${notifications.source}`, viewerId)}
    and not exists (select 1 from jsonb_array_elements(${notifications.actors}) actor
      where actor->>'type' = 'agent' and not ${personalActivityVisibleSql(org, uuid(sql`actor->>'id'`), viewerId)})
  )`;
}

/** Jobs can outlive their payload. Scheduled pushes use the notification ID in their deduplication key. */
export function operatorPushJobVisibleSql() {
  const id = uuid(sql`coalesce(${outbox.payload}->>'notificationId', split_part(${outbox.dedupeKey}, ':', 2))`);
  return sql`(case when ${outbox.kind} = 'push.send' then exists (
    select 1 from ${notifications} where ${notifications.id} = ${id} and ${notifications.orgId} = ${outbox.orgId}
      and ${personalNotificationVisibleSql()}
  ) else true end)`;
}
