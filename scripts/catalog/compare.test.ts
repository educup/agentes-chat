import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest, Shot } from "./capture";
import {
  compare,
  incomparable,
  kept,
  merge,
  names,
  type Swapped,
  summary,
  tooUnstable,
  unstableReason,
} from "./compare";
import { suiteOf } from "./suites";

const ENV = { chrome: "HeadlessChrome/140.0.0.0", os: "linux-x64", fonts: "abc" };

function manifest(stories: Record<string, Record<string, Shot>>, environment = ENV): Manifest {
  return {
    version: 1,
    commit: "c0ffee",
    environment,
    modes: [{ id: "light-1280", theme: "light", width: 1280, scale: 1, locale: "en" }],
    stories: Object.entries(stories).map(([id, shots]) => {
      const [title, name] = id.split("--") as [string, string];
      return { id, title: `Kit/${title}`, name, file: `./${title}.stories.tsx`, tags: [], shots };
    }),
  };
}
const h = (hash: string) => ({ hash, width: 10, height: 10 });

const base = manifest({
  "Button--Primary": { "light-1280": h("a1"), "dark-1280": h("a2") },
  "Button--Loading": { "light-1280": h("b1") },
  "Menu--Open": { "light-1280": h("c1") },
  "Old--Gone": { "light-1280": h("d1") },
});
const head = manifest({
  "Button--Primary": { "light-1280": h("a1"), "dark-1280": h("A2") },
  "Button--Loading": { "light-1280": h("B1") },
  "Menu--Open": { "light-1280": h("C1") },
  "Chip--New": { "light-1280": h("e1") },
  "Spinner--Spin": { "light-1280": { unstable: true } },
  "Broken--Throws": { "light-1280": { error: "storyThrewException: boom\nat x" } },
});

describe("compare", () => {
  test("by hash: changed, added, removed, unstable and broken", () => {
    const d = compare(head, base);
    expect(d.base_commit).toBe("c0ffee");
    expect(d.state).toBe("changed");
    expect(d.changed).toEqual([
      { story: "Button--Primary", mode: "dark-1280", before: "a2", after: "A2" },
      { story: "Button--Loading", mode: "light-1280", before: "b1", after: "B1" },
      { story: "Menu--Open", mode: "light-1280", before: "c1", after: "C1" },
    ]);
    expect(d.added).toEqual([{ story: "Chip--New", mode: "light-1280", after: "e1" }]);
    expect(d.removed).toEqual([{ story: "Old--Gone", mode: "light-1280", before: "d1" }]);
    expect(d.unstable).toEqual([{ story: "Spinner--Spin", mode: "light-1280" }]);
    expect(d.errors).toEqual([
      { story: "Broken--Throws", mode: "light-1280", message: "storyThrewException: boom\nat x" },
    ]);
  });

  test("nothing changed is none, even with pictures added", () => {
    const same = manifest({
      ...Object.fromEntries(base.stories.map((s) => [s.id, s.shots])),
      "New--One": { x: h("n") },
    });
    expect(compare(same, base).state).toBe("none");
  });

  test.each([
    ["no base", null, "no pictures from main"],
    [
      "another Chrome",
      manifest({ "Button--Primary": { "light-1280": h("a1") } }, { ...ENV, chrome: "HeadlessChrome/141" }),
      "chrome `HeadlessChrome/141` → `HeadlessChrome/140.0.0.0`",
    ],
  ])("%s: everything added, nothing changed, and the summary says why", (_, other, why) => {
    const d = compare(head, other);
    expect(d.changed).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.added).toHaveLength(5);
    expect(d.state).toBe("none");
    const text = summary(d, head, incomparable(head, other));
    expect(text).toContain(why);
    expect(text).not.toContain("Compared with main at");
  });

  test("main's first run, a push with no base: nothing changed, and the summary says there is nothing yet", () => {
    const d = compare(head, null);
    expect(d.state).toBe("none");
    const text = summary(d, head, incomparable(head, null));
    expect(text).toContain("No picture changed.");
    expect(text).toContain("There are no pictures from main to compare with yet");
  });

  test.each([
    ["no base", null, "it has no pictures for this commit"],
    [
      "a base from another environment",
      manifest({ "Button--Primary": { "light-1280": h("a1") } }, { ...ENV, fonts: "other" }),
      "its pictures were taken in another environment",
    ],
  ])("a pull request with %s is not compared, and never says that no picture changed", (_, other, why) => {
    const d = compare(head, other, undefined, [], true);
    expect(d.state).toBe("not_compared");
    expect(d.not_compared).toBe(why);
    const text = summary(d, head, incomparable(head, other));
    expect(text).toContain(`\nNot compared with main: ${why}.\n`);
    expect(text).not.toContain("No picture changed");
    expect(text).not.toContain("Compared with main at");
  });

  test("a pull request with a base it can compare with is compared as before", () => {
    expect(compare(head, base, undefined, [], true).state).toBe("changed");
  });

  test("the summary: the changed stories by their titles", () => {
    const d = compare(head, base);
    const text = summary(d, head, null);
    expect(text).toContain("3 changed since `c0ffee`.");
    expect(text).toContain(
      "3 pictures changed, 1 added, 1 removed, 1 unstable, 1 broken, 0 blank.\n\nCompared with main at `c0ffee`.",
    );
    expect(text).not.toContain("Blank");
    expect(text).toContain("- Kit/Button/Primary\n- Kit/Button/Loading\n- Kit/Menu/Open");
    expect(text).toContain("- Kit/Spinner/Spin (light-1280)");
    expect(text).toContain("- Kit/Broken/Throws (light-1280): storyThrewException: boom\n");
    expect(text).not.toContain("Pictures:");
    expect(text).not.toContain("<img");
  });

  test("blank pictures are listed after the broken ones, but for stories meant to draw nothing; nothing fails", () => {
    const flat = { "light-1280": { hash: "f", width: 1280, height: 56, flat: true as const } };
    const meant = manifest({
      ...Object.fromEntries(head.stories.map((s) => [s.id, s.shots])),
      "Glow--Soft": flat,
      "Gap--Empty": flat,
    });
    (meant.stories.at(-1) as Manifest["stories"][number]).tags = ["renders-nothing"];
    const d = compare(meant, base);
    expect(d.state).toBe("changed");
    const text = summary(d, meant, null);
    expect(text).toContain("1 broken, 1 blank.");
    expect(text).toEndWith(
      "Broken:\n- Kit/Broken/Throws (light-1280): storyThrewException: boom\n\nBlank (one flat colour, the story draws nothing):\n- Kit/Glow/Soft (light-1280)\n",
    );
  });

  test("at most 20 names, then how many more", () => {
    const list = Array.from({ length: 23 }, (_, i) => `S${i}`);
    expect(names(list)).toHaveLength(21);
    expect(names(list).at(-1)).toBe("- and 3 more");
    expect(names(["a", "a", "b"])).toEqual(["- a", "- b"]);
  });

  test("shards read as one run; shards of two environments don't", () => {
    const a = manifest({ "A--x": { m: h("1") } });
    const b = manifest({ "B--y": { m: h("2") } });
    expect(merge([b, a]).stories.map((s) => s.id)).toEqual(["A--x", "B--y"]);
    expect(() => merge([a, manifest({}, { ...ENV, fonts: "other" })])).toThrow();
  });
});

describe("a second take of what seems to have changed", () => {
  const main = manifest({
    "Pixels--Same": { m: h("s1") },
    "Pixels--Main": { m: h("m1") },
    "Pixels--Third": { m: h("t1") },
    "Pixels--Shaky": { m: h("u1") },
    "Pixels--Broken": { m: h("b1") },
    "Pixels--Gone": { m: h("g1") },
    "Pixels--Restless": { m: { unstable: true } },
    "Pixels--Kept": { m: h("k1") },
  });
  const first = manifest({
    "Pixels--Same": { m: h("S1") },
    "Pixels--Main": { m: h("M1") },
    "Pixels--Third": { m: h("T1") },
    "Pixels--Shaky": { m: h("U1") },
    "Pixels--Broken": { m: h("B1") },
    "Pixels--Gone": { m: h("G1") },
    "Pixels--Restless": { m: h("r1") },
    "Pixels--Kept": { m: h("k1") },
  });
  const again = manifest({
    "Pixels--Same": { m: h("S1") },
    "Pixels--Main": { m: h("m1") },
    "Pixels--Third": { m: h("T2") },
    "Pixels--Shaky": { m: { unstable: true } },
    "Pixels--Broken": { m: { error: "Capture failed: timeout" } },
  });

  test("changed only when it repeats; main's look again, another look, unstable, broken or missing: unstable", () => {
    const d = compare(first, main, again);
    expect(d.changed).toEqual([{ story: "Pixels--Same", mode: "m", before: "s1", after: "S1" }]);
    expect(d.unstable.map((x) => x.story).sort()).toEqual([
      "Pixels--Broken",
      "Pixels--Gone",
      "Pixels--Main",
      "Pixels--Restless",
      "Pixels--Shaky",
      "Pixels--Third",
    ]);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  test("a picture unstable on main is never compared, with or without a second take", () => {
    const d = compare(first, main);
    expect(d.unstable).toEqual([{ story: "Pixels--Restless", mode: "m" }]);
    expect(d.changed).toHaveLength(6);
    expect(d.added).toEqual([]);
  });

  test("a pull request whose only changes do not repeat changed nothing", () => {
    const repeatsMain = manifest(Object.fromEntries(main.stories.map((s) => [s.id, s.shots])));
    const d = compare(first, main, repeatsMain);
    expect(d.changed).toEqual([]);
    expect(d.state).toBe("none");
    expect(summary(d, first, null, { base: main, again: repeatsMain })).toContain("No picture changed.");
  });

  test("main keeps no hash that did not repeat; the summary says why each picture is unstable", () => {
    const head = manifest({
      ...Object.fromEntries(first.stories.map((s) => [s.id, s.shots])),
      "Spin--It": { m: { unstable: true } },
    });
    const d = compare(head, main, again);
    const shots = Object.fromEntries(kept(head, d, main, again).stories.map((s) => [s.id, s.shots.m]));
    expect(shots).toEqual({
      "Pixels--Same": h("S1"),
      "Pixels--Main": { unstable: true },
      "Pixels--Third": { unstable: true },
      "Pixels--Shaky": { unstable: true },
      "Pixels--Broken": { unstable: true },
      "Pixels--Gone": { unstable: true },
      "Pixels--Restless": h("r1"),
      "Pixels--Kept": h("k1"),
      "Spin--It": { unstable: true },
    });
    const text = summary(d, head, null, { base: main, again });
    expect(text).toContain("1 pictures changed, 0 added, 0 removed, 7 unstable");
    expect(text).toContain("Unstable (not counted as changed):");
    expect(text).toContain("- Kit/Pixels/Main (m): the second take drew main's picture, the first another");
    expect(text).toContain("- Kit/Pixels/Third (m): differs from one take to the next");
    expect(text).toContain("- Kit/Pixels/Shaky (m): two pictures in a row differ in the second take");
    expect(text).toContain("- Kit/Pixels/Broken (m): broken in the second take: Capture failed: timeout");
    expect(text).toContain("- Kit/Pixels/Gone (m): missing from the second take");
    expect(text).toContain("- Kit/Pixels/Restless (m): unstable on main, not compared");
    expect(text).toContain("- Kit/Spin/It (m): two pictures in a row differ");
  });

  test("where the two takes of an unstable picture differ: in the summary, and kept in main's manifest", () => {
    const box = { x: 243, y: 8, width: 4, height: 4, pixels: 16 };
    const head = manifest({
      ...Object.fromEntries(first.stories.map((s) => [s.id, s.shots])),
      "Spin--It": { m: { unstable: true, differs: { x: 0, y: 1, width: 2, height: 3, pixels: 5 } } },
    });
    const second = manifest({
      ...Object.fromEntries(again.stories.map((s) => [s.id, s.shots])),
      "Pixels--Main": { m: { ...h("m1"), differs: box } },
      "Pixels--Third": { m: { ...h("T2"), differs: box } },
      "Pixels--Shaky": { m: { unstable: true, differs: box } },
    });
    const d = compare(head, main, second);
    const shots = Object.fromEntries(kept(head, d, main, second).stories.map((s) => [s.id, s.shots.m]));
    expect(shots["Pixels--Third"]).toEqual({ unstable: true, differs: box });
    expect(shots["Pixels--Shaky"]).toEqual({ unstable: true, differs: box });
    expect(shots["Pixels--Main"]).toEqual({ unstable: true, differs: box });
    const text = summary(d, head, null, { base: main, again: second });
    expect(text).toContain(
      "- Kit/Pixels/Main (m): the second take drew main's picture, the first another: 16 pixels differ, in 4×4 at 243,8",
    );
    expect(text).toContain(
      "- Kit/Pixels/Third (m): differs from one take to the next: 16 pixels differ, in 4×4 at 243,8",
    );
    expect(text).toContain(
      "- Kit/Pixels/Shaky (m): two pictures in a row differ in the second take: 16 pixels differ, in 4×4 at 243,8",
    );
    expect(text).toContain("- Kit/Spin/It (m): two pictures in a row differ: 5 pixels differ, in 2×3 at 0,1");
  });

  test("a look an earlier run of main drew is no change, and is not pictured again", () => {
    const earlier = manifest({ "Pixels--Same": { m: h("S1") }, "Pixels--Main": { m: { unstable: true } } });
    const d = compare(first, main, undefined, [earlier]);
    expect(d.changed.map((x) => x.story)).not.toContain("Pixels--Same");
    expect(d.unstable).toContainEqual({ story: "Pixels--Same", mode: "m" });
    expect(summary(d, first, null, { base: main, seen: [earlier] })).toContain(
      "- Kit/Pixels/Same (m): main drew this look before",
    );
    const keeps = kept(first, d, main, undefined, [earlier]).stories.find((s) => s.id === "Pixels--Same");
    expect(keeps?.shots.m).toEqual(h("S1"));
  });

  test("a blank picture the second take did not repeat stays blank", () => {
    const flat = { hash: "F1", width: 10, height: 10, flat: true as const };
    const head = manifest({ "Glow--Soft": { m: flat } });
    const d = compare(head, manifest({ "Glow--Soft": { m: h("f1") } }), manifest({}));
    expect(d.unstable).toEqual([{ story: "Glow--Soft", mode: "m" }]);
    const keeps = kept(head, d, null, manifest({}));
    expect(keeps.stories[0]?.shots.m).toEqual({ unstable: true, flat: true });
    expect(summary(d, keeps, null)).toContain("Blank (one flat colour, the story draws nothing):\n- Kit/Glow/Soft (m)");
  });

  test("what main keeps, compared again without a second take, changes what comparing with it changed", () => {
    const flat = { hash: "F1", width: 10, height: 10, flat: true as const };
    const head = manifest({
      ...Object.fromEntries(first.stories.map((s) => [s.id, s.shots])),
      "Glow--Soft": { m: flat },
    });
    const withBlank = manifest({
      ...Object.fromEntries(main.stories.map((s) => [s.id, s.shots])),
      "Glow--Soft": { m: h("f1") },
    });
    const d = compare(head, withBlank, again);
    const redone = compare(kept(head, d, withBlank, again), withBlank);
    expect(redone.changed).toEqual(d.changed);
    expect(redone.state).toBe(d.state);
    expect(redone.unstable.map((x) => x.story).sort()).toEqual(d.unstable.map((x) => x.story).sort());
  });

  test("a second take from another environment is refused", () => {
    expect(() => compare(first, main, manifest({}, { ...ENV, fonts: "other" }))).toThrow();
  });
});

describe("a pull request that changes the stories' sample data", () => {
  // Main's app and content, then the pull request's: one more file in the Drive, in every one of these.
  const main = manifest({ "Drive--Grid": { m: h("g1") }, "Drive--List": { m: h("l1") }, "Menu--Open": { m: h("o1") } });
  const pull = manifest({ "Drive--Grid": { m: h("G2") }, "Drive--List": { m: h("L2") }, "Menu--Open": { m: h("o1") } });
  const both = (mainApp: Record<string, Shot>, mainData: Record<string, Shot>) => {
    const take = (shots: Record<string, Shot>) =>
      manifest(Object.fromEntries(Object.entries(shots).map(([id, shot]) => [id, { m: shot }])));
    return { mainApp: take(mainApp), mainData: take(mainData) };
  };
  const compared = (swapped?: Swapped) => compare(pull, main, undefined, [], true, swapped);
  const NONE = { newContent: [], mainContent: [], mixed: [] };

  test("both apps draw both contents alike: no change, listed apart", () => {
    const d = compared(
      both({ "Drive--Grid": h("G2"), "Drive--List": h("L2") }, { "Drive--Grid": h("g1"), "Drive--List": h("l1") }),
    );
    expect(d.changed).toEqual([]);
    expect(d.state).toBe("none");
    expect(d.sample).toEqual({
      only: [
        { story: "Drive--Grid", mode: "m" },
        { story: "Drive--List", mode: "m" },
      ],
      ...NONE,
    });
    const text = summary(d, pull, null);
    expect(text).toContain("\nNo picture changed. 2 stories only show new sample content.\n");
    expect(text).toEndWith("\nOnly new sample content (not counted as changed):\n- Kit/Drive/Grid\n- Kit/Drive/List\n");
  });

  test("main's app draws the new content differently: that picture is the before, the same content on both sides", () => {
    const d = compared(both({ "Drive--Grid": h("G1"), "Drive--List": h("L2") }, { "Drive--List": h("l1") }));
    expect(d.changed).toEqual([{ story: "Drive--Grid", mode: "m", before: "G1", after: "G2" }]);
    expect(d.state).toBe("changed");
    expect(d.sample).toEqual({ only: [{ story: "Drive--List", mode: "m" }], ...NONE, newContent: ["Drive--Grid"] });
    const text = summary(d, pull, null);
    expect(text).toContain("1 changed since `c0ffee`. 1 story only shows new sample content.");
    expect(text).toContain(
      "\n- Kit/Drive/Grid\n\nIn 1 of these, the picture before is main's app with this pull request's sample content, so only what the app changed differs.\n",
    );
  });

  // A story can draw anything: its own copy of a button the app made red, or a file too small for the new warning.
  test("main's app draws the new content alike and this pull request's app draws main's otherwise: that picture is the after, main's content on both sides", () => {
    const d = compared(
      both({ "Drive--Grid": h("G2"), "Drive--List": h("L2") }, { "Drive--Grid": h("g3"), "Drive--List": h("l1") }),
    );
    expect(d.changed).toEqual([{ story: "Drive--Grid", mode: "m", before: "g1", after: "g3" }]);
    expect(d.state).toBe("changed");
    expect(d.sample).toEqual({ only: [{ story: "Drive--List", mode: "m" }], ...NONE, mainContent: ["Drive--Grid"] });
    expect(summary(d, pull, null)).toContain(
      "\n- Kit/Drive/Grid\n\nIn 1 of these, the picture after is this pull request's app with main's sample content, because the new content does not show what the app changed.\n",
    );
  });

  test.each([
    [
      "breaks on main's app",
      { "Drive--Grid": { error: "storyThrewException: no such part" } },
      { "Drive--Grid": h("g1") },
    ],
    ["is unstable on main's app", { "Drive--Grid": { unstable: true } }, { "Drive--Grid": h("g1") }],
    ["is in no take", {}, {}],
    [
      "is drawn alike by main's app, and breaks on this pull request's app with main's content",
      { "Drive--Grid": h("G2") },
      { "Drive--Grid": { error: "no such row" } },
    ],
    [
      "is drawn alike by main's app, and not pictured on this pull request's app with main's content",
      { "Drive--Grid": h("G2") },
      {},
    ],
  ] as [string, Record<string, Shot>, Record<string, Shot>][])(
    "a story that %s is compared with main's picture, as any other, and the summary says so in one line",
    (_, mainApp, mainData) => {
      const d = compared(both({ "Drive--List": h("L2"), ...mainApp }, { "Drive--List": h("l1"), ...mainData }));
      expect(d.changed).toEqual([{ story: "Drive--Grid", mode: "m", before: "g1", after: "G2" }]);
      expect(d.state).toBe("changed");
      expect(d.sample).toEqual({ only: [{ story: "Drive--List", mode: "m" }], ...NONE, mixed: ["Drive--Grid"] });
      expect(summary(d, pull, null)).toContain(
        "\n- Kit/Drive/Grid\n\nIn 1 of these, the picture before is main's own with main's sample content: swapping the sample data could not tell new content from a change of the app.\n",
      );
    },
  );

  test("no take at all: everything is compared with main's pictures", () => {
    const { sample, ...d } = compared({ mainApp: null, mainData: null });
    expect(d).toEqual(compared());
    expect(sample).toEqual({ only: [], ...NONE, mixed: ["Drive--Grid", "Drive--List"] });
  });

  test("a story whose pictures went three ways is counted in each", () => {
    const at = (a: string, b: string, c: string) => manifest({ "Drive--Grid": { a: h(a), b: h(b), c: h(c) } });
    const d = compare(at("A2", "B2", "C2"), at("a1", "b1", "c1"), undefined, [], true, {
      mainApp: at("A1", "B2", "C2"),
      mainData: at("a1", "b3", "c1"),
    });
    expect(d.changed).toEqual([
      { story: "Drive--Grid", mode: "a", before: "A1", after: "A2" },
      { story: "Drive--Grid", mode: "b", before: "b1", after: "b3" },
    ]);
    expect(d.sample).toEqual({ only: [], newContent: ["Drive--Grid"], mainContent: ["Drive--Grid"], mixed: [] });
    expect(summary(d, at("A2", "B2", "C2"), null)).toContain(
      "\n- Kit/Drive/Grid\n\nIn 1 of these, the picture before is main's app with this pull request's sample content, so only what the app changed differs.\n\nIn 1 of these, the picture after is this pull request's app with main's sample content, because the new content does not show what the app changed.\n",
    );
  });

  test("a story with one picture the app changed counts as changed, with that picture alone", () => {
    const at = (light: string, dark: string) => manifest({ "Drive--Grid": { light: h(light), dark: h(dark) } });
    const d = compare(at("L2", "D2"), at("l1", "d1"), undefined, [], true, {
      mainApp: at("L2", "D1"),
      mainData: at("l1", "d3"),
    });
    expect(d.changed).toEqual([{ story: "Drive--Grid", mode: "dark", before: "D1", after: "D2" }]);
    expect(d.sample).toEqual({ only: [], ...NONE, newContent: ["Drive--Grid"] });
  });
});

test("too many unstable pictures: more than 1% and more than 5 of the run's own; main's, and main's earlier looks, left out", () => {
  const many = (n: number, shot: (i: number) => Shot) =>
    manifest(Object.fromEntries(Array.from({ length: n }, (_, i) => [`S--n${i}`, { m: shot(i) }])));
  const check = (head: Manifest, base: Manifest | null, again?: Manifest, seen: Manifest[] = []) =>
    tooUnstable(compare(head, base, again, seen), head, unstableReason(head, base, again, seen));
  const steady = many(200, (i) => h(`x${i}`));
  expect(
    check(
      many(200, (i) => (i < 5 ? { unstable: true } : h(`x${i}`))),
      steady,
    ),
  ).toBeNull();
  const six = many(200, (i) => (i < 6 ? { unstable: true } : h(`x${i}`)));
  expect(check(six, steady)).toEqual([
    expect.stringMatching(/^6 of 200 pictures are unstable, more than 1% of them: .* does not block the merge\./),
    ...[0, 1, 2, 3, 4, 5].map((i) => `- Kit/S/n${i} (m)`),
  ]);
  expect(
    check(
      many(1000, (i) => (i < 10 ? { unstable: true } : h(`x${i}`))),
      null,
    ),
  ).toBeNull();
  expect(
    check(
      many(1000, (i) => (i < 11 ? { unstable: true } : h(`x${i}`))),
      null,
    ),
  ).not.toBeNull();
  // Unstable on main as well as in this run's first take: main's.
  expect(
    check(
      six,
      many(200, (i) => (i === 0 ? { unstable: true } : h(`x${i}`))),
    ),
  ).toBeNull();
  // A sixth that seems changed: no more than a look main drew before, or the run's own when its second take drew main's.
  const changed = many(200, (i) => (i < 5 ? { unstable: true } : i === 5 ? h("y5") : h(`x${i}`)));
  expect(check(changed, steady, undefined, [many(200, (i) => h(i === 5 ? "y5" : `x${i}`))])).toBeNull();
  expect(check(changed, steady, manifest({ "S--n5": { m: h("x5") } }))).toHaveLength(7);
});

describe("the headline", () => {
  const d = compare(head, base);

  test("says what changed since the commit it was compared with", () => {
    const text = summary(d, head, null, { base });
    expect(text).toStartWith("## Pictures\n");
    expect(text).toContain("\n3 changed since `c0ffee`.\n");
  });

  test("the phone suite's has its own heading", () => {
    const text = summary(d, head, null, { base, suite: suiteOf("phone") });
    expect(text).toStartWith("## Phone pictures\n");
  });
});

test("the command: a push's second take, read from files", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-compare-"));
  try {
    const shaky = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`U--u${i}`, { m: { unstable: true as const } }]));
    const files = {
      head: manifest({ "A--x": { m: h("A1") }, "B--y": { m: h("B1") }, "C--z": { m: h("C1") }, ...shaky }),
      base: manifest({ "A--x": { m: h("a1") }, "B--y": { m: h("b1") }, "C--z": { m: h("c1") } }),
      again: manifest({ "A--x": { m: h("A1") }, "B--y": { m: h("B2") }, "C--z": { m: h("c1") } }),
    };
    for (const [name, m] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(m));
    const args = Object.keys(files).flatMap((name) => [`--${name}`, join(dir, `${name}.json`)]);
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "compare.ts"), ...args, "--out", join(dir, "out")]);
    expect(run.exitCode).toBe(0);
    const diff = JSON.parse(readFileSync(join(dir, "out", "diff.json"), "utf8"));
    expect(diff.changed).toEqual([{ story: "A--x", mode: "m", before: "a1", after: "A1" }]);
    expect(diff.unstable.map((x: { story: string }) => x.story)).toEqual(["B--y", "C--z", ...Object.keys(shaky)]);
    const shots = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8")).stories.map(
      (s: Manifest["stories"][number]) => s.shots.m,
    );
    expect(shots.slice(0, 3)).toEqual([h("A1"), { unstable: true }, { unstable: true }]);
    const text = readFileSync(join(dir, "out", "summary.md"), "utf8");
    expect(text).toContain("1 changed since `c0ffee`.");
    // Seven of eight is far more than a run may leave uncompared.
    expect(text).toContain("**7 of 8 pictures are unstable, more than 1% of them");
    expect(readFileSync(join(dir, "out", "unstable.txt"), "utf8")).toMatch(
      /^7 of 8 pictures are unstable.*\n- Kit\/B\/y \(m\)\n- Kit\/C\/z \(m\)\n(- Kit\/U\/u\d \(m\)\n){5}$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command: the takes with the sample data swapped count when sample data is among the files and its list is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-compare-"));
  try {
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    const run = (files: string) => {
      const out = join(dir, files.replaceAll(/\W/g, ""));
      const args = { head: "A1", base: "a1", "main-app": "A1", "main-data": "a1" };
      const ran = Bun.spawnSync([
        "bun",
        join(import.meta.dir, "compare.ts"),
        ...Object.entries(args).flatMap(([name, hash]) => [
          `--${name}`,
          file(`${name}.json`, JSON.stringify(manifest({ "A--x": { m: h(hash) } }))),
        ]),
        ...["--files", file("files.txt", files), "--out", out],
      ]);
      expect(ran.exitCode).toBe(0);
      return JSON.parse(readFileSync(join(out, "diff.json"), "utf8"));
    };
    expect(run("apps/web/src/Card.tsx\napps/web/test/fake-api.ts\n")).toMatchObject({
      changed: [],
      sample: { only: [{ story: "A--x", mode: "m" }] },
    });
    for (const files of ["apps/web/src/Card.tsx\n", "apps/web/test/fake-api.ts\nscripts/catalog/sample-data.ts\n"]) {
      const diff = run(files);
      expect(diff.changed).toEqual([{ story: "A--x", mode: "m", before: "a1", after: "A1" }]);
      expect(diff).not.toHaveProperty("sample");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command: a pull request's run with no base is not compared", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-compare-"));
  try {
    writeFileSync(join(dir, "head.json"), JSON.stringify(manifest({ "A--x": { m: h("A1") } })));
    const run = Bun.spawnSync([
      "bun",
      join(import.meta.dir, "compare.ts"),
      "--head",
      join(dir, "head.json"),
      "--pr",
      "--out",
      join(dir, "out"),
    ]);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "out", "diff.json"), "utf8")).state).toBe("not_compared");
    expect(readFileSync(join(dir, "out", "summary.md"), "utf8")).not.toContain("No picture changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
