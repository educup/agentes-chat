/*
 * A run's steps as people read them (ADR 0283 §13): a run held to an audience keeps its own words (a tool's input, its
 * detail and command, a result, a narration, an error's message) for that audience's people. Anyone else, an admin
 * looking at the run included, gets each step's shape: its kind, tool, id and whether it failed.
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
  "reason",
  "code",
  "refusal",
];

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
      ...Object.fromEntries(Object.entries(step.data).filter(([key]) => HELD_STEP_KEEP.includes(key))),
      held: true,
    },
  }));
}
