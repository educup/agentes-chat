/** A pair's faces: each this share of the box, the second over the first. */
export const PAIR = 0.66;

/** Where a group's faces sit in its box (`GroupFace`). Pure, so its numbers are tested. */
export interface GroupCells {
  /** A face's side. */
  cell: number;
  /** Where each face sits (left, top), in order. */
  at: [number, number][];
  /** The ring around the face drawn over another (a pair's second), in what the box stands on; 0 for none. */
  ring: number;
}

/**
 * The cells of a group's face of `count` (its faces and its "+N") in a box of `size`: one fills it; two overlap, each
 * two thirds of the box, the first at its top-left and the second over it at its bottom-right, ringed in the ground (two
 * small faces on a diagonal left two empty corners and read as broken); three as two over one, four as two by two.
 */
export function groupCells(count: number, size: number): GroupCells {
  if (count <= 1) return { cell: size, at: [[0, 0]], ring: 0 };
  if (count === 2) {
    const cell = Math.round(size * PAIR);
    return {
      cell,
      at: [
        [0, 0],
        [size - cell, size - cell],
      ],
      ring: Math.max(1, Math.round(size / 20)),
    };
  }
  const gap = Math.max(2, Math.round(size / 18));
  const cell = (size - gap) / 2;
  const far = cell + gap;
  if (count === 3)
    return {
      cell,
      at: [
        [0, 0],
        [far, 0],
        [(size - cell) / 2, far],
      ],
      ring: 0,
    };
  return {
    cell,
    at: [
      [0, 0],
      [far, 0],
      [0, far],
      [far, far],
    ],
    ring: 0,
  };
}

/**
 * Where cell `i` of a group's face stands in its box: a pair's second cell (a face, or the "+N" after one face) with its
 * ring's room around it, to be filled with what the box stands on; any other cell at its place.
 */
export function cellPlace(g: GroupCells, i: number) {
  const [left, top] = g.at[i] ?? [0, 0];
  return i > 0 && g.ring > 0
    ? { left: left - g.ring, top: top - g.ring, padding: g.ring, borderRadius: g.cell * 0.3 + g.ring }
    : { left, top };
}
