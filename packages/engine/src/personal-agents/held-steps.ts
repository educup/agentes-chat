import { runErrorDetail } from "../runs";

/*
 * A run's steps as people read them (ADR 0283 §13): a run held to an audience keeps its own words (a tool's input, its
 * detail and command, a result, a narration, an error's message) for that audience's people. Anyone else gets each
 * step's shape: its kind, tool, id, whether it failed, and a failure's typed code, never a provider's or a tool's words.
 */

/** What a held run's step keeps for a reader outside its audience. */
const HELD_STEP_KEEP: readonly string[] = [
  "toolUseId",
  "name",
  "isError",
  "builtIn",
  "connector",
  "service",
  "serviceIcon",
  "personal",
];
/** Kept only as a typed code (`a_code`, `personal_agent.tool_refused`). */
const HELD_STEP_CODES: readonly string[] = ["reason", "code", "refusal"];
const TYPED_CODE = /^[a-z][a-z0-9_]{0,63}(\.[a-z][a-z0-9_]{0,63})?$/;

/**
 * A held run's failure for someone outside its audience: its typed code alone (`runErrorDetail`'s, a code the apps word),
 * never the words that came with it, nor a string that merely looks like a code.
 */
export function heldFailure(error: string | null): string | null {
  if (!error) return null;
  return runErrorDetail(error)?.errorCode ?? "error";
}

/** `steps` as `viewerId` reads them, for a run held to `audience` (none: held to nobody, every word shown). */
export function heldStepsFor<T extends { data: Record<string, unknown> }>(
  steps: readonly T[],
  audience: readonly string[] | null,
  viewerId: string,
): T[] {
  if (!audience || audience.includes(viewerId)) return [...steps];
  return steps.map((step) => ({
    ...step,
    data: {
      ...Object.fromEntries(
        Object.entries(step.data).filter(
          ([key, value]) =>
            HELD_STEP_KEEP.includes(key) ||
            (HELD_STEP_CODES.includes(key) && typeof value === "string" && TYPED_CODE.test(value)),
        ),
      ),
      held: true,
    },
  }));
}
