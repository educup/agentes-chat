import { describe, expect, test } from "bun:test";
import { accessoryInk, EYE_COLOR } from "../src/agent/engine.js";
import { drawLive, type LiveAgent } from "../src/agent/live";

/** Every color the live loop fills cells with for one agent, on a page of `theme`, and how many cells each. */
function fills(look: Partial<ReturnType<LiveAgent["look"]>>, theme: "light" | "dark") {
  const colors = new Map<string, number>();
  const pen: Record<string | symbol, unknown> = { fillStyle: "" };
  const fill = () => colors.set(String(pen.fillStyle), (colors.get(String(pen.fillStyle)) ?? 0) + 1);
  const ctx = new Proxy(pen, {
    get: (o, k) => (k in o ? o[k] : k === "fillRect" ? fill : () => {}),
    set: (o, k, v) => {
      o[k] = v;
      return true;
    },
  });
  const page = { getAttribute: () => theme };
  const agent = {
    canvas: { width: 0, height: 0, getContext: () => ctx },
    box: { clientWidth: 56, closest: (selector: string) => (selector === "[data-theme]" ? page : null) },
    look: () => ({ state: "idle" as const, seed: 0, color: "violet" as const, ...look }),
  } as unknown as LiveAgent;
  // Measured by its width, as where no observer reports sizes.
  const observer = globalThis.ResizeObserver;
  Reflect.deleteProperty(globalThis, "ResizeObserver");
  try {
    drawLive(agent, 0);
  } finally {
    if (observer) globalThis.ResizeObserver = observer;
  }
  return colors;
}

/** The headset's band on a dark ground: light, where a light ground's is near black. */
const LIGHT_BAND = accessoryInk("H", true);
const lightBand = (look: Partial<ReturnType<LiveAgent["look"]>>, theme: "light" | "dark") =>
  fills({ accessory: "headset", ...look }, theme).has(LIGHT_BAND);

describe("an agent standing on its own ground", () => {
  test("its headset's band takes the ground's ink, not the page's", () => {
    // A light cover in the dark theme, the team's night in the light one.
    expect(lightBand({ ground: "light" }, "dark")).toBe(false);
    expect(lightBand({ ground: "dark" }, "light")).toBe(true);
  });

  test("asleep, its zz too: white on a dark ground, the body's own deep tone on a light one", () => {
    expect(fills({ state: "sleeping", ground: "dark" }, "light").has(EYE_COLOR)).toBe(true);
    expect(fills({ state: "sleeping", ground: "light" }, "dark").has(EYE_COLOR)).toBe(false);
  });

  test("asleep, the band's cells by the zz give way to them, as they meet on that ground", () => {
    const band = (look: Partial<ReturnType<LiveAgent["look"]>>) =>
      fills({ accessory: "headset", ground: "dark", ...look }, "light").get(LIGHT_BAND) ?? 0;
    expect(band({})).toBeGreaterThan(0);
    expect(band({}) - band({ state: "sleeping" })).toBe(3);
  });

  test("with no ground of its own it follows the page; in its tile, the tile's sky", () => {
    expect(lightBand({}, "dark")).toBe(true);
    expect(lightBand({}, "light")).toBe(false);
    expect(lightBand({ ground: "light", framed: true }, "dark")).toBe(true);
    expect(lightBand({ ground: "dark", framed: true }, "light")).toBe(false);
  });
});
