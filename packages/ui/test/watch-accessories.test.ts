import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESSORIES, ACCESSORY_CHECK, ACCESSORY_PALETTE, accessoryInk, drawAccessory } from "../src/agent/engine.js";

/**
 * The Apple Watch draws agents itself, in SwiftUI (ADR 0279), so its accessories are the engine's copied into
 * apps/mobile/watch/Shared/Accessories.swift: an accessory changed or added here without the watch's (or the other way
 * round) fails until both draw the same.
 */
const swift = readFileSync(
  join(import.meta.dir, "..", "..", "..", "apps/mobile/watch/Shared/Accessories.swift"),
  "utf8",
);

/** One accessory in the Swift literal: its name, where it starts, and its rows. */
const PIECE = /"(\w+)": Piece\(\s*ox: (-?\d+), oy: (-?\d+),\s*rows: \[([\s\S]*?)\]\)/g;

/** The Swift dictionary literal `static let <name>`, up to its closing bracket. */
const literal = (name: string) => {
  const start = swift.indexOf(`static let ${name}:`);
  expect(start).toBeGreaterThan(-1);
  return swift.slice(start, swift.indexOf("\n  ]\n", start));
};

test("the watch has every accessory, row for row, where the engine puts it", () => {
  const pieces: Record<string, { ox: number; oy: number; rows: string[] }> = {};
  for (const m of literal("pieces").matchAll(PIECE)) {
    pieces[m[1] ?? ""] = {
      ox: Number(m[2]),
      oy: Number(m[3]),
      rows: [...(m[4] ?? "").matchAll(/"([^"]*)"/g)].map((r) => r[1] ?? ""),
    };
  }
  expect(pieces).toEqual(ACCESSORIES);
});

test("in the engine's colors and checkers", () => {
  const palette = Object.fromEntries(
    [...literal("palette").matchAll(/"(\w)": "(#[0-9a-f]{6})"/g)].map((m) => [m[1], m[2]]),
  );
  expect(palette).toEqual(ACCESSORY_PALETTE);
  // The watch's ground is always black: it draws every letter in its dark-ground ink.
  const dark = Object.fromEntries([...literal("dark").matchAll(/"(\w)": "(#[0-9a-f]{6})"/g)].map((m) => [m[1], m[2]]));
  const engineDark = Object.fromEntries(
    Object.keys(ACCESSORY_PALETTE)
      .filter((ch) => accessoryInk(ch, true) !== ACCESSORY_PALETTE[ch])
      .map((ch) => [ch, accessoryInk(ch, true)]),
  );
  expect(dark).toEqual(engineDark);
  const check = Object.fromEntries(
    [...literal("check").matchAll(/"(\w)": \("(\w)", "(\w)"\)/g)].map((m) => [m[1], [m[2], m[3]]]),
  );
  expect(check).toEqual(ACCESSORY_CHECK);
});

test("with the antenna's light, still and blinking while it works", () => {
  const lights = (t: number, active: boolean) => {
    const fills = new Set<string>();
    const ctx = {
      fillStyle: "",
      fillRect() {
        fills.add(this.fillStyle);
      },
    };
    drawAccessory(ctx as never, 16, "antenna", undefined, t, active);
    return [...fills].filter((c) => !Object.values(ACCESSORY_PALETTE).includes(c));
  };
  const [still] = lights(0, false);
  const [blink] = lights(1 / 3, true);
  expect(swift).toContain(`static let light = "${still}"`);
  expect(swift).toContain(`static let lightBlink = "${blink}"`);
  expect(still).not.toBe(blink);
});
