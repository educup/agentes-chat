import { and, type Executor, eq, isNull, ne, schema } from "@agenteschat/db";
import { currentHandles } from "../agents";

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

/** The team prompt's lines for the person's own agents (`ownersAgents`), or "" when they have none. */
export async function ownersAgentsPrompt(db: Executor, orgId: string, owner: string | null, agentId: string) {
  if (!owner) return "";
  const own = await ownersAgents(db, orgId, owner, agentId);
  if (own.length === 0) return "";
  return [
    "# The personal agents of the person you work for",
    "Only theirs: ask_agent and tell_agent reach these while you work for that person, never for anyone else.",
    ...own.map((a) => `- ${a.name} (@${a.handle})${a.role.trim() ? `: ${a.role.trim()}` : ""}`),
  ].join("\n");
}
