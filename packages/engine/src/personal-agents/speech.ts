import type { SpeechEngine } from "@agenteschat/adapters";
import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { fileHasHeldProducer } from "./admit";

/**
 * The speech engines `at`'s audio may go to (ADR 0283 R3, twentieth round), the one door of every transcription a run
 * asks for (`read_artifact`, `review_media`, a task's or an email's files): a personal agent's run that reached
 * something private, or a file a reached run produced (held), is heard only by an engine on this very server
 * (`SpeechEngine.onThisServer`); a transcript kept already is read before this. `withheld`: engines left out for it.
 */
export async function speechEnginesFor(
  db: Executor,
  all: readonly SpeechEngine[],
  at: { orgId: string; runId?: string | null; fileId?: string | null },
): Promise<{ engines: SpeechEngine[]; withheld: number }> {
  if (all.length === 0 || !(await privateAudio(db, at))) return { engines: [...all], withheld: 0 };
  const engines = all.filter((e) => e.onThisServer === true);
  return { engines, withheld: all.length - engines.length };
}

/** Whether audio heard for `at` is private: its run reached something private, or its file is held. Fails closed. */
async function privateAudio(db: Executor, at: { orgId: string; runId?: string | null; fileId?: string | null }) {
  try {
    if (at.runId && /^[0-9a-f-]{36}$/i.test(at.runId)) {
      const [run] = rowsOf<{ reached: boolean | string }>(
        await db.execute(sql`select personal_reached as reached from agent_runs
          where org_id = ${at.orgId}::uuid and id = ${at.runId}::uuid`),
      );
      if (run?.reached === true || run?.reached === "t") return true;
    }
    return Boolean(at.fileId && (await fileHasHeldProducer(db, at.fileId)));
  } catch {
    return true;
  }
}

/** What the model is told when a run's audio can't go to this server's speech service (`speechEnginesFor`). */
export const PRIVATE_AUDIO_NOTE =
  "It is audio this run may not send to the speech service this server uses (it isn't on this server, and the run read something private). Tell the person exactly that: what it says written in a message would go through.";
