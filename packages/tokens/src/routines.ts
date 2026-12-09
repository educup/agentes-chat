/** The longest text a routine runs, in characters: the routes, the engine, the agents' tools and the apps' fields. */
export const ROUTINE_PROMPT_MAX = 50_000;

/** The limits of an in-chat trigger (ADR 0284): the routes, the engine, the agents' tools and the apps' fields. */
export const CHAT_LIMITS = {
  /** Channels one trigger watches. */
  channels: 20,
  /** Routines watching one channel. */
  perChannel: 10,
  /** Watches (a routine and a channel) in a workspace. */
  perWorkspace: 200,
  /** Runs a chat trigger starts in an hour; past it, events wait in the next run, which starts when the hour allows. */
  runsPerHour: 60,
  /** A regular expression's length. */
  regexChars: 200,
  /** The text a regular expression runs over. */
  regexInput: 4_000,
  /** Events one run keeps (the newest); older ones are only counted. */
  eventsPerRun: 10,
  /** Words, people, handles, roles and emojis per list. */
  entries: 20,
  /** One word's length. */
  wordChars: 100,
} as const;

/** Why a regular expression is refused (`too_long`, `invalid`, `unsafe`), or null when it may be used. */
export type RegexRefusal = "too_long" | "invalid" | "unsafe";

/**
 * The editor checks syntax and the chat trigger's supported regex subset (ADR 0284). Nested repeats and repeat counts
 * above 100 can make a large matching program. Lookarounds and backreferences are outside the supported grammar.
 * The server also validates the RE2 program before saving or matching.
 */
export function regexRefusal(source: string): RegexRefusal | null {
  if (source.length > CHAT_LIMITS.regexChars) return "too_long";
  try {
    new RegExp(source, "i");
  } catch {
    return "invalid";
  }
  /** Each open group: whether something inside it repeats. */
  const stack: { repeats: boolean }[] = [{ repeats: false }];
  /** A repeat starting at `i`: its length and whether it repeats (`?` and `{0,1}`/`{1}` don't). */
  const quantifierAt = (i: number): { len: number; repeats: boolean; tooLarge?: boolean } | null => {
    const c = source[i];
    if (c === "*" || c === "+") return { len: source[i + 1] === "?" || source[i + 1] === "+" ? 2 : 1, repeats: true };
    if (c === "?") return { len: source[i + 1] === "?" ? 2 : 1, repeats: false };
    if (c !== "{") return null;
    const m = /^\{(\d+)(,(\d*))?\}\??/.exec(source.slice(i));
    if (!m) return null;
    const max = m[2] === undefined ? Number(m[1]) : m[3] === "" ? Number.POSITIVE_INFINITY : Number(m[3]);
    return { len: m[0].length, repeats: max > 1, tooLarge: Number(m[1]) > 100 || (Number.isFinite(max) && max > 100) };
  };
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") {
      const next = source[i + 1] ?? "";
      if (/[1-9]/.test(next) || next === "k") return "unsafe";
      i += 2;
    } else if (c === "[") {
      i++;
      if (source[i] === "^") i++;
      while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "(") {
      if (["(?=", "(?!", "(?<=", "(?<!"].some((prefix) => source.startsWith(prefix, i))) return "unsafe";
      stack.push({ repeats: false });
      i++;
      continue;
    } else if (c === ")") {
      const group = stack.length > 1 ? (stack.pop() as { repeats: boolean }) : { repeats: false };
      i++;
      const q = quantifierAt(i);
      if (q?.tooLarge || (q?.repeats && group.repeats)) return "unsafe";
      const parent = stack[stack.length - 1] as { repeats: boolean };
      parent.repeats ||= group.repeats || Boolean(q?.repeats);
      if (q) i += q.len;
      continue;
    } else {
      i++;
    }
    // After an atom (a character, an escape, a class): its repeat marks the group it is in.
    const q = quantifierAt(i);
    if (q) {
      if (q.tooLarge) return "unsafe";
      if (q.repeats) (stack[stack.length - 1] as { repeats: boolean }).repeats = true;
      i += q.len;
    }
  }
  return null;
}
