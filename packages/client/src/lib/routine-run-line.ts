import type { TFunction } from "i18next";
import type { RoutineRun } from "../api/types";
import { keepWhole } from "./format";
import { type WorkTone, workDuration } from "./long-work";
import { isRunAtWork, runMessageLink, runOutcome } from "./routine-view";

/**
 * A routine run an agent started from a conversation (`run_routine_now`), as its reply carries it
 * (`meta.routineRuns`). The routine works in its own room (ADR 0053 §4), so the card under that reply is all the
 * conversation sees of it until it reports: the same card as the agent's own long work (ADR 0121), on web and phone.
 */
export interface RoutineRunRef {
  routineId: string;
  runId: string;
}

export function routineRunsOf(meta: Record<string, unknown> | null | undefined): RoutineRunRef[] {
  const list = Array.isArray(meta?.routineRuns) ? (meta.routineRuns as unknown[]) : [];
  return list.flatMap((x) => {
    const r = x as Partial<RoutineRunRef> | null;
    return typeof r?.routineId === "string" && typeof r.runId === "string"
      ? [{ routineId: r.routineId, runId: r.runId }]
      : [];
  });
}

/** The run's card in words: its state as the badge, then why it ended this way (if it says more) and its time. */
export interface RoutineRunLineView {
  tone: WorkTone;
  /** The badge ("working", "done", "in line", "Waiting for your approval", "Didn't run"…). */
  state: string;
  /** After the badge, in order: why ("Nothing new, stayed quiet", "Stopped: the routine was paused") and its time. */
  facts: string[];
  /** "See the result": the agent's message with what it found. */
  result: { channelId: string; threadId: string | null; messageId: string } | null;
  /** Still at work (in line, working or waiting): Stop applies, for who manages the routine. */
  atWork: boolean;
}

type Say = (key: string, options?: Record<string, unknown>) => string;

export function routineRunLine(
  t: TFunction,
  run: RoutineRun,
  now: number,
  nameOf: (userId: string) => string | null = () => null,
): RoutineRunLineView {
  const say = t as unknown as Say;
  const outcome = runOutcome(run, nameOf);
  const fallback = outcome.fallback ? say(outcome.fallback) : undefined;
  const words = say(outcome.key, { ...outcome.values, ...(fallback ? { defaultValue: fallback } : {}) });
  // Why, only when it says more than its status's own words ("Didn't work" under "didn't finish" doesn't).
  const why = words === say(`routines.outcome.${run.status}`) ? [] : [words];
  // From when it was asked for to its end (or now).
  const took = keepWhole(workDuration(t, (run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.at)));
  const line = (tone: WorkTone, state: string, facts: string[]): RoutineRunLineView => ({
    tone,
    state,
    facts,
    result: run.status === "reported" ? runMessageLink(run) : null,
    atWork: isRunAtWork(run.status),
  });
  switch (run.status) {
    case "queued":
      return line("queued", say("work.handed.queued"), []);
    case "running":
      return line("working", say("work.handed.working"), [took]);
    case "waiting":
      // What it waits on is the badge itself: an approval, the computer, the plan or the budget.
      return line("waiting", words, [took]);
    case "reported":
      return line("done", say("work.handed.ready"), [took]);
    case "silent":
      return line("done", say("work.handed.ready"), [words, took]);
    case "failed":
      return line("failed", say("work.handed.failed"), why);
    case "canceled":
      // Stopped by a person says only its time (the badge says the rest); stopped by a change to the routine, why.
      return line("stopped", say("work.handed.stopped"), run.code === "stopped" ? [took] : [...why, took]);
    default:
      // Replaced, too late or never started: what happened is the badge, why after it when the code says more.
      return line("stopped", say(`routines.outcome.${run.status}`), why);
  }
}
