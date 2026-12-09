/**
 * How much one import carries (the route refuses more) and applies per call. On its own, with nothing imported: the
 * export reads it when its module loads, and `imports.ts` and `exports.ts` import each other's parts.
 */
export const IMPORT_LIMITS = {
  agents: 200,
  skills: 300,
  channels: 300,
  routines: 1000,
  notes: 5000,
  bodyBytes: 32 * 1024 * 1024,
  /** Items one apply may create or update: a big import is applied in chunks of `pick`, in the plan's order. */
  perApply: 200,
};
