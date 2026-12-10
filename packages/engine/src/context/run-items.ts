import { and, type Executor, eq, inArray, rowsOf, schema, sql } from "@agenteschat/db";
import { isAgentOnlyDm } from "../dms";
import { decideHeldItems, type HeldDecision, type HeldItem } from "../personal-agents/admit";

/**
 * Of these memory items, those a personal agent's run `runId` may be given by where they came from (ADR 0283 §13,
 * twenty-fifth round, R1): every conversation one names (`channelIds`) and every conversation a source message of it
 * was written in is read by everyone the run answers (its stored audience, `readersOfRun`), as its rules are
 * (`rulesFitRun`). A fact kept "everywhere" from a private channel, or from someone's DM, comes into a run whose
 * answer others read only where they all read where it was said. Any other run (a workspace agent's, none) gets them
 * all: its reads are bounded by channel (`injectableChannels`).
 */
export async function itemsFitRun(
  db: Executor,
  orgId: string,
  runId: string | null,
  items: readonly Pick<HeldItem, "id" | "sourceIds" | "channelIds">[],
): Promise<Set<string>> {
  const all = new Set(items.map((i) => i.id));
  if (!runId || !/^[0-9a-f-]{36}$/i.test(runId) || items.length === 0) return all;
  const [run] = await db
    .select({ scope: schema.agents.scope })
    .from(schema.agentRuns)
    .innerJoin(schema.agents, eq(schema.agents.id, schema.agentRuns.agentId))
    .where(and(eq(schema.agentRuns.orgId, orgId), eq(schema.agentRuns.id, runId)));
  if (run?.scope !== "personal") return all;
  const sources = [...new Set(items.flatMap((i) => i.sourceIds))].filter((s) => /^[0-9a-f-]{36}$/i.test(s));
  const placed = sources.length
    ? await db
        .select({ id: schema.messages.id, channelId: schema.messages.channelId })
        .from(schema.messages)
        .where(and(eq(schema.messages.orgId, orgId), inArray(schema.messages.id, sources)))
    : [];
  const placeOf = new Map(placed.map((m) => [m.id, m.channelId]));
  // A room no person reads (an agents' DM, a routine's) is placed as `run_conversation` places the run that learned
  // there (twenty-seventh round): a routine's room by where its report goes; an agents' DM by that run, whose kept
  // audience `decideHeldItems` checks. An item from such a room with no run among its sources can't be placed: refused.
  const named = [
    ...new Set(items.flatMap((i) => [...i.channelIds, ...i.sourceIds.flatMap((id) => placeOf.get(id) ?? [])])),
  ].filter((c) => /^[0-9a-f-]{36}$/i.test(c));
  const rooms = new Set(
    named.length
      ? (
          await db
            .select({ id: schema.channels.id, kind: schema.channels.kind, dmKey: schema.channels.dmKey })
            .from(schema.channels)
            .where(and(eq(schema.channels.orgId, orgId), inArray(schema.channels.id, named)))
        )
          .filter((c) => isAgentOnlyDm(c))
          .map((c) => c.id)
      : [],
  );
  const runIds = sources.filter((id) => !placeOf.has(id));
  const conversationOf = new Map<string, { channelId: string | null; agentsDm: boolean }>();
  if (rooms.size > 0 && runIds.length > 0)
    for (const r of rowsOf<{ id: string; channel_id: string | null; in_agents_dm: boolean | string | null }>(
      await db.execute(sql`select r.id, (run_conversation(r.id)).channel_id, (run_conversation(r.id)).in_agents_dm
        from ${schema.agentRuns} r where r.org_id = ${orgId}::uuid and r.id = any(${`{${runIds.join(",")}}`}::uuid[])`),
    ))
      conversationOf.set(r.id, {
        channelId: r.channel_id,
        agentsDm: r.in_agents_dm === true || r.in_agents_dm === "t" || r.in_agents_dm === null,
      });
  /** Where an item was said, its rooms placed by the runs that learned there; null when one can't be placed. */
  const placesOf = (i: Pick<HeldItem, "sourceIds" | "channelIds">): string[] | null => {
    const raw = [...new Set([...i.channelIds, ...i.sourceIds.flatMap((id) => placeOf.get(id) ?? [])])];
    if (!raw.some((c) => rooms.has(c))) return raw;
    const runs = i.sourceIds.filter((id) => conversationOf.has(id));
    if (runs.length === 0) return null;
    const out = raw.filter((c) => !rooms.has(c));
    for (const id of runs) {
      const at = conversationOf.get(id);
      if (at?.channelId && !at.agentsDm && !rooms.has(at.channelId)) out.push(at.channelId);
    }
    return [...new Set(out)];
  };
  const places = [...new Set(items.flatMap((i) => placesOf(i) ?? []))].filter((c) => /^[0-9a-f-]{36}$/i.test(c));

  if (places.length === 0) return new Set(items.filter((i) => placesOf(i) !== null).map((i) => i.id));
  const { readersOfRun } = await import("../personal-agents/consultation-audience");
  const readers = await readersOfRun(db, orgId, runId);
  // Who may read each place now or by joining it (`audienceOfAnchors`): a place every reader of the run is among is
  // one they all read.
  const { audienceOfAnchors } = await import("../personal-agents/reach");
  const read = new Set<string>();
  for (const place of places) {
    const may = new Set(await audienceOfAnchors(db, orgId, [place]));
    if (readers.every((id) => may.has(id))) read.add(place);
  }
  // A run that answers nobody reads nothing from elsewhere: `every` over none would admit them all.
  return new Set(
    items
      .filter((i) => {
        const placed = placesOf(i);
        if (placed === null) return false;
        const at = placed.filter((c) => /^[0-9a-f-]{36}$/i.test(c));
        return at.length === 0 || (readers.length > 0 && at.every((c) => read.has(c)));
      })
      .map((i) => i.id),
  );
}

/** `decideHeldItems` for a run, of only the items it may be given by where they came from (`itemsFitRun`). */
export async function decideRunItems(
  db: Executor,
  orgId: string,
  runId: string | null,
  items: readonly HeldItem[],
): Promise<HeldDecision> {
  const fit = await itemsFitRun(db, orgId, runId, items);
  return decideHeldItems(
    db,
    orgId,
    runId,
    items.filter((i) => fit.has(i.id)),
  );
}

/** `admitHeldItems` for a run, of only the items it may be given by where they came from (`itemsFitRun`). */
export async function admitRunItems(
  db: Executor,
  orgId: string,
  runId: string | null,
  items: readonly HeldItem[],
  options: { mark?: boolean } = {},
): Promise<Set<string>> {
  const decision = await decideRunItems(db, orgId, runId, items);
  await decision.takeIn(decision.admitted, options);
  return decision.admitted;
}
