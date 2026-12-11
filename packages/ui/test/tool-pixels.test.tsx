import { describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, render, within } from "@testing-library/react";
import { HappyAgent, Segmented, ToolLevelBar, ToolLevelStrip, ToolLevelSwatch, toolLevelTones } from "../src";
import * as agentEngine from "../src/agent/engine.js";
import { useCanvas } from "../src/components/RunPixels";

describe("tool review pixels", () => {
  test("level tones: the agent's own body tones, approval in ink, one step lighter on dark", () => {
    const light = document.createElement("div");
    const dark = document.createElement("div");
    dark.setAttribute("data-theme", "dark");
    const inner = document.createElement("span");
    dark.append(inner);
    document.body.append(light, dark);
    const a = toolLevelTones(light, "sky");
    const b = toolLevelTones(inner, "sky");
    expect(a.read).not.toEqual(a.write);
    expect(a.read).not.toEqual(b.read);
    expect(a.approval[0]).toMatch(/^#[0-9a-f]{6}$/i);
    light.remove();
    dark.remove();
  });

  test("strip and bar carry their words; the marks are decorative", () => {
    const { container } = render(
      <div>
        <ToolLevelStrip levels={["write", "read", "off", "approval"]} label="1 consulta · 1 muda" />
        <ToolLevelBar counts={{ read: 2, write: 1 }} label="2 consultam · 1 muda" />
        <ToolLevelSwatch level="off" />
        <HappyAgent />
      </div>,
    );
    const imgs = within(container).getAllByRole("img");
    expect(imgs.map((i) => i.getAttribute("aria-label"))).toEqual(["1 consulta · 1 muda", "2 consultam · 1 muda"]);
    expect(container.querySelector(".ac-toolpx-swatch")?.getAttribute("data-level")).toBe("off");
    expect(container.querySelectorAll("canvas")).toHaveLength(4);
  });

  test("Segmented: a fourth option with a mark before the label, hover text, the label is the name", () => {
    const { container } = render(
      <Segmented
        size="sm"
        label="Nível"
        value="off"
        onValueChange={() => {}}
        options={(["read", "write", "approval", "off"] as const).map((v) => ({
          value: v,
          label: v,
          title: `help ${v}`,
          mark: <ToolLevelSwatch level={v} />,
        }))}
      />,
    );
    const radios = within(container).getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(["read", "write", "approval", "off"]);
    expect(radios[3]?.getAttribute("aria-checked")).toBe("true");
    expect(radios[0]?.getAttribute("title")).toBe("help read");
    expect(radios[0]?.firstElementChild?.classList.contains("ac-toolpx-swatch")).toBe(true);
  });
});

describe("the pixel art's clock", () => {
  /** The times a moving art's draw function was handed: on mount, on a render, on a theme change. */
  async function paintedTimes(reduce: boolean) {
    const times: number[] = [];
    const restore = stubPage(reduce);
    function Art({ n }: { n: number }) {
      const ref = useCanvas((_ctx, _canvas, t) => {
        times.push(t);
      }, true);
      return <canvas ref={ref} data-n={n} />;
    }
    try {
      const view = render(<Art n={1} />);
      view.rerender(<Art n={2} />);
      await act(async () => {
        document.documentElement.dataset.theme = "dark";
      });
      view.unmount();
      return times;
    } finally {
      delete document.documentElement.dataset.theme;
      restore();
    }
  }

  /** A canvas that draws nothing, the reduced-motion setting, and a clock that is well past the page's start. */
  function stubPage(reduce: boolean) {
    let clock = 5000;
    const context = spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      clearRect() {},
    })) as unknown as HTMLCanvasElement["getContext"]);
    const media = spyOn(globalThis, "matchMedia").mockImplementation(((query: string) => ({
      matches: reduce && query.includes("reduce"),
    })) as unknown as typeof matchMedia);
    const now = spyOn(performance, "now").mockImplementation(() => (clock += 250));
    return () => {
      context.mockRestore();
      media.mockRestore();
      now.mockRestore();
    };
  }

  /** The pose times the done card's agent was drawn at. */
  function agentPoseTimes(reduce: boolean) {
    const restore = stubPage(reduce);
    const poses = spyOn(agentEngine, "idlePose");
    const draw = spyOn(agentEngine, "drawAgent").mockImplementation(() => {});
    try {
      const view = render(<HappyAgent />);
      view.rerender(<HappyAgent className="again" />);
      view.unmount();
      return poses.mock.calls.map((c) => c[0]);
    } finally {
      poses.mockRestore();
      draw.mockRestore();
      restore();
    }
  }

  test("with reduced motion every paint is the art's first frame (time 0), whenever the page got there", async () => {
    const times = await paintedTimes(true);
    expect(times.length).toBeGreaterThanOrEqual(3);
    expect(new Set(times)).toEqual(new Set([0]));
  });

  test("with motion allowed the time is the page's clock, and it moves on", async () => {
    const times = await paintedTimes(false);
    expect(times.length).toBeGreaterThanOrEqual(3);
    expect(times[0]).toBeGreaterThan(5);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1] as number);
  });

  test("with reduced motion the done card's agent is drawn in its first pose (time 0), whenever the page got there", () => {
    const times = agentPoseTimes(true);
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(new Set(times)).toEqual(new Set([0]));
  });

  test("with motion allowed the done card's agent counts its pose on from when it appeared", () => {
    const times = agentPoseTimes(false);
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(times[0]).toBeGreaterThan(0);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1] as number);
  });
});
