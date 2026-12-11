import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  APP_TEXT_SCALE,
  CHROME_MAX_SCALE,
  capsMiddle,
  countBadge,
  countStyle,
  initialText,
  leadBox,
  ownTracking,
  readingMiddle,
  scaleMetrics,
  type TextVariant,
  type TypeStyle,
  typeScale,
  typeStyle,
  variantMetrics,
  weightOf,
  weightOn,
  weights,
} from "../src/ui/type-scale";

/** Material 3's type roles (TypeScaleTokens): size and line (sp), weight, tracking (sp). */
const M3 = {
  headlineMedium: { fontSize: 28, lineHeight: 36, fontWeight: "400", letterSpacing: 0 },
  titleLarge: { fontSize: 22, lineHeight: 28, fontWeight: "400", letterSpacing: 0 },
  titleLargeEmphasized: { fontSize: 22, lineHeight: 28, fontWeight: "500", letterSpacing: 0 },
  titleMedium: { fontSize: 16, lineHeight: 24, fontWeight: "500", letterSpacing: 0.15 },
  titleSmall: { fontSize: 14, lineHeight: 20, fontWeight: "500", letterSpacing: 0.1 },
  bodyLarge: { fontSize: 16, lineHeight: 24, fontWeight: "400", letterSpacing: 0.5 },
  bodyMedium: { fontSize: 14, lineHeight: 20, fontWeight: "400", letterSpacing: 0.25 },
  bodySmall: { fontSize: 12, lineHeight: 16, fontWeight: "400", letterSpacing: 0.4 },
  labelLarge: { fontSize: 14, lineHeight: 20, fontWeight: "500", letterSpacing: 0.1 },
  labelMedium: { fontSize: 12, lineHeight: 16, fontWeight: "500", letterSpacing: 0.5 },
  labelSmall: { fontSize: 11, lineHeight: 16, fontWeight: "500", letterSpacing: 0.5 },
} as const;

const VARIANTS: TextVariant[] = [
  "display",
  "display2",
  "title2",
  "title3",
  "title",
  "body",
  "callout",
  "subhead",
  "small",
  "footnote",
  "label",
  "caption",
  "cardTitle",
  "cardKind",
];

const STYLES: TypeStyle[] = [
  "largeTitle",
  "title1",
  "title2",
  "title3",
  "headline",
  "body",
  "callout",
  "subhead",
  "footnote",
  "caption",
  "caption2",
];

describe("native type scale", () => {
  test("iOS follows the HIG text styles at the default Dynamic Type size", () => {
    const ios = typeScale("ios");
    const sizes = Object.fromEntries(STYLES.map((s) => [s, [ios[s].fontSize, ios[s].lineHeight]]));
    expect(sizes).toEqual({
      largeTitle: [34, 41],
      title1: [28, 34],
      title2: [22, 28],
      title3: [20, 25],
      headline: [17, 22],
      body: [17, 22],
      callout: [16, 21],
      subhead: [15, 20],
      footnote: [13, 18],
      caption: [12, 16],
      caption2: [11, 13],
    });
    expect(ios.headline.fontWeight).toBe(weights.semibold);
    expect(ios.body.fontWeight).toBe(weights.regular);
  });

  test("Android follows Material 3: every style one of its roles, in the role's weight and tracking", () => {
    expect(typeScale("android")).toEqual({
      largeTitle: M3.headlineMedium,
      title1: M3.headlineMedium,
      title2: M3.titleLarge,
      title3: M3.titleLarge,
      headline: M3.titleMedium,
      body: M3.bodyLarge,
      callout: M3.bodyLarge,
      subhead: M3.bodyMedium,
      footnote: M3.bodySmall,
      caption: M3.bodySmall,
      caption2: M3.labelSmall,
    });
    // iOS sets no tracking of its own.
    for (const s of STYLES)
      expect({ s, tracked: "letterSpacing" in typeScale("ios")[s] }).toEqual({ s, tracked: false });
  });

  test("Android has no semibold: a weight over a style is the role of its size in that weight", () => {
    expect(weightOn("android", weights.semibold)).toBe(weights.medium);
    expect(weightOn("android", weights.bold)).toBe(weights.bold);
    expect(weightOn("ios", weights.semibold)).toBe(weights.semibold);
    // A button's, a chip's or a segment's words (subhead and footnote in semibold) are label large and label medium.
    expect(typeStyle("android", "subhead", weights.semibold)).toEqual(M3.labelLarge);
    expect(typeStyle("android", "footnote", weights.semibold)).toEqual(M3.labelMedium);
    expect(typeStyle("android", "caption", weights.semibold)).toEqual(M3.labelMedium);
    expect(typeStyle("android", "headline", weights.semibold)).toEqual(M3.titleMedium);
    expect(typeStyle("android", "body", weights.medium)).toEqual(M3.titleMedium);
    expect(typeStyle("android", "title3", weights.semibold)).toEqual(M3.titleLargeEmphasized);
    // Bold stays for emphasis, on the same role's tracking; regular is the body role again.
    expect(typeStyle("android", "body", weights.bold)).toEqual({ ...M3.titleMedium, fontWeight: weights.bold });
    expect(typeStyle("android", "headline", weights.regular)).toEqual(M3.bodyLarge);
    for (const s of STYLES)
      for (const w of Object.values(weights))
        expect({ s, w, drawn: typeStyle("android", s, w).fontWeight }).not.toEqual({ s, w, drawn: weights.semibold });
  });

  test("a weight written any way React Native takes it reads as one of the scale's", () => {
    for (const w of ["600", 600, "semibold"]) expect(weightOf(w)).toBe(weights.semibold);
    for (const w of ["700", 700, "bold"]) expect(weightOf(w)).toBe(weights.bold);
    for (const w of ["400", 400, "normal", "regular"]) expect(weightOf(w)).toBe(weights.regular);
    for (const w of ["500", 500, "medium"]) expect(weightOf(w)).toBe(weights.medium);
    expect(weightOf(undefined)).toBeUndefined();
    expect(weightOf("300")).toBeUndefined();
  });

  test("every style leaves room for its glyphs and steps down in size", () => {
    for (const os of ["ios", "android"] as const) {
      const scale = typeScale(os);
      for (const s of STYLES) expect(scale[s].lineHeight).toBeGreaterThanOrEqual(scale[s].fontSize);
      const order: TypeStyle[] = [
        "largeTitle",
        "title1",
        "title2",
        "title3",
        "body",
        "callout",
        "subhead",
        "caption",
        "caption2",
      ];
      for (let i = 1; i < order.length; i++)
        expect(scale[order[i] as TypeStyle].fontSize).toBeLessThanOrEqual(scale[order[i - 1] as TypeStyle].fontSize);
    }
  });

  test("a weight override keeps the size (labels: footnote semibold)", () => {
    expect(typeStyle("ios", "footnote", weights.semibold)).toEqual({
      fontSize: 13,
      lineHeight: 18,
      fontWeight: weights.semibold,
    });
    expect(typeStyle("ios", "footnote")).toBe(typeScale("ios").footnote);
  });

  test("dense chrome grows, but less than body text", () => {
    expect(CHROME_MAX_SCALE).toBeGreaterThan(1);
    expect(CHROME_MAX_SCALE).toBeLessThanOrEqual(1.5);
  });

  test("a count is semibold on iOS and medium on Android", () => {
    expect(countStyle(14, weights.semibold, "android").fontWeight).toBe(weights.medium);
    expect(countStyle(14, undefined, "android").fontWeight).toBe(weights.medium);
    expect(countStyle(14, weights.bold, "android").fontWeight).toBe(weights.bold);
    expect(countStyle(14).fontWeight).toBe(weights.semibold);
  });
});

describe("the text variants", () => {
  const metrics = (os: "ios" | "android") => Object.fromEntries(VARIANTS.map((v) => [v, variantMetrics(os, v)]));

  test("iOS keeps the HIG's sizes, with its bold large titles and semibold labels", () => {
    const at = (fontSize: number, lineHeight: number, fontWeight: string) => ({ fontSize, lineHeight, fontWeight });
    expect(metrics("ios")).toEqual({
      display: at(34, 41, weights.bold),
      display2: at(28, 34, weights.bold),
      title2: at(22, 28, weights.semibold),
      title3: at(20, 25, weights.semibold),
      title: at(17, 22, weights.semibold),
      body: at(17, 22, weights.regular),
      callout: at(16, 21, weights.regular),
      subhead: at(15, 20, weights.regular),
      small: at(15, 20, weights.regular),
      footnote: at(13, 18, weights.regular),
      label: at(13, 18, weights.semibold),
      caption: at(12, 16, weights.regular),
      cardTitle: at(15, 20, weights.semibold),
      cardKind: at(13, 18, weights.semibold),
    });
  });

  test("Android: each variant one of Material 3's roles, the titles regular and the labels medium", () => {
    expect(metrics("android")).toEqual({
      display: M3.headlineMedium,
      display2: M3.headlineMedium,
      title2: M3.titleLarge,
      // A list's section and a day's heading: Material 3 has nothing between the 22 of the bar's title and 16.
      title3: M3.titleMedium,
      title: M3.titleMedium,
      body: M3.bodyLarge,
      callout: M3.bodyLarge,
      subhead: M3.bodyMedium,
      small: M3.bodyMedium,
      footnote: M3.bodySmall,
      // An action said as a word.
      label: M3.labelLarge,
      caption: M3.bodySmall,
      cardTitle: M3.titleSmall,
      cardKind: M3.labelMedium,
    });
  });

  test("a size of its own takes Material 3's tracking for that size on Android; a font of its own, none", () => {
    const body = variantMetrics("android", "body");
    // The conversation's words (17/24 at the default step) over body large: none of its 0.5, which is 16's.
    expect(ownTracking("android", body, { fontSize: 17 })).toEqual({ ...M3.bodyLarge, letterSpacing: 0 });
    // Its own size on Material's scale keeps that size's tracking, whatever the variant.
    expect(ownTracking("android", variantMetrics("android", "caption"), { fontSize: 16 }).letterSpacing).toBe(0.5);
    expect(ownTracking("android", variantMetrics("android", "small", weights.medium), { fontSize: 14 })).toEqual(
      M3.labelLarge,
    );
    // No size of its own: the variant's role as it is.
    expect(ownTracking("android", body, {})).toBe(body);
    expect(ownTracking("android", body, null)).toBe(body);
    // A font of its own keeps that font's spacing, on both systems.
    expect(ownTracking("android", body, { fontSize: 15, fontFamily: "mono" })).not.toHaveProperty("letterSpacing");
    expect(ownTracking("ios", variantMetrics("ios", "body"), { fontFamily: "mono" })).not.toHaveProperty(
      "letterSpacing",
    );
    // iOS's tracking is the system font's own at any size.
    const iosBody = variantMetrics("ios", "body");
    expect(ownTracking("ios", iosBody, { fontSize: 19 })).toBe(iosBody);
  });

  test("Android: a weight a text sets over its variant makes the variant that role in that weight", () => {
    expect(variantMetrics("android", "body", weights.semibold)).toEqual(M3.titleMedium);
    expect(variantMetrics("android", "small", weights.semibold)).toEqual(M3.labelLarge);
    expect(variantMetrics("android", "caption", weights.medium)).toEqual(M3.labelMedium);
    expect(variantMetrics("android", "title", weights.bold)).toEqual({ ...M3.titleMedium, fontWeight: weights.bold });
    expect(variantMetrics("android", "body")).toBe(variantMetrics("android", "body"));
  });

  test("Text draws a semibold set on its own style as medium on Android, and leaves iOS's style alone", () => {
    const text = readFileSync(join(import.meta.dir, "../src/ui/Text.tsx"), "utf8");
    expect(text).toContain('const own = appScale === 1 && os === "ios" ? null : StyleSheet.flatten(style);');
    expect(text).toContain('const weight = os === "android" ? weightOf(own?.fontWeight) : undefined;');
    expect(text).toContain("const role = variantMetrics(os, variant, weight);");
    // The roles' tracking is the system font's: code's mono or a document's font keeps its own (`ownTracking`).
    expect(text).toContain("const base = ownTracking(os, role, own);");
    expect(text).toContain(
      "style={[LINE_BOX, sized, { color }, style, line, weight === weights.semibold ? MEDIUM : null]}",
    );
    expect(text).toContain("const MEDIUM: TextStyle = { fontWeight: weights.medium };");
  });
});

test("an icon beside text centers a hair under the line's middle, where the small letters are", () => {
  // The list preview (15.5/21): 10.5 is the line's middle; the eye reads the letters ~1.2 pt lower.
  expect(readingMiddle(15.5, 21)).toBeCloseTo(11.74, 2);
  expect(readingMiddle(17, 22)).toBeGreaterThan(11);
  expect(readingMiddle(17, 22)).toBeLessThan(13);
});

test("a line's lead, an icon or a maker's mark in its place, centers on the first line where the eye reads it", () => {
  // The computer setup sheet's lines (small: 15/20 on iOS), with a 16 pt icon or the 14 pt Claude mark.
  const line = { height: 20, middle: readingMiddle(15, 20) };
  for (const size of [14, 16]) {
    const box = leadBox(line, size);
    expect(box.paddingTop + size / 2).toBeCloseTo(line.middle, 6);
    expect(box.height).toBe(20);
  }
  // Taller than the line: from its top, the box as tall as the lead.
  expect(leadBox(line, 28)).toEqual({ paddingTop: 0, height: 28 });
});

test("a row's switch beside words that may wrap sits level with the label's line, the row no taller for it", () => {
  // From the line's top (`leadBox`) the 28 pt switch hung 3 pt under a one-line label and made the row 58 tall.
  const src = (f: string) => readFileSync(join(import.meta.dir, "../src", f), "utf8");
  expect(src("ui/Grouped.tsx")).toContain(
    "{ marginTop: line.middle - SWITCH_H / 2, marginBottom: line.height - line.middle - SWITCH_H / 2 }",
  );
  expect(src("ui/Grouped.tsx")).toContain("<View style={switchOnLine}>");
  expect(src("features/shared/parts.tsx")).not.toContain("<View style={onLine(28)}>");
});

test("an icon's tile beside words that may wrap sits on the label's first line in every row, the row no taller for it", () => {
  // Only tree rows did: elsewhere the 30 pt tile stood at the row's top, its middle 4 pt under a one-line label's, and
  // the row was 60 tall instead of 52 (an agent's "Who can talk" row).
  const grouped = readFileSync(join(import.meta.dir, "../src/ui/Grouped.tsx"), "utf8");
  expect(grouped).toContain(
    "const tileOnLine = line\n    ? { marginTop: line.middle - TILE / 2, marginBottom: line.height - line.middle - TILE / 2 }",
  );
  expect(grouped).not.toContain("depth > 0 && line");
  // The tile's box takes the line's height: 15 above, the 22 pt line, 15 under, as a one-line row's 52.
  const line = { height: 22, middle: readingMiddle(17, 22) };
  const tile = 30;
  const box = tile + (line.middle - tile / 2) + (line.height - line.middle - tile / 2);
  expect(box).toBeCloseTo(line.height, 6);
  expect(15 + box + 15).toBeCloseTo(52, 6);
});

test("a mark beside words (an orbit, the waiting mark) centres on the capitals, the line's middle, not lower", () => {
  // The work line (small: 15/20) with its 12 pt orbit: on the capitals it starts 4 pt down; where the eye reads the
  // small letters it sat 1.2 pt lower, and the words read higher than it.
  const line = { height: 20, middle: capsMiddle(20) };
  const box = leadBox(line, 12);
  expect(box.paddingTop + 12 / 2).toBe(10);
  expect(box).toEqual({ paddingTop: 4, height: 20 });
  expect(readingMiddle(15, 20) - capsMiddle(20)).toBeCloseTo(1.2, 6);
  // A task's state under a task's screen's head (footnote 13/18) with its 16 pt mark box.
  expect(leadBox({ height: 18, middle: capsMiddle(18) }, 16)).toEqual({ paddingTop: 1, height: 18 });
  // Every orbit led by a `LineIcon` is a mark, whatever wraps it inside (a step's cross-fade), and a `Note`'s own mark
  // (the work under way) too.
  const src = (f: string) => readFileSync(join(import.meta.dir, "../src", f), "utf8");
  expect(src("ui/LineIcon.tsx")).toContain("leadBox(mark ? { ...line, middle: capsMiddle(line.height) } : line, size)");
  const unmarked = /<LineIcon(?![^>]*\bmark\b)[^>]*[^/]>((?:(?!<\/LineIcon>)[\s\S])*)<\/LineIcon>/g;
  for (const f of [
    "features/chat/ConsultationScreen.tsx",
    "features/chat/WorkLine.tsx",
    "features/auth/AskWaiting.tsx",
    "features/auth/SignInScreen.tsx",
    "features/issues/IssueScreen.tsx",
    "features/task-manager/parts.tsx",
    "features/missions/MissionScreen.tsx",
    "features/computer/Cover.tsx",
  ])
    for (const [, inside] of src(f).matchAll(unmarked)) expect(inside).not.toMatch(/<(PixelOrbit|TaskMark|WaitMark)\b/);
  expect(src("features/ai/parts.tsx")).toContain('<LineIcon variant="small" size={15} mark>');
  // An event's own mark (the waiting square, the stop square) is a pixel mark; the cover's orbit leads its words'
  // first line, where a long name wraps them.
  expect(src("ui/EventPill.tsx")).toMatch(/<LineIcon size=\{MARK\} variant="small" mark>\s*\{mark\}/);
  expect(src("features/computer/Cover.tsx")).toMatch(/<LineIcon variant="subhead" size=\{16\} mark>\s*<PixelOrbit/);
  expect(src("features/computer/Cover.tsx")).toContain('row: { flexDirection: "row", alignItems: "flex-start"');
});

describe("count badge", () => {
  test("the number's line is the pill's height, centred both ways, Android's font padding off, even sides", () => {
    for (const size of [10, 12, 14]) {
      const { box, text } = countBadge(size);
      expect(text.lineHeight).toBe(box.minHeight);
      expect(box.minWidth).toBe(box.minHeight);
      expect([box.alignItems, box.justifyContent, text.textAlign, text.textAlignVertical]).toEqual([
        "center",
        "center",
        "center",
        "center",
      ]);
      expect(text.includeFontPadding).toBe(false);
      expect(box).not.toHaveProperty("paddingLeft");
      expect(box).not.toHaveProperty("paddingTop");
    }
  });

  test("a face's initial is one line the tile's height, centred both ways, as a count sits in its pill", () => {
    for (const size of [24, 32, 40]) {
      const text = initialText(size);
      expect(text).toEqual({
        fontSize: size * 0.42,
        lineHeight: size,
        includeFontPadding: false,
        textAlign: "center",
        textAlignVertical: "center",
      });
    }
    // A tile whose letter keeps its own size (a maker without a mark, a voter) is centred the same way.
    expect(initialText(30, 13)).toMatchObject({ fontSize: 13, lineHeight: 30, includeFontPadding: false });
  });

  test("every tile with an initial on the phone draws it that way", () => {
    const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
    expect(src("agent/PersonAvatar.tsx")).toContain("...initialText(size)");
    expect(src("ui/ProviderLogo.tsx")).toContain("...initialText(box, INITIAL_SIZE[size])");
    // A vote's voters are their faces (the photo, else PersonAvatar's initial), never a letter of the poll's own.
    const poll = src("features/blocks/PollCard.tsx");
    expect(poll).toContain('<Face who={{ type: "person", id: v }} size={20} />');
    expect(poll).not.toContain(".slice(0, 1)");
  });
});

describe("the person's text size, for the whole app", () => {
  test("each step is about 2 points on the 17 body, the default unchanged", () => {
    const body = typeScale("ios").body;
    const sizes = (["xs", "sm", "md", "lg", "xl"] as const).map(
      (step) => scaleMetrics(body.fontSize, body.lineHeight, APP_TEXT_SCALE[step]).fontSize,
    );
    expect(sizes).toEqual([13, 15, 17, 19, 21]);
    expect(scaleMetrics(15, 20, APP_TEXT_SCALE.md)).toEqual({ fontSize: 15, lineHeight: 20 });
  });

  test("a style keeps its own line ratio, in whole points", () => {
    expect(scaleMetrics(17, 22, APP_TEXT_SCALE.lg)).toEqual({ fontSize: 19, lineHeight: 25 });
    expect(scaleMetrics(13, 18, APP_TEXT_SCALE.xl)).toEqual({ fontSize: 16, lineHeight: 22 });
  });

  test("on Android a grown style keeps its role's weight and tracking", () => {
    const body = typeScale("android").body;
    expect({ ...body, ...scaleMetrics(body.fontSize, body.lineHeight, APP_TEXT_SCALE.lg) }).toEqual({
      fontSize: 18,
      lineHeight: 27,
      fontWeight: weights.regular,
      letterSpacing: 0.5,
    });
  });

  test("Text grows its variant, never a size set on purpose, and a cap bounds both together", () => {
    const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
    const text = src("ui/Text.tsx");
    expect(text).toContain("const fixed = own?.fontSize != null || (cap != null && cap > 0 && cap <= 1);");
    expect(text).toContain("Math.max(1, cap / k)");
    expect(src("providers/AppProviders.tsx")).toContain("<TextScaleProvider size={textSizeOf(org?.chatPrefs)}>");
  });
});
