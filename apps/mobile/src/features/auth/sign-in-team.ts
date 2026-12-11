/** The team on the sign-in's sky at full size: the first screen's (`cover`) and the steps'. */
const FULL = {
  cover: { lead: 112, side: 48, gap: 16, pair: 8 },
  step: { lead: 96, side: 44, gap: 12, pair: 8 },
} as const;

/** The screen's margin on each side: the team never reaches the edges. */
const MARGIN = 16;
/** Sizes stay on a grid of 4, so the agents' pixels stay even. */
const GRID = 4;

/**
 * The team's sizes on a screen this wide: the middle agent (`lead`), the four beside it (`side`), the space between the
 * middle one and each pair (`gap`) and inside a pair (`pair`). Full size where it fits; on a narrower screen all of it
 * shrinks by the same factor, never past a quarter of its size.
 */
export function signInTeamSizes(width: number, cover: boolean) {
  const full = cover ? FULL.cover : FULL.step;
  const need = full.lead + 4 * full.side + 2 * full.gap + 2 * full.pair;
  const k = Math.max(0.25, Math.min(1, (width - 2 * MARGIN) / need));
  const grid = (n: number) => Math.max(GRID, Math.floor((n * k) / GRID) * GRID);
  return { lead: grid(full.lead), side: grid(full.side), gap: grid(full.gap), pair: grid(full.pair) };
}
