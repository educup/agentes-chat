import { expect, test } from "bun:test";
import { cellPlace, groupCells, PAIR } from "../src/features/shared/group-face";

test("two faces overlap, each two thirds of the box, the second at its bottom-right corner, ringed", () => {
  // A list's 40: two 26 faces, the second from 14; they share a 12 square, so no corner of the box stands empty.
  const pair = groupCells(2, 40);
  expect(pair.cell).toBe(Math.round(40 * PAIR));
  expect(pair.cell).toBe(26);
  expect(pair.at).toEqual([
    [0, 0],
    [14, 14],
  ]);
  expect(pair.at[1]?.[0]).toBeLessThan(pair.cell);
  expect(pair.ring).toBe(2);
  // The second face ends on the box's own corner, so the pair stands where one face of the box does.
  expect((pair.at[1]?.[0] ?? 0) + pair.cell).toBe(40);
});

test("one fills the box; three and four keep the two-by-two grid with no ring", () => {
  expect(groupCells(1, 40)).toEqual({ cell: 40, at: [[0, 0]], ring: 0 });
  const three = groupCells(3, 40);
  expect(three.cell).toBe(19);
  expect(three.at).toEqual([
    [0, 0],
    [21, 0],
    [10.5, 21],
  ]);
  expect(three.ring).toBe(0);
  const four = groupCells(4, 36);
  expect(four.cell).toBe(17);
  expect(four.at).toEqual([
    [0, 0],
    [19, 0],
    [0, 19],
    [19, 19],
  ]);
});

test("a small pill's pair keeps a ring of at least a point", () => {
  expect(groupCells(2, 18).ring).toBe(1);
  expect(groupCells(2, 32)).toEqual({
    cell: 21,
    at: [
      [0, 0],
      [11, 11],
    ],
    ring: 2,
  });
});

test('a pair\'s second cell, a face or the "+N" after one face, is ringed in what its row stands on', () => {
  const pair = groupCells(2, 40);
  expect(cellPlace(pair, 0)).toEqual({ left: 0, top: 0 });
  // The ring's room around the second cell: 2 out from its place, its corner the face's plus the ring.
  expect(cellPlace(pair, 1)).toEqual({ left: 12, top: 12, padding: 2, borderRadius: 26 * 0.3 + 2 });
  // Three and four sit side by side: no ring.
  expect(cellPlace(groupCells(3, 40), 1)).toEqual({ left: 21, top: 0 });
});
