import { describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, fireEvent, render } from "@testing-library/react";
import { ColorPicker } from "../src";

const labels = { area: "Saturação e brilho", hue: "Matiz", hex: "Código hex" };

describe("ColorPicker", () => {
  test("arrows move the area and the hue, the hex field sets a color, Enter is done", async () => {
    const picked: string[] = [];
    let done = 0;
    const view = render(
      <ColorPicker value="#ff0000" onChange={(h) => picked.push(h)} onDone={() => done++} labels={labels} />,
    );
    const area = view.getByRole("slider", { name: labels.area });
    const hue = view.getByRole("slider", { name: labels.hue });
    const hex = view.getByRole("textbox", { name: labels.hex }) as HTMLInputElement;
    expect(hex.value).toBe("#ff0000");

    // Full saturation and value: down 10% (Shift) darkens.
    await act(async () => fireEvent.keyDown(area, { key: "ArrowDown", shiftKey: true }));
    expect(picked.at(-1)).toBe("#e60000");
    expect(hex.value).toBe("#e60000");

    await act(async () => fireEvent.keyDown(hue, { key: "ArrowRight", shiftKey: true }));
    expect(picked.at(-1)).toBe("#e62600");

    await act(async () => fireEvent.change(hex, { target: { value: "1A2B3C" } }));
    expect(picked.at(-1)).toBe("#1a2b3c");
    const before = picked.length;
    await act(async () => fireEvent.change(hex, { target: { value: "#1a2" } }));
    expect(picked.length).toBe(before);

    await act(async () => fireEvent.keyDown(area, { key: "Enter" }));
    await act(async () => fireEvent.keyDown(hex, { key: "Enter" }));
    expect(done).toBe(2);
  });

  test("the thumb travels inside the area: its ends are a half thumb in, and the pointer maps over that travel", async () => {
    const view = render(<ColorPicker value="#ff0000" onChange={() => {}} labels={labels} />);
    const area = view.getByRole("slider", { name: labels.area }) as HTMLElement;
    const thumb = area.querySelector(".ac-color__thumb") as HTMLElement;
    // A full red is the area's top right corner: the thumb's two ends of its travel.
    expect([thumb.style.getPropertyValue("--x"), thumb.style.getPropertyValue("--y")]).toEqual(["1", "0"]);
    const thumbSize = Number.parseFloat(area.style.getPropertyValue("--thumb"));
    // An area of 200 x 140 of travel, the thumb's half on every side.
    area.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200 + thumbSize, height: 140 + thumbSize }) as DOMRect;
    area.setPointerCapture = () => {};
    const press = (x: number, y: number) =>
      act(async () => fireEvent.pointerDown(area, { clientX: x, clientY: y, pointerId: 1 }));
    await press(thumbSize / 2, thumbSize / 2);
    expect(area.getAttribute("aria-valuetext")).toBe("0%, 100%");
    await press(thumbSize / 2 + 200, thumbSize / 2 + 140);
    expect(area.getAttribute("aria-valuetext")).toBe("100%, 0%");
    await press(thumbSize / 2 + 100, thumbSize / 2 + 70);
    expect(area.getAttribute("aria-valuetext")).toBe("50%, 50%");
  });

  test("opened on a preset it starts from that preset's tone, and Enter applies the color shown untouched", async () => {
    const picked: string[] = [];
    let done = 0;
    const view = render(
      <ColorPicker value="amber" onChange={(h) => picked.push(h)} onDone={() => done++} labels={labels} />,
    );
    const hex = view.getByRole("textbox", { name: labels.hex }) as HTMLInputElement;
    expect(hex.value).toBe("#c07d0b");
    expect(picked).toEqual([]);
    await act(async () => fireEvent.keyDown(view.getByRole("slider", { name: labels.area }), { key: "Enter" }));
    expect(picked).toEqual(["#c07d0b"]);
    expect(done).toBe(1);
  });
});
