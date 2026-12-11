import { File, Paths } from "expo-file-system";
import { useGlobalSearchParams, usePathname } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useLaunched } from "@/features/launch/launched";
import { logPerf } from "@/lib/perf-bench";

/** One moment of a scripted walk: what is done, and how long it rests before the next. */
export interface TourStep {
  name: string;
  ms: number;
  run?: () => void;
  /**
   * Only readies the next step (a sheet closing before another opens): not said, so the script takes no picture of it,
   * and a slow picture of it can't make the script miss the next step.
   */
  quiet?: boolean;
  /**
   * It changes the route (a page pushed, the same one with other params, a sheet up, back): the walk waits for the new
   * route to be in place before it waits for the quiet. On the CI's emulator a screen's render is cut into slices that
   * let frames through, so the thread looked quiet while the next screen wasn't there yet, and its picture was the
   * screen before.
   */
  moves?: boolean;
}

/**
 * The step just done, also in a file of the app's own (`Documents/preview-step.txt`): the Simulator's log reaches the
 * script that takes the pictures seconds late, the file at once (`xcrun simctl get_app_container`). Returns the line
 * written, which that script writes back once the step's picture is taken (`whenShot`).
 */
export function noteStep(name: string): string {
  logPerf("previewStep", name);
  const line = `${Date.now()} ${name}`;
  try {
    new File(Paths.document, "preview-step.txt").write(`${line}\n`);
  } catch {
    // The log line is still there.
  }
  return line;
}

/**
 * Whether the script that takes the pictures answers each one (`Documents/preview-wait`, written before the launch):
 * on the CI's Simulator a picture took 20 to 60 s, and a walk that went on without it lost most of its steps.
 */
function picturesAnswered(): boolean {
  try {
    return new File(Paths.document, "preview-wait").exists;
  } catch {
    return false;
  }
}

/** Past this the walk goes on without the picture's answer: one took four minutes on a Simulator just booted. */
const SHOT_MAX_MS = 300000;

/** Calls `done` once the script has written `line` back (`Documents/preview-shot.txt`) or `SHOT_MAX_MS` have passed. */
function whenShot(line: string, done: () => void): () => void {
  const start = Date.now();
  const file = new File(Paths.document, "preview-shot.txt");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    let answer = "";
    try {
      answer = file.exists ? file.textSync().trim() : "";
    } catch {
      // Read again on the next check.
    }
    if (answer === line || Date.now() - start > SHOT_MAX_MS) done();
    else timer = setTimeout(check, 200);
  };
  check();
  return () => clearTimeout(timer);
}

/**
 * A screen that broke while drawing, in a measuring build: its words and stack in the log and in a file of the app's
 * own (`Documents/preview-error.txt`), which the script that takes the pictures keeps beside them.
 */
export function noteError(error: unknown) {
  const words = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  logPerf("screenError", words);
  try {
    new File(Paths.document, "preview-error.txt").write(words);
  } catch {
    // The log line is still there.
  }
}

/**
 * A JS thread with nothing left to draw: `windowMs` with no frame later than `stallMs` after the one before. Idle on
 * the CI's emulator it still draws a frame every 30 to 70 ms; a screen being built stalls it for a second or more.
 */
const QUIET = { windowMs: 700, stallMs: 200 } as const;
/** Then a moment for what draws off the JS thread (Skia's first frames on a cold emulator) before the step is said. */
const SETTLE_MS = 1500;
/** Past this a step is said anyway: a screen that never goes quiet still gets its picture. */
const QUIET_MAX_MS = 6000;

/** Past this the walk stops waiting for a route to change: a step that didn't move still goes on. */
const MOVE_MAX_MS = 10000;

/** Calls `done` once `moved()` holds (checked each frame) or `MOVE_MAX_MS` have passed. Returns a stop. */
function whenMoved(moved: () => boolean, done: () => void): () => void {
  const start = Date.now();
  let frame = 0;
  const tick = () => {
    if (moved() || Date.now() - start > MOVE_MAX_MS) done();
    else frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(frame);
}

/** Calls `done` once the JS thread has gone quiet (`QUIET`) and what draws off it has had `SETTLE_MS`. Returns a stop. */
function whenQuiet(done: () => void): () => void {
  const start = Date.now();
  let since = 0;
  let last = 0;
  let frame = 0;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const tick = (now: number) => {
    if (!since || now - last > QUIET.stallMs) since = now;
    last = now;
    if (now - since >= QUIET.windowMs || Date.now() - start > QUIET_MAX_MS) settle = setTimeout(done, SETTLE_MS);
    else frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(settle);
  };
}

/**
 * Measuring builds only: walks `steps` once the launch splash has left (`useLaunched`), saying each in the device log
 * once done and drawn (`[perf] previewStep "<name>"`, after `whenMoved` for a step that `moves`, then `whenQuiet`): the
 * script that takes the pictures waits for it, lets the screen settle and takes one (on the Simulator it answers, and
 * the walk waits for that: `whenShot`). `from` is the wait before the
 * first step, and each next one waits its `ms` from the one before as it was said: on a cold emulator the JS thread
 * stalled for seconds, and steps timed from the screen's mount came all at once, each picture a step behind. Returns
 * the step in view, for the note on the screen.
 */
export function useTour(steps: readonly TourStep[], from = 1800): string {
  const [step, setStep] = useState("start");
  const launched = useLaunched();
  // The route as committed, its params too (the same step pushed again with `?custom=1`): an effect runs only once
  // the render that moved it is in place.
  const path = usePathname();
  const params = useGlobalSearchParams();
  const here = `${path} ${JSON.stringify(params)}`;
  const route = useRef(here);
  useEffect(() => {
    route.current = here;
  }, [here]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one walk per screen, once it is in view
  useEffect(() => {
    if (!launched) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopQuiet: (() => void) | undefined;
    const answered = picturesAnswered();
    const walk = (at: number, wait: number) => {
      const next = steps[at];
      if (!next) return;
      timer = setTimeout(() => {
        const from = route.current;
        next.run?.();
        setStep(next.name);
        const quiet = () => {
          stopQuiet = whenQuiet(() => {
            const on = () => walk(at + 1, next.ms);
            if (next.quiet) on();
            // Timed from the picture's answer where there is one: each step still gets its `ms` on screen before it.
            else if (answered) stopQuiet = whenShot(noteStep(next.name), on);
            else {
              noteStep(next.name);
              on();
            }
          });
        };
        if (next.moves) stopQuiet = whenMoved(() => route.current !== from, quiet);
        else quiet();
      }, wait);
    };
    walk(0, from);
    return () => {
      clearTimeout(timer);
      stopQuiet?.();
    };
  }, [launched]);
  return step;
}
