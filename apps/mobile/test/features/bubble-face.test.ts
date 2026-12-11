import { describe, expect, test } from "bun:test";
import { BUBBLES_EDGE, BUBBLES_END, bubbleFace, bubbleFill } from "../../src/features/chat/logic";

/** The two ends of a face, top left first. */
const ends = (face: string) => face.match(/#[0-9a-f]{6}/g) ?? [];
/** How light a color is: its three channels added. */
const lightness = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return ((n >> 16) & 255) + ((n >> 8) & 255) + (n & 255);
};

/** WCAG's contrast between two colors. */
const contrast = (a: string, b: string) => {
  const luminance = (hex: string) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const [r, g, bl] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (bl ?? 0);
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

describe("a bubble's face", () => {
  test("a light from the top left: a step lighter there, a step darker at the bottom right, never white", () => {
    expect(bubbleFace("#f1f1f0", false)).toBe("linear-gradient(135deg, #f6f6f5, #ebebea)");
    const [top, bottom] = ends(bubbleFace("#d6e4fb", false));
    expect(lightness(top ?? "")).toBeGreaterThan(lightness("#d6e4fb"));
    expect(lightness(bottom ?? "")).toBeLessThan(lightness("#d6e4fb"));
    expect(top).not.toBe("#ffffff");
  });

  test("on a solid bubble and on the dark page, the words keep their contrast at the face's lightest corner", () => {
    const [solidTop] = ends(bubbleFace(bubbleFill("sky", "strong", "#ffffff", false), false, true));
    expect(contrast("#ffffff", solidTop ?? "")).toBeGreaterThanOrEqual(4.5);
    const [darkTop, darkBottom] = ends(bubbleFace("#1c1c1b", true));
    expect(contrast("#efefec", darkTop ?? "")).toBeGreaterThanOrEqual(7);
    expect(lightness(darkTop ?? "")).toBeGreaterThan(lightness(darkBottom ?? ""));
  });
});

test("someone else's bubbles stop 40 from the right: wider than before, never to the screen's edge", () => {
  expect(BUBBLES_END).toBe(40);
  expect(BUBBLES_END).toBeGreaterThan(BUBBLES_EDGE);
});
