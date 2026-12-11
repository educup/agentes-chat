import type { PlanChoice } from "@agenteschat/client/lib/no-ai";
import { useEffect, useSyncExternalStore } from "react";
import type { ArrivalStep, PermissionKind } from "./logic";
import { noteArrivalStep } from "./marker";
import type { ArrivalMark } from "./marks";

/*
 * The welcome under way in this run of the app: its sheets in order, the one in front, and what its sheets share (the
 * plan the person picked on the AI sheet, the questions still to ask). The coordinator (`useArrival`) starts it and
 * opens each sheet; a sheet says it is gone as it unmounts (`useStepGone`), whichever way it was closed.
 */

export interface ArrivalRun {
  userId: string;
  orgId: string;
  /** "arrival": someone who just came in; "paid": a plan that turned on later (ADR 0079), its two sheets only. */
  kind: "arrival" | "paid";
  /** How the person came in (an arrival's), null for a plan turned on. */
  mark: ArrivalMark | null;
  steps: ArrivalStep[];
  /** The sheet in front or next. */
  at: number;
  /** The sheet at `at` is on screen. */
  open: boolean;
  /** The plan the AI sheet sent the person to connect: the photo names it once the team thinks. */
  picked: PlanChoice | null;
  /** The system's questions the permissions sheet asks, read as the welcome started. */
  permissions: PermissionKind[];
}

let run: ArrivalRun | null = null;
/** What a sheet asked to happen once it is gone (Connect an AI, the invite screen). */
let after: (() => void) | null = null;
/** A plan turned on in this workspace: the coordinator opens its two sheets (`askPaid`). */
let paid: string | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};

const set = (next: ArrivalRun | null) => {
  run = next;
  emit();
};

export const currentRun = (): ArrivalRun | null => run;

export function startRun(next: Omit<ArrivalRun, "at" | "open" | "picked">): void {
  after = null;
  set({ ...next, at: 0, open: false, picked: null });
}

/** The sheet at `at` was opened. */
export function markOpen(): void {
  if (run && !run.open) set({ ...run, open: true });
}

/**
 * A sheet of the welcome left the screen: an arrival's mark keeps it as seen, what the sheet asked for runs, and the
 * next sheet comes once the screen in front leaves room for it. A sheet not in front says nothing.
 */
function stepGone(step: ArrivalStep): void {
  if (!run?.open || run.steps[run.at] !== step) return;
  if (run.kind === "arrival") noteArrivalStep(run.userId, run.orgId, step);
  const then = after;
  after = null;
  set({ ...run, at: run.at + 1, open: false });
  then?.();
}

/** The welcome stops here (another workspace opened, the person signed out): nothing more opens. */
export function stopRun(): void {
  after = null;
  if (run) set(null);
}

/** The plan the AI sheet sent the person to. */
export function pickPlan(choice: PlanChoice): void {
  if (run) set({ ...run, picked: choice });
}

/** Runs once the sheet in front is gone (a pushed screen opened from a sheet goes under it otherwise). */
export function leaveWith(then: () => void): void {
  after = then;
}

/** A plan turned on in `orgId` since this phone last looked (`usePlanTurnedOn`). */
export function askPaid(orgId: string): void {
  paid = orgId;
  emit();
}

/** The workspace whose plan turned on, until the coordinator takes it (`takePaid`). */
export const usePaidAsk = (): string | null => useSyncExternalStore(subscribe, () => paid);

export function takePaid(): void {
  if (paid === null) return;
  paid = null;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const useRun = (): ArrivalRun | null => useSyncExternalStore(subscribe, () => run);

/** How many of each sheet are mounted: a remount in the same pass (a development double render) is not a leaving. */
const mounted = new Map<ArrivalStep, number>();

/** A sheet of the welcome tells the run it is gone as it unmounts, however it was closed. */
export function useStepGone(step: ArrivalStep): void {
  useEffect(() => {
    mounted.set(step, (mounted.get(step) ?? 0) + 1);
    return () => {
      mounted.set(step, (mounted.get(step) ?? 1) - 1);
      setTimeout(() => {
        if ((mounted.get(step) ?? 0) === 0) stepGone(step);
      }, 0);
    };
  }, [step]);
}
