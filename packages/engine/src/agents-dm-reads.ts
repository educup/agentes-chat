import { and, type Executor, eq, inArray, schema } from "@agenteschat/db";
import { feedingBrief, messageRoot, type RunAuthority, runAuthorityById } from "./authority";
import { isAgentOnlyDm } from "./dms";
import { routineCreatorOf } from "./requester";
import { isRoutineRoomKey } from "./routine-brief";

const { channels, messages } = schema;

/**
 * Whom a run in the agents' DM works for, as its reads there are keyed: the person behind it, else the creator of
 * the routine it runs for (`routine:<id>`: never their own person, so a routine's work and its creator's
 * consultations stay apart), else null (nobody).
 */
export const readerOf = (authority: RunAuthority): string | null => {
  if (authority.personId) return authority.personId;
  const creator = routineCreatorOf(authority);
  return creator ? `routine:${creator}` : null;
};

/** `readerOf` for the run that made a message (`messageRoot`). */
export async function readerOfMessage(db: Executor, orgId: string, messageId: string): Promise<string | null> {
  const root = await messageRoot(db, orgId, messageId);
  if (root.kind === "person") return root.personId;
  if (root.kind === "agent" || root.kind === "app") return null;
  const creator = (await feedingBrief(db, orgId, root))?.creatorUserId;
  return creator ? `routine:${creator}` : null;
}

/** `readerOf` by run id; null without a run. */
export const readerOfRun = async (db: Executor, orgId: string, runId: string | null | undefined) =>
  runId ? readerOf(await runAuthorityById(db, orgId, runId)) : null;

/** Summaries keep only their last 200 source ids (`summaries.ts`), so one this long may cover more than it names. */
const SUMMARY_SOURCES_KEPT = 200;

/**
 * What a run in the agents' DM may read of that DM (ADR 0053 §9). Every person's consultations between two agents
 * land in the one DM, so explicit reads there (search hits, memories, summaries, past steps, files) keep only what
 * was made for the same reader as the run (`readerOf`), as its history does (`forSamePerson` in `context.ts`); a null
 * reader matches only what nobody is behind. Null when `channelId` is not an agents' DM (a routine's room has its own
 * rule). `readerOfCaller` is asked only for an agents' DM.
 */
export async function agentsDmReads(
  db: Executor,
  orgId: string,
  channelId: string,
  readerOfCaller: () => Promise<string | null>,
  /**
   * The reading run. Held words need to fit where this run's answer is read (`admitHeld`, ADR 0283 §13), and where a
   * personal agent is one of the two, every message does (`messagesFitRun`, `producerFits`); without a run, none does.
   */
  readingRunId?: string | null,
) {
  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)));
  if (!channel || !isAgentOnlyDm(channel) || isRoutineRoomKey(channel.dmKey)) return null;
  const reader = await readerOfCaller().catch(() => null);
  // A personal agent on either side: every message must also fit the reading run's audience (ADR 0283 §13).
  const { dmHasPersonalAgent, messagesFitRun, producerFits, readersOfRun } = await import(
    "./personal-agents/consultation-audience"
  );
  const guarded = await dmHasPersonalAgent(db, orgId, channel.dmKey);
  // Held words in any agents' DM (ADR 0283 §13): read only by a run they fit (`decideHeld`). Decided here with no side
  // effect (eighteenth round, R5): the caller takes in, and marks, only what it then shows.
  const { decideHeld } = await import("./personal-agents/admit");
  const fitsAudience = async (ids: string[]) => {
    if (guarded) {
      const kept = await messagesFitRun(db, orgId, ids, readingRunId);
      if (!ids.every((id) => kept.has(id))) return false;
    }
    const rows = await db
      .select({ id: messages.id, audience: messages.audience, runId: messages.agentRunId })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), inArray(messages.id, ids)));
    const decision = await decideHeld(
      db,
      orgId,
      readingRunId ?? null,
      rows.map((r) => ({ id: r.id, messageId: r.id, audience: r.audience, producerRunId: r.runId })),
    );
    return ids.every((id) => decision.admitted.has(id));
  };
  let readers: Promise<string[]> | null = null;
  /** What a run made here (its tool calls, file versions) fits this run's audience, by the producer's own. */
  const runFits = async (runId: string) => {
    if (runId === readingRunId) return true;
    if (guarded) {
      if (!readingRunId) return false;
      readers ??= readersOfRun(db, orgId, readingRunId);
      if (!(await producerFits(db, orgId, runId, await readers))) return false;
    }
    return (await decideHeld(db, orgId, readingRunId ?? null, [{ id: runId, producerRunId: runId }])).admitted.has(
      runId,
    );
  };
  const people = new Map<string, Promise<string | null>>();
  const personOf = (messageId: string) => {
    let found = people.get(messageId);
    if (!found) {
      found = readerOfMessage(db, orgId, messageId);
      people.set(messageId, found);
    }
    return found;
  };
  const runs = new Map<string, Promise<string | null>>();
  const ofRun = async (runId: string) => {
    let found = runs.get(runId);
    if (!found) {
      found = readerOfRun(db, orgId, runId);
      runs.set(runId, found);
    }
    return (await found) === reader && (await runFits(runId));
  };
  /** Every message exists and was made for the same person; none at all proves nothing. */
  const ofMessages = async (ids: string[]) => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return false;
    const found = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), inArray(messages.id, unique)));
    if (found.length !== unique.length) return false;
    if (!(await Promise.all(unique.map(personOf))).every((p) => p === reader)) return false;
    return fitsAudience(unique);
  };
  /**
   * An item's sources: its messages by `ofMessages`, and a run it names (the run that learned or saved it, twenty-second
   * round) by `ofRun`; one that is neither keeps it out, as does an item that names none.
   */
  const ofSources = async (ids: string[]) => {
    const unique = [...new Set(ids)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (unique.length === 0 || unique.length !== new Set(ids).size) return false;
    const found = new Set(
      (
        await db
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.orgId, orgId), inArray(messages.id, unique)))
      ).map((m) => m.id),
    );
    const rest = unique.filter((id) => !found.has(id));
    const runRows = rest.length
      ? await db
          .select({ id: schema.agentRuns.id })
          .from(schema.agentRuns)
          .where(and(eq(schema.agentRuns.orgId, orgId), inArray(schema.agentRuns.id, rest)))
      : [];
    if (runRows.length !== rest.length) return false;
    if (found.size > 0 && !(await ofMessages([...found]))) return false;
    for (const r of runRows) if (!(await ofRun(r.id))) return false;
    return true;
  };
  return {
    channelId,
    ofMessages,
    /**
     * A memory or summary from this DM only when every message it came from was; one from elsewhere passes. A
     * summary that may cover more messages than it names (a period's, a capped thread's) never does.
     */
    item: (item: { kind: string; channelIds: string[]; sourceIds: string[] }) => {
      if (!item.channelIds.includes(channelId)) return Promise.resolve(true);
      if (
        item.kind === "period_summary" ||
        (item.kind === "thread_summary" && item.sourceIds.length >= SUMMARY_SOURCES_KEPT)
      )
        return Promise.resolve(false);
      return ofSources(item.sourceIds);
    },
    ofRun,
  };
}

export type AgentsDmReads = NonNullable<Awaited<ReturnType<typeof agentsDmReads>>>;
