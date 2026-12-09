import { expect, test } from "bun:test";
import { atRule, builtCss, declarations, topLevel } from "./built-css";

test("what ships keeps the bar above the composer one low width, the composer's: the words take what is left, the clock ticks in place", async () => {
  const css = topLevel(await builtCss());
  const last = (selector: string, property: string) =>
    declarations(css, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];
  const bar = '.ac-typing[data-active="true"]';
  // A bare line on the conversation's ground: no glass, no shadow.
  expect(last(bar, "background")).toBeUndefined();
  expect(last(bar, "box-shadow")).toBeUndefined();
  // One width whatever it says or shows (a turning phrase, the seconds, "Ver" coming and going): no width
  // of its own and no cap, so it fills the composer's column, its edges on the composer's (the channel, a thread in
  // the panel, a DM, a task's conversation alike).
  expect(last(bar, "width")).toBeUndefined();
  expect(last(bar, "max-width")).toBeUndefined();
  expect(last(".ac-typing", "margin")).toBe("0 0 var(--space-1)");
  // One low line, a second only for a name that needs it: a name is never cut.
  expect(last(bar, "min-height")).toBe("28px");
  expect(last(bar, "height")).toBeUndefined();
  // The words never size it: they take the room left, on one line.
  const words = `${bar} .ac-typing__text`;
  expect(last(words, "display")).toBe("flex");
  expect(last(words, "flex")).toBe("1 1 0");
  expect(last(words, "min-width")).toBe("0");
  expect(last(words, "white-space")).toBe("nowrap");
  // Who is typing keeps its width (the agents' words before it give way, their " · " cut with them), and only the
  // names in it end in "…".
  expect(last(".ac-typing__agents", "overflow")).toBe("hidden");
  expect(last(".ac-typing__people", "flex")).toBe("none");
  expect(last(".ac-typing__people", "max-width")).toBe("100%");
  expect(last(".ac-typing__typers", "text-overflow")).toBe("ellipsis");
  // Its round buttons fit the low line.
  expect(last(".ac-typing__browser.ac-btn", "height")).toBe("24px");
  // An agent's step in the bar is as wide as its words while the bar has room ("planos-concorrentes.md" whole), so
  // the time follows them; out of room it gives way first, down to nothing.
  expect(last(".ac-typing__step", "max-width")).toBeUndefined();
  expect(last(".ac-typing__step", "min-width")).toBe("0");
  expect(last(".ac-typing__step", "flex")).toBe("0 1000 auto");
  // One agent: its name, step and time are the bar's own pieces; the name wraps, never cut.
  expect(
    last('.ac-typing[data-active="true"] .ac-typing__text:has(>.ac-typing__agents>.ac-typing__step)', "display"),
  ).toBe("contents");
  expect(last(".ac-typing__agents:has(>.ac-typing__step)>b", "white-space")).toBe("normal");
  // The time right after the words ("Ada pensando… · 14 s"), quiet as they are; the globe or the rule before Ver
  // takes the room left, after the time or else after the words, so Ver is at the end from the first frame.
  expect(last(".ac-typing__text+.ac-typing__elapsed", "margin-left")).toBeUndefined();
  expect(last(".ac-typing__elapsed", "font-weight")).toBe("400");
  // The words before it grow only to their own width: short of room they wrap or end in "…" and the time keeps their
  // row, never one of its own below them.
  const timed = '.ac-typing[data-active="true"] .ac-typing__text:has(+.ac-typing__elapsed)';
  expect(last(timed, "flex")).toBe("1 1 0");
  expect(last(timed, "max-width")).toBe("max-content");
  expect(
    last(
      ".ac-typing__text:has(>.ac-typing__agents>.ac-typing__step)+:is(.ac-typing__browser,.ac-typing__sep)",
      "margin-left",
    ),
  ).toBe("auto");
  expect(last(".ac-typing__text+.ac-typing__elapsed+:is(.ac-typing__browser,.ac-typing__sep)", "margin-left")).toBe(
    "auto",
  );
  // The clock's figures are all one width (`ac-num`), so the seconds never nudge it.
  expect(last(".ac-num", "font-variant-numeric")).toBe("tabular-nums");
});

test("what ships draws who records a voice message: three still bars at every width, moving only where motion is welcome", async () => {
  const all = await builtCss();
  const css = topLevel(all);
  const last = (selector: string, property: string) =>
    declarations(css, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];
  // Three 3 px bars in the voice wave's look, ink and never red; still, at three heights, with reduced motion.
  expect(last(".ac-typing__bars", "height")).toBe("12px");
  expect(last(".ac-typing__bars span", "width")).toBe("3px");
  expect(last(".ac-typing__bars span", "background")).toBe("var(--ink-muted)");
  expect(last(".ac-typing__bars span", "animation")).toBeUndefined();
  expect(last(".ac-typing__bars span:nth-child(2)", "transform")).toMatch(/^scaleY\(0?\.75\)$/);
  const moving = declarations(atRule(all, "@media (prefers-reduced-motion: no-preference)"), ".ac-typing__bars span");
  expect(moving.find(([p]) => p === "animation")?.[1]).toContain("ac-typing-bar");
  // Their group: the bars, the faces and the words, keeping its width as who types does (the agents' words give way
  // first), the names alone giving way after them, never the verb.
  expect(last(".ac-typing__group", "display")).toBe("flex");
  expect(last(".ac-typing__group", "flex")).toBe("none");
  expect(last(".ac-typing__group", "max-width")).toBe("100%");
  expect(last(".ac-typing__group>.ac-typing__people", "min-width")).toBe("0");
  // Beside who types, a line of their own when one is short: both verbs whole.
  expect(
    last('.ac-typing[data-typing="true"] .ac-typing__text:has(>.ac-typing__group+.ac-typing__group)', "flex-wrap"),
  ).toBe("wrap");
  // People typing get the same words box as the working line.
  expect(last('.ac-typing[data-typing="true"] .ac-typing__text', "white-space")).toBe("nowrap");
});

test("what ships draws an agent's aura with a transform and opacity only, its line still with reduced motion, paused off screen", async () => {
  const all = await builtCss();
  const css = topLevel(all);
  const last = (selector: string, property: string) =>
    declarations(css, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];
  // Still everywhere: the light turns and the aura breathes only where motion is welcome.
  expect(last(".ac-aura__light", "animation")).toBeUndefined();
  expect(last(".ac-aura", "animation")).toBeUndefined();
  // The aura takes no room: under the face, a fine line right outside it following its corners (a box past it by the
  // line's width, its middle masked out), crisp.
  expect(last(".ac-aura", "position")).toBe("absolute");
  expect(last(".ac-aura", "inset")).toBe("calc(-1 * var(--aura-width))");
  expect(last(".ac-aura", "padding")).toBe("var(--aura-width)");
  expect(last(".ac-aura", "z-index")).toBe("var(--z-under)");
  expect(last(".ac-aura", "border-radius")).toBe("inherit");
  // The minifier may write the mask's shorthand as its longhands (`mask-clip: content-box, border-box`).
  expect(declarations(css, ".ac-aura").some(([p, v]) => p.includes("mask") && v.includes("content-box"))).toBe(true);
  expect(last(".ac-aura", "mask-composite")).toBe("exclude");
  expect(last(".ac-aura", "filter")).toBeUndefined();
  // Its box reaches past the row: the row clips it, or the conversation would scroll by it.
  expect(last(".working-tail", "overflow")).toBe("clip");
  // Moving only where motion is welcome, and paused off screen.
  const moving = atRule(all, "@media (prefers-reduced-motion: no-preference)");
  expect(declarations(moving, ".ac-aura__light").find(([p]) => p === "animation")?.[1]).toContain("ac-aura-lap");
  expect(declarations(moving, ".ac-aura").find(([p]) => p === "animation")?.[1]).toContain("ac-aura-breathe");
  expect(
    declarations(moving, '.ac-aura[data-paused="true"] .ac-aura__light').find(
      ([p]) => p === "animation-play-state",
    )?.[1],
  ).toBe("paused");
  // With reduced motion no light at all, and the line says it, stronger.
  const still = atRule(all, "@media (prefers-reduced-motion: reduce)");
  expect(declarations(still, ".ac-aura__light").find(([p]) => p === "display")?.[1]).toBe("none");
  expect(Number(declarations(still, ".ac-aura").find(([p]) => p === "--aura-glow-alpha")?.[1])).toBe(0.5);
  // Its keyframes move only a transform and the opacity (the compositor's), never layout or paint.
  const lap = all.match(/@keyframes ac-aura-lap\{[^}]*\{[^}]*\}\}/)?.[0] ?? "";
  expect(lap).toContain("rotate(360deg)");
  expect(lap.replace(/transform:[^;}]*/g, "")).not.toMatch(/[a-z-]+:/);
  const breathe = all.match(/@keyframes ac-aura-breathe\{(?:[^{}]*\{[^}]*\})+\}/)?.[0] ?? "";
  expect(breathe).toContain("opacity");
  expect(breathe.replace(/opacity:[^;}]*/g, "")).not.toMatch(/[a-z-]+:/);
  // The row's line is a row's, not the bar's: no height cap, the message's size.
  const line = ".working-tail>.working-tail__body>.working-tail__line.ac-typing[data-active]";
  expect(last(line, "max-height")).toBe("none");
  expect(last(line, "font-size")).toBe("var(--msg-text)");
  // One line whatever it says: no piece wraps to a second (it came and went as the step turned, moving the
  // conversation and the composer), the step gives way first, and the name keeps its width up to half the line.
  expect(last(".working-tail__words", "flex-wrap")).toBeUndefined();
  expect(last(".working-tail__words", "white-space")).toBe("nowrap");
  expect(
    last(
      ".working-tail>.working-tail__body>.working-tail__line.ac-typing[data-active] .ac-typing__text",
      "white-space",
    ),
  ).toBeUndefined();
  const name = ".working-tail .ac-typing__agents:has(>.ac-typing__step)>b";
  expect(last(name, "flex")).toBe("none");
  expect(last(name, "max-width")).toBe("50%");
  expect(last(name, "white-space")).toBe("nowrap");
  // "Ver código" after the step's time ends the line, as the globe does: right after the time, it moved under the
  // pointer as the step's words grew and shrank.
  expect(last(".working-tail__words>.run-tail+.ac-typing__sep", "margin-left")).toBe("auto");
  // Where the words may wrap, " está digitando…" and " · " keep their leading space: a flex box under `normal` drops
  // it and the verb runs into the name.
  expect(
    last(".working-tail__words:not(:has(.ac-typing__step)) :is(.ac-typing__and,.ac-typing__people)", "white-space"),
  ).toBe("pre-wrap");
});
