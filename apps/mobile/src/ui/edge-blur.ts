/**
 * The soft edge where a conversation passes under the floating bar and under the field (`EdgeBlur`): a blur that grows
 * toward the screen's edge, under a wash of the page's color. Pure (no React Native import), so it is unit-tested.
 *
 * iOS draws no variable blur a view can ask for, and a blur under a gradient mask loses its effect, so the band is cut
 * into thin strips, each blurring a step more than the one after it, from one too faint to show where it stops. Steps
 * that small never read as a line, and each strip runs a hair into the next one, so no seam between them stays sharp.
 * One blur over each point: the cost of a single blurred band, never of layers stacked on each other.
 */

export type Edge = "top" | "bottom";

export interface EdgeStrip {
  /** Where it starts, as a share of the band from its edge (0: the edge). */
  near: number;
  /** Where it ends, a hair into the next strip (`STRIP_OVERLAP`), at most the band's far end. */
  far: number;
  /** Its blur (expo-blur's 0 to 100). */
  intensity: number;
}

const STRIPS = 12;
/** At the band's far end: so little blur that where it stops can't be seen. */
const FAINTEST = 0.4;
/** On the edge, under the wash. */
const STRONGEST = 24;
/** How far a strip runs into the next one, as a share of the band. */
export const STRIP_OVERLAP = 0.01;

/**
 * From the edge to the far end: the blur shrinks by the same ratio at every strip (about 1.4), so the step from one
 * strip to the next stays as small where the blur is faint as where it is strong.
 */
export const EDGE_STRIPS: readonly EdgeStrip[] = Array.from({ length: STRIPS }, (_, k) => ({
  near: k / STRIPS,
  far: Math.min(1, (k + 1) / STRIPS + STRIP_OVERLAP),
  intensity: FAINTEST * (STRONGEST / FAINTEST) ** (1 - (k + 0.5) / STRIPS),
}));

/**
 * The page's color over the blur, at `edgeAlpha` on the edge, still strong at `hold` (a share of the band: the status
 * bar at the top, the field's foot at the bottom) and gone at the band's far end, so what passes under a bar's items
 * reads as color only and the conversation comes back clear past it. `locations` run from the band's top down, as the
 * gradient draws them, whichever its edge.
 */
export function edgeWash(
  edge: Edge,
  hold: number,
  edgeAlpha = 0.92,
): { alphas: [number, number, number]; locations: [number, number, number] } {
  const at = Math.min(0.9, Math.max(0, hold));
  const held = edgeAlpha * 0.86;
  return edge === "top"
    ? { alphas: [edgeAlpha, held, 0], locations: [0, at, 1] }
    : { alphas: [0, held, edgeAlpha], locations: [0, 1 - at, 1] };
}
