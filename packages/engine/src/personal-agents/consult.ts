import { and, type Executor, eq, isNull, ne, rowsOf, schema, sql } from "@agenteschat/db";
import { currentHandles } from "../agents";
import { caches } from "../cache";

const { agents } = schema;

/*
 * A person's own agents consult each other and hand work on (ADR 0283 §13): `ask_agent` and `tell_agent` reach a
 * personal agent only from a run whose person behind it is its owner, one of their other personal agents or a
 * workspace agent working for them. The shared namespace is read first (`reachableAgent`), and a shared handle always
 * wins (a personal agent never holds one, §3); then the owner's own namespace. A routine's run or one with nobody
 * behind it (ADR 0053 §1) has no person, so it never reaches one. What the consulted agent reads is narrowed to where
 * the chain began (`personalScopeOf`, `consultationOrigins`).
 *
 * An external personal agent consulted this way (ADR 0281: it answers through `/mcp`, maybe minutes later) needs the
 * wake to carry the consultation and the row to wait on its post (`waiting_external`, 15 minutes, a late answer within
 * 24 hours as a notice): a later phase of ADR 0283 (§13, its fourth pull request), in `onConsultedRunFinished` and
 * the external agent's `reply_to_message`. Until then an external target's run hands off as today, and the owner rule
 * here already applies to it.
 */

/** The owner's personal agent this handle names, for a run with `behind` as its person; null otherwise. */
export async function ownersAgentByHandle(
  db: Executor,
  orgId: string,
  typed: string,
  behind: string | null,
): Promise<typeof agents.$inferSelect | null> {
  if (!behind || !typed) return null;
  const [handle = ""] = await currentHandles(db, orgId, [typed], behind);
  const [target] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, behind),
        eq(agents.handle, handle),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    );
  return target ?? null;
}

/**
 * The owner's personal agents a run working for them may consult or hand work to (ADR 0283 §13), for its team prompt:
 * live, not held by an admin, never the asking agent itself.
 */
export async function ownersAgents(db: Executor, orgId: string, owner: string, exceptAgentId: string) {
  return db
    .select({ id: agents.id, name: agents.name, handle: agents.handle, role: agents.role })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, owner),
        ne(agents.id, exceptAgentId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        isNull(agents.adminHoldAt),
      ),
    )
    .orderBy(agents.createdAt);
}

/**
 * The workspace's active personal agents, through the per-process agent cache like `loadTeam` (its key is dropped with
 * the team's, `forgetTeam`): a run's prompt names its person's own agents without a statement of its own. What they may
 * be asked is checked fresh when they are (`ownersAgentByHandle`).
 */
const personalRoster = (db: Executor, orgId: string) =>
  caches.agents.getOrLoad(`${orgId}:personal`, () =>
    db
      .select({
        id: agents.id,
        name: agents.name,
        handle: agents.handle,
        role: agents.role,
        ownerUserId: agents.ownerUserId,
      })
      .from(agents)
      .where(
        and(
          eq(agents.orgId, orgId),
          eq(agents.scope, "personal"),
          isNull(agents.archivedAt),
          isNull(agents.deletedAt),
          isNull(agents.adminHoldAt),
        ),
      )
      .orderBy(agents.createdAt),
  ) as Promise<{ id: string; name: string; handle: string; role: string; ownerUserId: string | null }[]>;

/** The team prompt's lines for the person's own agents (`ownersAgents`), or "" when they have none. */
export async function ownersAgentsPrompt(db: Executor, orgId: string, owner: string | null, agentId: string) {
  if (!owner) return "";
  const own = (await personalRoster(db, orgId)).filter((a) => a.ownerUserId === owner && a.id !== agentId);
  if (own.length === 0) return "";
  return [
    "# The personal agents of the person you work for",
    "Only theirs: ask_agent and tell_agent reach these while you work for that person, never for anyone else.",
    ...own.map((a) => `- ${a.name} (@${a.handle})${a.role.trim() ? `: ${a.role.trim()}` : ""}`),
  ].join("\n");
}

/**
 * Whether a personal agent's run may take `messageId`, another agent's message, as its trigger (ADR 0283 §13): a
 * question or note asked of it for its owner, in their agents' DM where the run is (`personalConsultationSql`). The
 * executor's own gate takes its owner's messages and continuations; this is the only other way in.
 */
export async function allowsPersonalConsultation(
  db: Executor,
  run: { orgId: string; agentId: string; channelId: string },
  messageId: string | null | undefined,
) {
  if (!messageId) return false;
  const { personalConsultationSql } = await import("./manage");
  const [row] = rowsOf<{ yes: boolean | string }>(
    await db.execute(sql`select exists (select 1 from ${agents} pa join ${schema.messages} pm
      on pm.org_id = pa.org_id and pm.id = ${messageId}::uuid
      where pa.org_id = ${run.orgId}::uuid and pa.id = ${run.agentId}::uuid and pa.scope = 'personal'
        and pm.channel_id = ${run.channelId}::uuid and pm.deleted_at is null
        and not coalesce(pm.meta -> 'confidential' = 'true'::jsonb, false)
        and ${personalConsultationSql("pa", "pm")}) as yes`),
  );
  return row?.yes === true || row?.yes === "t";
}
