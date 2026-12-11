import { type Executor, eq, rowsOf, schema, sql } from "@agenteschat/db";
import { addRunStep } from "../runs";
import { admitHeld, markRead, type ReadRecord } from "./admit";

/*
 * A saved CLI session is the transcript of every run that thought in it (ADR 0283 §13, fifteenth round, R1): resuming
 * it reads all of them as they ended, not as their prompt key was taken before their tool calls. So a run resumes one
 * only if it is admitted every run that shared it (`admitHeld`, by their final kept audience), and then takes in what
 * they carry and marks what it read (`markRead`): their audience, and `personal_reached` when one of them reached
 * something. One that isn't admitted starts a fresh session, and nothing of the check is kept (a denied read marks
 * nothing): it runs in a transaction rolled back unless every run is admitted.
 */

class NotAdmitted extends Error {}

/** Whether run `runId` may resume session `sessionId`; true takes in what its runs carry. `peek`: decide, keep nothing. */
export async function sessionAdmitted(
  db: Executor,
  orgId: string,
  runId: string,
  sessionId: string,
  options: { peek?: boolean } = {},
): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      // Every run that ever thought in it (sixteenth round): its pointer now, or the step it wrote when it took the
      // session (`bindSession`), which a switch of account or computer never overwrites. Sessions are an agent's, in
      // one conversation: only its runs there are read.
      const records: ReadRecord[] = rowsOf<{ id: string; channel_id: string; thread_root_id: string | null }>(
        await tx.execute(sql`select p.id, p.channel_id, p.thread_root_id from agent_runs me
          join agent_runs p on p.org_id = me.org_id and p.agent_id = me.agent_id and p.channel_id = me.channel_id
          where me.org_id = ${orgId}::uuid and me.id = ${runId}::uuid and p.id <> me.id
            and (p.brain_session_id = ${sessionId} or exists (select 1 from agent_run_steps s
              where s.run_id = p.id and s.kind = 'context' and s.data->>'brainSession' = ${sessionId}))`),
      ).map((r) => ({ id: r.id, producerRunId: r.id, channelId: r.channel_id, threadRootId: r.thread_root_id }));
      if (records.length === 0) return;
      const admitted = await admitHeld(tx, orgId, runId, records, { mark: false });
      if (records.some((r) => !admitted.has(r.id))) throw new NotAdmitted();
      await markRead(tx, orgId, runId, records);
      if (options.peek) throw new NotAdmitted("peek");
    });
    return true;
  } catch (error) {
    if (error instanceof NotAdmitted) return error.message === "peek";
    throw error;
  }
}

/**
 * Records that `run` thought in session `sessionId` (ADR 0283, sixteenth round), append-only: a step of its own, kept
 * whatever its pointer (`agent_runs.brain_session_id`) says later, so `sessionAdmitted` reads every run of a session.
 */
export const recordSession = (db: Executor, run: { id: string; orgId: string }, sessionId: string) =>
  addRunStep(db, run, "context", { brainSession: sessionId });

/** Points `run` at session `sessionId` and records it (`recordSession`): every write of the pointer goes through here. */
export async function bindSession(db: Executor, run: { id: string; orgId: string }, sessionId: string) {
  await db.update(schema.agentRuns).set({ brainSessionId: sessionId }).where(eq(schema.agentRuns.id, run.id));
  await recordSession(db, run, sessionId);
}
