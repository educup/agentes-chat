import { type Executor, rowsOf, sql } from "@agenteschat/db";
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
      const records: ReadRecord[] = rowsOf<{ id: string; channel_id: string; thread_root_id: string | null }>(
        await tx.execute(sql`select id, channel_id, thread_root_id from agent_runs
          where org_id = ${orgId}::uuid and brain_session_id = ${sessionId} and id <> ${runId}::uuid`),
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
