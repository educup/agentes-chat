import type { SpeechEngine } from "@agenteschat/adapters";
import { type Database, type Executor, rowsOf, sql } from "@agenteschat/db";
import { fileHasHeldProducer } from "./admit";
import { fileHeldLocked } from "./files";

/**
 * The speech engines `at`'s audio may go to (ADR 0283 R3, twentieth round), the one door of every transcription a run
 * asks for (`read_artifact`, `review_media`, a task's or an email's files): a personal agent's run that reached
 * something private, or a file a reached run produced (held), is heard only by an engine on this very server
 * (`SpeechEngine.onThisServer`); a transcript kept already is read before this. `withheld`: engines left out for it.
 */
export async function speechEnginesFor(
  db: Database,
  all: readonly SpeechEngine[],
  at: { orgId: string; runId?: string | null; fileId?: string | null },
): Promise<{ engines: SpeechEngine[]; withheld: number }> {
  if (all.length === 0) return { engines: [], withheld: 0 };
  if (!(await privateAudio(db, at))) {
    // Decided again at each request to an outside engine, a fallback's included (twenty-second round): the audio
    // may have become private since the engines were picked (a recording's stretches read after, a first engine slow).
    return { engines: all.map((e) => (e.onThisServer === true ? e : dispatchedChecked(db, e, at))), withheld: 0 };
  }
  const engines = all.filter((e) => e.onThisServer === true);
  return { engines, withheld: all.length - engines.length };
}

/** Audio sent to an outside engine once private (`speechEnginesFor`): nothing was sent. */
export class PrivateAudioError extends Error {
  constructor() {
    super("this audio became private, so it isn't sent to a speech service outside this server");
    this.name = "PrivateAudioError";
  }
}

/**
 * `engine`, an outside one, whose every request is decided at its dispatch (ADR 0283 R3/R6, twenty-second round): under
 * share locks on the run's row and the file's (and its producers'), held through the request, the audio is still not
 * private; else `PrivateAudioError` and nothing is sent.
 */
function dispatchedChecked(
  db: Database,
  engine: SpeechEngine,
  at: { orgId: string; runId?: string | null; fileId?: string | null },
): SpeechEngine {
  return {
    ...engine,
    file: (input) =>
      db.transaction(async (tx) => {
        if (await privateAudio(tx, at, true)) throw new PrivateAudioError();
        return engine.file(input);
      }),
  };
}

/** Whether audio heard for `at` is private: its run reached something private, or its file is held. Fails closed. */
async function privateAudio(
  db: Executor,
  at: { orgId: string; runId?: string | null; fileId?: string | null },
  /** Read under share locks, in the caller's transaction (`dispatchedChecked`). */
  locked = false,
) {
  try {
    if (at.runId && /^[0-9a-f-]{36}$/i.test(at.runId)) {
      const [run] = rowsOf<{ reached: boolean | string }>(
        await db.execute(sql`select personal_reached as reached from agent_runs
          where org_id = ${at.orgId}::uuid and id = ${at.runId}::uuid ${locked ? sql`for share` : sql``}`),
      );
      if (run?.reached === true || run?.reached === "t") return true;
    }
    if (!at.fileId) return false;
    return locked ? await fileHeldLocked(db, at.fileId) : await fileHasHeldProducer(db, at.fileId);
  } catch {
    return true;
  }
}

/** What the model is told when a run's audio can't go to this server's speech service (`speechEnginesFor`). */
export const PRIVATE_AUDIO_NOTE =
  "It is audio this run may not send to the speech service this server uses (it isn't on this server, and the run read something private). Tell the person exactly that: what it says written in a message would go through.";
