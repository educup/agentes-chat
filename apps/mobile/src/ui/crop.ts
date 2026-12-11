/**
 * A line drawn as a picture of content (a Drive card's preview, a sheet's cell): cut at the edge of a box that hides
 * what overflows, mid-letter as a crop is, never with "…". Far wider than any box, so it never wraps: one line with
 * `ellipsizeMode="clip"` would not do, Android drops the whole words that don't fit instead. `align`: the side of the
 * box it stands on, and its words' alignment in its width (never the text's own direction's, which would set a
 * right-to-left line at the far end of that width). Pure (no React Native import), so it is unit-tested.
 */
export function cropLine(align: "l" | "c" | "r" = "l") {
  return align === "r"
    ? { width: 4000, alignSelf: "flex-end" as const, textAlign: "right" as const }
    : align === "c"
      ? { width: 4000, alignSelf: "center" as const, textAlign: "center" as const }
      : { width: 4000, alignSelf: "flex-start" as const, textAlign: "left" as const };
}
