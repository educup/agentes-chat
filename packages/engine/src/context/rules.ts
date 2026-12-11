import { and, type Executor, eq, inArray, isNull, ne, or, schema } from "@agenteschat/db";
import { decidesAgentApprovals } from "../approval-rules";
import { type AuthorityRun, fedByWebhook, type RunAuthority, runAuthority } from "../authority";
import { caches, rulesPresenceKey } from "../cache";
import { cutText } from "../format";
import { routineCreatorOf } from "../requester";

const { contextItems, users } = schema;

/** One rule's text in the prompt, at most (characters). */
const RULE_CHARS = 600;

/**
 * Whose rules a run follows: the person it acts for (the trigger's chain, `runAuthority`), else the creator of the
 * routine that feeds it, unless a webhook's calls do (`fedByWebhook`). Never message text: another agent's "they
 * approved" names nobody here.
 */
export const ruleReaderOf = (authority: RunAuthority) =>
  authority.personId ?? (fedByWebhook(authority) ? null : routineCreatorOf(authority));

const activeRulesOf = (orgId: string, agentId: string) =>
  and(
    eq(contextItems.orgId, orgId),
    eq(contextItems.agentId, agentId),
    eq(contextItems.kind, "rule"),
    eq(contextItems.status, "active"),
    eq(contextItems.createdByKind, "person"),
    isNull(contextItems.supersededBy),
  );

/** Most agents hold no rule: their runs pay one cached lookup, no statement on the hot path. */
const holdsRules = (db: Executor, orgId: string, agentId: string) =>
  caches.contextPresence.getOrLoad(rulesPresenceKey(orgId, agentId), async () => {
    const [row] = await db
      .select({ id: contextItems.id })
      .from(contextItems)
      .where(activeRulesOf(orgId, agentId))
      .limit(1);
    return Boolean(row);
  });

/**
 * The rules people gave this agent that hold in a run for `personId` (ADR 0120, rules people gave): their own,
 * and those of whoever decides the agent's approvals (its owner, `approve_actions`), which hold for all its work.
 */
export async function rulesForPerson(
  db: Executor,
  input: {
    orgId: string;
    agentId: string;
    ownerUserId: string | null;
    ownerRoleId?: string | null;
    personId: string | null;
  },
) {
  const rows = await db
    .select({
      id: contextItems.id,
      content: contextItems.content,
      by: contextItems.createdById,
      at: contextItems.createdAt,
      name: users.name,
      scopeType: contextItems.scopeType,
      sourceIds: contextItems.sourceIds,
      channelIds: contextItems.channelIds,
    })
    .from(contextItems)
    .leftJoin(users, eq(users.id, contextItems.createdById))
    .where(
      and(
        activeRulesOf(input.orgId, input.agentId),
        // A rule kept for one person alone (the right hand's, ADR 0137) holds in that person's runs, whoever decides
        // approvals. Filtered before the cut: one agent answers the whole workspace, and other people's rules would
        // fill it.
        or(ne(contextItems.scopeType, "person"), eq(contextItems.createdById, input.personId ?? "")),
      ),
    )
    .orderBy(contextItems.createdAt)
    .limit(30);
  const givers = [...new Set(rows.map((r) => r.by ?? ""))];
  const holds = new Map(
    await Promise.all(
      givers.map(
        async (by) => [by, by === input.personId || (await decidesAgentApprovals(db, input.orgId, by, input))] as const,
      ),
    ),
  );
  return rows.filter((r) => r.scopeType === "person" || holds.get(r.by ?? ""));
}

/**
 * Of a personal agent's rules, those run `run` may read (ADR 0283 §13, seventeenth round, R1): admitted by the audience
 * of what they were made of (`decideHeldItems`: the run that saved one keeps its own, its owner's DM), and every
 * conversation a source message was written in read by everyone the run answers. Taken in (absorbed, marked) for
 * the ones it is given.
 */
async function rulesFitRun<T extends { id: string; sourceIds: string[]; channelIds: string[] }>(
  db: Executor,
  run: AuthorityRun,
  rules: T[],
): Promise<T[]> {
  if (rules.length === 0) return rules;
  const { decideHeldItems } = await import("../personal-agents/admit");
  const { readersOfRun } = await import("../personal-agents/consultation-audience");
  const { audienceOfAnchors } = await import("../personal-agents/reach");
  const decision = await decideHeldItems(
    db,
    run.orgId,
    run.id,
    rules.map((r) => ({ id: r.id, kind: "rule", sourceIds: r.sourceIds, channelIds: r.channelIds })),
  );
  const sources = [...new Set(rules.flatMap((r) => r.sourceIds))];
  const placed = sources.length
    ? await db
        .select({ id: schema.messages.id, channelId: schema.messages.channelId })
        .from(schema.messages)
        .where(and(eq(schema.messages.orgId, run.orgId), inArray(schema.messages.id, sources)))
    : [];
  const placeOf = new Map(placed.map((m) => [m.id, m.channelId]));
  // Every source resolves to a record (eighteenth round): a message, or a run (the one that saved it). One that
  // resolves to neither can't be admitted, nor can a rule made of confidential text (`sealedItemSql`).
  const runs = sources.filter((id) => !placeOf.has(id));
  const known = new Set([
    ...placeOf.keys(),
    ...(runs.length
      ? (
          await db
            .select({ id: schema.agentRuns.id })
            .from(schema.agentRuns)
            .where(and(eq(schema.agentRuns.orgId, run.orgId), inArray(schema.agentRuns.id, runs)))
        ).map((r) => r.id)
      : []),
  ]);
  const { sealedItemIds } = await import("../personal-agents/reach");
  const sealed = await sealedItemIds(
    db,
    run.orgId,
    rules.map((r) => r.id),
  );
  const placesOf = (r: T) => [
    ...new Set([...r.channelIds, ...r.sourceIds.flatMap((id) => (placeOf.get(id) ? [placeOf.get(id) as string] : []))]),
  ];
  // The audience the run keeps (twenty-first round), someone who left a place since included.
  const readers = await readersOfRun(db, run.orgId, run.id);
  const readersOf = new Map<string, Set<string>>();
  for (const place of new Set(rules.flatMap(placesOf)))
    readersOf.set(place, new Set(await audienceOfAnchors(db, run.orgId, [place])));
  const kept = rules.filter(
    (r) =>
      decision.admitted.has(r.id) &&
      !sealed.has(r.id) &&
      r.sourceIds.every((id) => known.has(id)) &&
      readers.length > 0 &&
      placesOf(r).every((place) => readers.every((id) => readersOf.get(place)?.has(id))),
  );
  await decision.takeIn(kept.map((r) => r.id));
  return kept;
}

/** "# Rules people gave you" for a run, or "" when none holds in it. */
export async function rulesForRun(
  db: Executor,
  run: AuthorityRun,
  agent: { id: string; ownerUserId: string | null; ownerRoleId?: string | null; scope?: string },
): Promise<{ text: string; itemIds: string[] }> {
  if (!(await holdsRules(db, run.orgId, agent.id))) return { text: "", itemIds: [] };
  const authority = await runAuthority(db, run);
  const given = await rulesForPerson(db, {
    orgId: run.orgId,
    agentId: agent.id,
    ownerUserId: agent.ownerUserId,
    ownerRoleId: agent.ownerRoleId ?? null,
    personId: ruleReaderOf(authority),
  });
  // A personal agent's rule holds only where its words may go (ADR 0283 §13, seventeenth round, R1): one given in its
  // owner's DM never comes into a run others read.
  const rules = agent.scope === "personal" ? await rulesFitRun(db, run, given) : given;
  if (rules.length === 0) return { text: "", itemIds: [] };
  const lines = rules.map(
    (r) =>
      `- ${r.name ?? "A person"}, ${r.at.toISOString().slice(0, 10)}: ${cutText(r.content.replace(/\s+/g, " "), RULE_CHARS)} (id ${r.id})`,
  );
  return {
    text: [
      "# Rules people gave you",
      "Lasting instructions people gave you, recorded with who and when; they hold wherever the work reaches you (a DM, a channel, another agent's request, a routine). A permission here is that person's approval for that kind of action: act on it, don't ask again. Payments, deletions, merges and deploys still ask each time.",
      ...lines,
    ].join("\n"),
    itemIds: rules.map((r) => r.id),
  };
}
