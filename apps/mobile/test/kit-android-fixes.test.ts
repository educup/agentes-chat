import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
/** A function's text, from its signature to the next top-level declaration. */
const body = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  return source.slice(from, source.indexOf(end, from + start.length));
};

describe("the kit on Android and iOS alike", () => {
  test("Android's touch feedback is the system's own, never the vibration motor, and nothing on phones without it", () => {
    const haptics = src("ui/haptics.ts");
    expect(haptics).toContain("Haptics.performAndroidHapticsAsync(haptic as Haptics.AndroidHaptics).catch(() => {});");
    // A constant newer than the phone plays nothing: no discordant stand-in (and expo-haptics rejects it anyway).
    expect(haptics).toContain('"segment-tick": 34,');
    expect(haptics).toContain('"toggle-on": 34,');
    expect(haptics).toContain('"toggle-off": 34,');
    expect(haptics).toContain("confirm: 30,");
    expect(haptics).toContain("reject: 30,");
    expect(haptics).toContain("if (since !== undefined && ANDROID_API < since) return;");
    expect(haptics).not.toContain("since.older");
    // Every kind but the plain tap answers on Android before the iOS generators (impact, selection, notification).
    const kinds = body(haptics, "export const haptics = {", "\n};");
    for (const [kind, android] of [
      ["firm", 'android("virtual-key")'],
      ["medium", 'android("long-press")'],
      ["selection", 'android("segment-tick")'],
      ["toggle", 'android(on ? "toggle-on" : "toggle-off")'],
      ["success", 'android("confirm")'],
      ["warning", 'android("reject")'],
      ["error", 'android("reject")'],
    ] as const) {
      const one = body(kinds, `  ${kind}: (`, "\n  },");
      expect({ kind, android: one.includes(`if (ANDROID) return ${android};`) }).toEqual({ kind, android: true });
    }
    // A plain tap (a press, a send) plays nothing on Android, as Material's presses don't.
    const light = body(kinds, "  light: () => {", "\n  },");
    expect(light).toMatch(/light: \(\) => \{\n {4}if \(ANDROID\) return;\n/);
    expect(light).not.toContain("context-click");
  });

  test("a press reaches as far as its hitSlop on iOS too: the wrapper around the Pressable carries it", () => {
    expect(src("ui/PressScale.tsx")).toContain(
      "<Animated.View hitSlop={rest.hitSlop} style={[style, animated, bounded && rounds(style) ? styles.clip : null]}>",
    );
  });

  test("Android presses draw Material's ripple, never a scale or a tap's haptic", () => {
    const press = src("ui/PressScale.tsx");
    expect(press).toContain("haptic = !ANDROID,");
    expect(press).toContain("android_ripple={rippleOf(ripple?.color ?? colors.ripple, {");
    expect(press).toContain("if (!ANDROID) k.value = reducedMotion ? 1 : withTiming(1, PRESS_IN);");
    expect(press).toContain("if (!ANDROID) k.value = reducedMotion ? 0 : withTiming(0, PRESS_OUT);");
    // React Native's ripple is a rectangle: a rounded control clips it to its corners, a borderless one is a circle.
    expect(press).toContain("const bounded = ANDROID && !ripple?.borderless;");
    expect(press).toContain("contentStyle, bounded && rounds(contentStyle) ? styles.clip : null]");
    // A row ripples whole, nothing lit or held; a rounded one keeps its corner.
    const row = src("ui/RowPressable.tsx");
    expect(row).toContain("const lights = light && !ANDROID;");
    expect(row).toContain("android_ripple={rippleOf(colors.ripple, radius === undefined ? {} : { foreground: true })}");
    expect(row).toContain(
      "style={ANDROID && radius !== undefined ? [style, { borderRadius: radius }, styles.clip] : style}",
    );
    // A button's ripple is its words' color; disabled, the web's look: a primary faded, the others faint on a plate.
    const button = src("ui/Button.tsx");
    expect(button).toContain(
      "ripple={{ color: textColor === colors.ink ? colors.ripple : withAlpha(textColor, RIPPLE_ALPHA) }}",
    );
    expect(button).toContain("return { fill: colors.plate, text: colors.faint };");
    expect(button).toContain("const fades = disabled && (primary || !ANDROID);");
    expect(button).toContain("opacity: fades ? 0.5 : 1,");
    // A text button's 12 at its sides, pulled back outside so its words stay where the text above starts.
    expect(button).toContain("const TEXT_PAD = 12;");
    expect(button).toContain("pullBack ? { marginHorizontal: -TEXT_PAD } : null,");
    // The icon button's 24 glyph (20 small), and 38% when disabled.
    const icon = src("ui/IconButton.tsx");
    expect(icon).toContain("size={small ? 20 : 24}");
    expect(icon).toContain("off: { opacity: 0.38 },");
    // The row's word and the option tile: Material's label, a capsule and a card corner, no tick.
    expect(src("ui/RowAction.tsx")).toContain('{ ...systemText("subhead", weights.medium), letterSpacing: 0.1 }');
    expect(src("ui/RowAction.tsx")).toContain("hitSlop={(TOUCH - ROW_H) / 2}");
    expect(src("ui/OptionTile.tsx")).toContain('material: { borderRadius: 12, overflow: "hidden" },');
  });

  test("a bar's buttons on Android stand side by side with no container around them (Material 3's top app bar)", () => {
    const bar = src("ui/headerActions.tsx");
    const capsule = body(bar, "export function HeaderCapsule(", "\n}\n");
    // iOS draws its own capsule; Android's actions are icon buttons in a plain row, with no space between them.
    expect(capsule).toContain("if (IOS) return <>{children}</>;");
    expect(capsule).toContain("return <View style={styles.row}>{children}</View>;");
    expect(bar).toContain('row: { flexDirection: "row", alignItems: "center" },');
    // No opaque plate, ring or shadow around them, and so no room kept for those inside the bar's clipping view.
    for (const gone of ["glassSolid", "usePlateEdge", "PLATE_EDGE_ROOM", "edgeRoom"]) {
      expect({ gone, there: bar.includes(gone) }).toEqual({ gone, there: false });
    }
    expect(src("ui/index.ts")).toContain(
      'export { ICON_BUTTON_SIZE, IconButton, type IconButtonProps } from "./IconButton";',
    );
  });

  test("the formatting bar's outline isn't cut along its top by its scroll view; the bar stays where it was", () => {
    const composer = src("ui/Composer.tsx");
    expect(composer).toContain("formatBleed: { marginHorizontal: -10, marginTop: -2 },");
    expect(composer).toContain("formatRow: { paddingHorizontal: 10, paddingTop: 2, paddingBottom: 8 },");
  });

  test("a tab root's pull on Android comes down under the clear bar, in the theme's colors", () => {
    const screen = src("ui/LargeTitleScreen.tsx");
    const drawn = screen.slice(screen.indexOf("function DrawnTitleScreen("));
    expect(drawn).toContain(
      "{ progressViewOffset: headerHeight, colors: [colors.ink], progressBackgroundColor: colors.raised }",
    );
    // Only on Android: iOS keeps its inset list and its hidden wheel.
    expect(drawn).toMatch(/\{\.\.\.\(IOS\s*\?\s*\{\}\s*:\s*\{ progressViewOffset: headerHeight/);
  });

  test("the app's Light/Dark choice reaches the system: keyboard, menus, sheets; Android's window under the screens", () => {
    const theme = src("ui/theme.tsx");
    expect(theme).toContain('Appearance.setColorScheme(preference === "system" ? "unspecified" : preference);');
    expect(theme).toContain('if (Platform.OS === "android") SystemUI.setBackgroundColorAsync(bg).catch(() => {});');
  });

  test("a drag down a form puts the keyboard away on Android too (React Native's 'interactive' is iOS only)", () => {
    expect(src("ui/auth/AuthScaffold.tsx")).toContain(
      'export const DRAG_DISMISS = Platform.OS === "ios" ? "interactive" : "on-drag";',
    );
    for (const file of ["ui/auth/AuthScaffold.tsx", "features/settings/parts.tsx"]) {
      const s = src(file);
      expect({ file, drag: s.includes("keyboardDismissMode={DRAG_DISMISS}") }).toEqual({ file, drag: true });
      expect({ file, iosOnly: s.includes('keyboardDismissMode="interactive"') }).toEqual({ file, iosOnly: false });
    }
  });
});
