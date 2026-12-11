import { describe, expect, test } from "bun:test";
import { EDGE_STRIPS, edgeWash, STRIP_OVERLAP } from "../../src/ui/edge-blur";

describe("the conversation's soft edge under the bar and the field", () => {
  test("the strips cover the band from the edge to its far end, each a hair into the next: no gap left sharp", () => {
    expect(EDGE_STRIPS[0]?.near).toBe(0);
    expect(EDGE_STRIPS.at(-1)?.far).toBe(1);
    for (let i = 1; i < EDGE_STRIPS.length; i++) {
      const before = EDGE_STRIPS[i - 1];
      const strip = EDGE_STRIPS[i];
      expect(before?.far).toBeCloseTo((strip?.near ?? 0) + STRIP_OVERLAP);
    }
  });

  test("the blur grows toward the edge in steps too small to see, the faintest at the far end", () => {
    const blur = EDGE_STRIPS.map((s) => s.intensity);
    for (let i = 1; i < blur.length; i++) {
      expect(blur[i]).toBeLessThan(blur[i - 1] ?? 0);
      expect((blur[i - 1] ?? 0) / (blur[i] ?? 1)).toBeLessThan(1.6);
    }
    expect(blur.at(-1)).toBeLessThan(0.6);
    expect(blur[0]).toBeLessThanOrEqual(24);
  });

  test("the wash is strongest on the edge, still strong where it holds and gone at the band's far end", () => {
    const top = edgeWash("top", 0.4);
    expect(top.locations).toEqual([0, 0.4, 1]);
    expect(top.alphas[0]).toBeGreaterThan(top.alphas[1]);
    expect(top.alphas[1]).toBeGreaterThan(0.7);
    expect(top.alphas[2]).toBe(0);
    // The bottom is the same band upside down: the gradient still runs from the band's top.
    const bottom = edgeWash("bottom", 0.4);
    expect(bottom.locations).toEqual([0, 0.6, 1]);
    expect(bottom.alphas).toEqual([top.alphas[2], top.alphas[1], top.alphas[0]]);
  });

  test("a hold past the band never leaves the wash no room to fade out", () => {
    expect(edgeWash("top", 2).locations[1]).toBe(0.9);
    expect(edgeWash("top", -1).locations[1]).toBe(0);
  });
});
