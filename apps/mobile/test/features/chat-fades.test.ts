import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatScreenSource } from "./chat-screen-source";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

test("the composer's box fades in in a short band at its top, solid under its first line, unless the field is glass with nothing over it", () => {
  const wall = src("features/chat/ChatWallpaper.tsx");
  expect(wall).toContain("export const DOCK_FADE = 16;");
  // Over a background: clear to solid in the ground's first points (from the box's top, or where the box says its
  // ground starts on the glass), never down a third of the box.
  expect(wall).toContain('const UNDER_ALPHA = ["rgba(0,0,0,0)", "rgba(0,0,0,1)"];');
  expect(wall).toContain("const fadeFrom = useDerivedValue(() => vec(0, from ? from.get() : 0), [from]);");
  expect(wall).toContain("() => vec(0, (from ? from.get() : 0) + (fade ? fade.get() : DOCK_FADE)),");
  expect(wall).toContain("<LinearGradient start={fadeFrom} end={fadeTo} colors={UNDER_ALPHA} />");
  expect(wall).not.toContain("positions={[0, 0.3, 1]}");
  // On the page's own color: the band (`DOCK_FADE` unless the field is glass with nothing over it), then the page.
  const chat = chatScreenSource();
  expect(chat).toMatch(
    /<Animated\.View style=\{fadeBand\}>\s*<LinearGradient colors=\{\[withOpacity\(c\.bg, 0\), c\.bg\]\} style=\{styles\.grow\} \/>\s*<\/Animated\.View>/,
  );
  expect(chat).toContain("const fade = useSharedValue(DOCK_FADE);");
  expect(chat).toContain("const fadeBand = useAnimatedStyle(() => ({ height: fade.get() }));");
  expect(chat).not.toContain("locations={[0, 0.3, 1]}");
});

test("on iOS the conversation dissolves under the bar: a soft edge past it, its wash strong only behind the status bar", () => {
  const chat = chatScreenSource();
  // Drawn by the list under its floating day, which stays sharp over it; by the screen while the list is away or its
  // skeleton stands over it.
  expect(chat).toMatch(/\{topEdge \?\? null\}\s*<DayPill /);
  expect(chat).toContain("const edgeInList = !loading && listUp && !skeleton;");
  expect(chat).toContain("topEdge={edgeInList && !hasPin ? topEdge : null}");
  expect(chat).toContain("const topBand = headerHeight + TOP_EDGE_REACH;");
  expect(chat).toContain("const topHold = headerHeight > 0 ? insets.top / topBand : 0;");
  expect(chat).toContain('<EdgeBlur edge="top" color={c.bg} hold={topHold} style={{ top: 0, height: topBand }} />');
  // Over a background the blur alone, under the background's own band.
  expect(chat).toMatch(/<EdgeBlur edge="top" color=\{c\.bg\} hold=\{topHold\} wash=\{false\}[^>]*\/>\s*<WallpaperBand/);
  // Under the field the same blur, under the box's own ground, from a little over where that ground starts.
  expect(chat).toContain(
    "const edgeAt = useAnimatedStyle(() => ({ top: from.get() - EDGE_LEAD, height: EDGE_LEAD + fade.get() }));",
  );
  expect(chat).toContain(
    '<EdgeBlur edge="bottom" color={c.bg} hold={0} wash={false} style={StyleSheet.absoluteFill} />',
  );
  const wall = src("features/chat/ChatWallpaper.tsx");
  expect(wall).toContain('const BAND_ALPHA = ["rgba(0,0,0,1)", "rgba(0,0,0,1)", "rgba(0,0,0,0)"];');
  expect(wall).toContain("positions={[0, from, 1]}");
});

test("on Android the top is Material 3's opaque bar: a solid band in the bars' tone, exactly the bar's height", () => {
  const chat = chatScreenSource();
  expect(chat).toContain('const OPAQUE_BAR = Platform.OS === "android";');
  expect(chat).toMatch(
    /const barBand = OPAQUE_BAR \? \(\s*<View pointerEvents="none" style=\{\[styles\.topFade, \{ height: headerHeight, backgroundColor: c\.chrome \}\]\} \/>\s*\) : null;/,
  );
  // In place of both the soft edge and a background's band (over a background too, no edge under it); iOS keeps them.
  expect(chat).toContain("const topEdge = OPAQUE_BAR ? null : walled && wallSize ? (");
  expect(chat).toContain("const underBar = hasPin ? null : OPAQUE_BAR ? barBand : edgeInList ? null : topEdge;");
  expect(chat).toContain("band={topBand}");
  // A pinned mission's card stands under the same band, the first thing in its box under the bar.
  expect(chat).toMatch(/paddingTop: headerHeight \}\}>\s*\{barBand\}/);
});
