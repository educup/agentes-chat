/**
 * Words too long for their one line, cut after the last whole word that fits, "…" right after it: `lines` are the
 * lines the words wrap to at the room less an "…" (as laid out), so the first one and its "…" fit the room. The
 * system's own cut ends mid-word ("login has been a…") or after a space ("login has been …"). Null when they fit (one
 * line) or when the first line holds nothing to keep. Pure (no React Native import), so it is unit-tested.
 */
export function wordCut(lines: readonly string[]): string | null {
  if (lines.length < 2) return null;
  const kept = (lines[0] ?? "").replace(/[\s,;:.\-–—]+$/u, "");
  return kept ? `${kept}…` : null;
}
