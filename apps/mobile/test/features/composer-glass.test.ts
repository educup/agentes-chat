import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dockGroundTop } from "../../src/features/chat/dock-height";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

/** A one-line field (48) under the box's 6, over the home indicator's 34: the dock with nothing over the field. */
const BOX = { top: 6, line: 48, pad: 34 };
const ground = (box: number, row: number) => dockGroundTop(box, row, BOX.pad, BOX.top, BOX.line);

describe("the message field is the system's Liquid Glass on iOS 26 and later", () => {
  test("where the system has the glass, in a phone's window: wide windows, older iOS and Android keep their field", () => {
    const composer = src("ui/Composer.tsx");
    expect(composer).toContain("const LIQUID = liquidHere;");
    expect(composer).toMatch(
      /export function useFieldGlass\(\): boolean \{\s*const wide = useWide\(\);\s*return LIQUID && !wide;/,
    );
    // The field, the voice take's row and the dock read it once each; the "+" is told by the field.
    expect(composer).toContain("const glass = useFieldGlass();");
    expect(src("features/voice/useVoiceComposer.tsx")).toContain("const glass = useFieldGlass();");
    expect(src("features/chat/screen/ChatDock.tsx")).toContain("const glass = useFieldGlass();");
    expect(src("features/chat/screen/parts.tsx")).toContain("const glass = useFieldGlass();");
  });

  test("the field, the '+', a voice take's bar and the formatting bar stand on the glass there, and nowhere else", () => {
    const composer = src("ui/Composer.tsx");
    // One glass for them all: the system's (`Glass liquid`), its own press off (the "+" keeps the kit's), as round as
    // what it is under, and nothing at all off the glass.
    const glass = composer.slice(
      composer.indexOf("export function FieldGlass("),
      composer.indexOf("/** Out of sight as a held take comes in"),
    );
    expect(glass).toContain("if (!on) return null;");
    expect(glass).toMatch(/<Glass\s+liquid\s+interactive=\{false\}/);
    // Not clipped to its box: the glass's own shadow sets it off a plain page.
    expect(glass).toContain('{ borderRadius: radius, overflow: "visible", pointerEvents: "none" }');
    expect(composer.match(/<FieldGlass on=\{glass\} radius=\{FIELD \/ 2\} \/>/g)).toHaveLength(3);
    expect(composer).toContain("<FieldGlass on={glass} radius={(SEND + 8) / 2} />");
    // On the glass the field has no surface of its own; Android's tonal fill and the raised capsule stay elsewhere.
    expect(composer).toMatch(
      /ANDROID\s+\? \{ backgroundColor: colors\.chrome \}\s+: glass\s+\? GLASS_SURFACE\s+: \{ backgroundColor: colors\.raised, boxShadow: FIELD_SHADOW\(colors\.separator\) \};/,
    );
    expect(composer).toContain("const GLASS_SURFACE: ViewStyle = {};");
    expect(composer).toMatch(
      /glass \? null : \{ backgroundColor: colors\.raised, boxShadow: `\$\{shadows\.e1\}, \$\{shadows\.top\}` \},/,
    );
  });

  test("under the glass, cut to its shape, a blur takes the words of what passes behind: its colors show, never its words", () => {
    const composer = src("ui/Composer.tsx");
    const glass = composer.slice(
      composer.indexOf("export function FieldGlass("),
      composer.indexOf("/** Out of sight as a held take comes in"),
    );
    // The blur first, under the glass, clipped to the same round shape; the glass over it keeps its shadow outside.
    expect(glass.indexOf("<BlurView")).toBeGreaterThan(-1);
    expect(glass.indexOf("<BlurView")).toBeLessThan(glass.indexOf("<Glass"));
    expect(glass).toContain(
      '<View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "hidden" }]}>',
    );
    // The system's thinnest material in the app's own scheme, short of its full tint.
    expect(glass).toContain(
      'tint={scheme === "dark" ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight"}',
    );
    expect(glass).toContain("intensity={FROST}");
    expect(composer).toContain("const FROST = 45;");
    expect(composer).toContain('import { BlurView } from "expo-blur";');
    // Every piece of the field's glass is this one, the widget screen's field too: none draws the glass alone.
    expect(composer.match(/<Glass\b/g)).toHaveLength(1);
  });

  test("on the glass the quiet buttons are plain glyphs, and send and stop the one filled circle", () => {
    const composer = src("ui/Composer.tsx");
    const voice = src("features/voice/useVoiceComposer.tsx");
    expect(composer).toContain(
      'export const quietFill = (colors: AppColors, glass: boolean): string => (glass ? "transparent" : colors.chip);',
    );
    expect(composer).toContain("style={[styles.media, { backgroundColor: quietFill(colors, glass) }, veil.style]}");
    expect(voice).toContain('{ backgroundColor: phase === "hold" ? c.ink : quietFill(c, glass) }');
    // Send and stop: in ink on every system, or in a conversation with an agent its action tone (`accent`).
    expect(composer).toContain("const fill = accent ?? colors.ink;");
    expect(composer.match(/style=\{\[styles\.send, \{ backgroundColor: fill \}/g)).toHaveLength(2);
    // Each keeps its finger's target and its label.
    const media = composer.slice(composer.indexOf("{mediaButton ? ("), composer.indexOf("{button ? ("));
    expect(media).toContain("hitSlop={INSET}");
    expect(media).toContain("accessibilityLabel={mediaButton.label}");
    expect(voice).toContain("hitSlop={MIC_SLOP}");
    expect(voice).toContain('accessibilityLabel={t("voice.holdToRecord")}');
  });

  test("a take held on the glass has no surface: the field's parts cross with it as it comes and goes, never drawn over it", () => {
    const composer = src("ui/Composer.tsx");
    const voice = src("features/voice/useVoiceComposer.tsx");
    expect(composer).toContain("ANDROID ? colors.chrome : glass ? null : colors.raised;");
    expect(voice).toContain("const surface = takeSurface(c, glass);");
    expect(composer).toContain("const veiled = holding && glass;");
    expect(composer).toContain("const veil = useVeil(veiled, reducedMotion);");
    // Out as the take fades in, back as it fades out: the take's own timings, each fade the other's complement.
    const entrances = src("ui/entrances.ts");
    expect(entrances).toMatch(
      /export const FADE_IN = new Keyframe\(\{ 0: \{ opacity: 0 \}, 100: \{ opacity: 1, easing: motion\.easeOut \} \}\)\.duration\(\s*motion\.base,?\s*\);/,
    );
    expect(entrances).toContain("export const FADE_OUT = FadeOut.duration(motion.fast);");
    expect(voice).toMatch(
      /const overlay = holding \? \(\s*<Animated\.View\s+entering=\{reducedMotion \? undefined : FADE_IN\}\s+exiting=\{reducedMotion \? undefined : FADE_OUT\}/,
    );
    expect(composer).toContain("const VEIL_IN = { duration: motion.base, easing: motion.easeOut };");
    expect(composer).toContain("const VEIL_OUT = { duration: motion.fast, easing: Easing.inOut(Easing.quad) };");
    expect(composer).toContain("shown.set(reduced ? to : withTiming(to, veiled ? VEIL_IN : VEIL_OUT));");
    // Every part the take stands over: the files, the words, the stickers and the send button. Never a switch at once.
    for (const part of [
      "<Animated.View style={[styles.attachRow, veil.style]}>",
      "<Animated.View style={[styles.inputBox, veil.style]}>",
      "style={[styles.media, { backgroundColor: quietFill(colors, glass) }, veil.style]}",
      "shown={veil.shown}",
      "style={[styles.send, { backgroundColor: fill }, pressStyle, veilStyle]}",
      "style={[styles.send, { backgroundColor: fill }, veilStyle]}",
    ])
      expect(composer).toContain(part);
    expect(composer).not.toContain("styles.veiled");
    // On the buttons themselves, never on their boxes: a box's opacity is its own entrance's and exit's.
    expect(composer).not.toMatch(/style=\{\[styles\.sendBox, /);
    // No color to fade into: the wave itself fades along its left end.
    const bars = src("features/voice/VoiceBars.tsx");
    expect(bars).toContain("fade === null ? (");
    expect(bars).toContain('const CLEAR_TO_WHOLE = ["rgba(0,0,0,0)", "rgba(0,0,0,1)"];');
  });

  test("the way back to the latest messages is a glass circle over the conversation there too", () => {
    const parts = src("features/chat/screen/parts.tsx");
    expect(parts).toMatch(
      /glass \? null : \{ backgroundColor: colors\.raised, boxShadow: `\$\{shadows\.e2\}, \$\{shadows\.top\}` \},/,
    );
    expect(parts).toMatch(/<Glass liquid interactive=\{false\} style=\{styles\.jumpGlass\}>\s*\{glyph\}\s*<\/Glass>/);
  });
});

describe("nothing dark stands on or beside the glass", () => {
  test("the lines over the field (the reply bar, a notice: no AI, a stalled team) lose their plate on the glass, keep it elsewhere", () => {
    const composer = src("ui/Composer.tsx");
    expect(composer).toMatch(
      /export const linePlate = \(colors: AppColors, glass: boolean\): ViewStyle \| null =>\s*glass \? null : \{ backgroundColor: colors\.sunken \};/,
    );
    const lines = {
      "features/chat/QuoteLine.tsx": "<View style={[styles.bar, ANDROID && styles.barTall, linePlate(c, glass)]}>",
      "ui/Notice.tsx": "danger ? { backgroundColor: withAlpha(colors.danger, 0.09) } : linePlate(colors, glass),",
    };
    for (const [file, plate] of Object.entries(lines)) {
      const line = src(file);
      expect(line).toContain("const glass = useFieldGlass();");
      expect(line).toContain(plate);
      expect(line).not.toContain("backgroundColor: c.sunken");
    }
  });

  test("a file waiting in the field is a translucent card with a plain ×; a picture keeps its dark × and veil", () => {
    const strip = src("features/chat/AttachmentStrip.tsx");
    expect(strip).toContain("const glass = useFieldGlass();");
    expect(strip).toContain("const tileFill = (c: AppColors, glass: boolean) => (glass ? c.plate : c.sunken);");
    expect(strip).toContain("{ width: tileWidth(f), backgroundColor: tileFill(c, glass), borderColor: c.line2 },");
    expect(strip).toContain("backgroundColor: tileFill(c, glass), borderColor: c.line2 }");
    expect(strip).not.toContain("backgroundColor: c.sunken");
    expect(strip).toContain("const plain = glass && !media;");
    expect(strip).toContain("style={[styles.x, plain && styles.plain]}");
    expect(strip).toContain('<Icon name="x" size={plain ? 14 : 11} color={plain ? c.muted : "#fff"} />');
    expect(strip).toContain("<View style={[styles.again, plain && styles.plain]}>");
    expect(strip).toContain('plain: { backgroundColor: "transparent" },');
    // Its type's tile has no fill of its own there: the card's is under it.
    expect(strip.match(/<FileTile ext=\{extLabel\(extensionOf\(f\.name\)\)\} clear=\{glass\} \/>/g)).toHaveLength(2);
    expect(src("features/files/MessageFiles.tsx")).toContain(
      'style={[styles.tile, { backgroundColor: clear ? "transparent" : c.sunken }]}',
    );
    // The × keeps its finger's target either way.
    expect(strip).toContain("hitSlop={X_SLOP}");
  });

  test("the widget screen's ask for a change is a conversation's field there: the same glass, a plain send until it acts", () => {
    const widget = src("features/dashboards/WidgetScreen.tsx");
    expect(widget).toContain("const glass = useFieldGlass();");
    expect(widget).toContain("<FieldGlass on={glass} radius={FIELD_RADIUS} />");
    expect(widget).toContain("borderRadius: FIELD_RADIUS,");
    expect(widget).toMatch(
      /styles\.field,\s*glass \? null : \{ backgroundColor: c\.raised, boxShadow: `\$\{shadows\.e1\}, \$\{shadows\.top\}` \}/,
    );
    expect(widget).toContain('{ backgroundColor: ready ? c.ink : glass ? "transparent" : c.plate }');
    // Its label and its finger's target as before.
    expect(widget).toContain('accessibilityLabel={t("widgets.panel.send")}');
    expect(widget).toContain("send: { width: 36, height: 36, borderRadius: 18 },");
  });
});

describe("the conversation passes under the glass", () => {
  test("nothing over the field: the box's ground fades in down the field's last line", () => {
    // 6 + 48 + 34: from the box's top, the field's top; solid at its bottom, over the home indicator.
    expect(ground(88, 48)).toBe(6);
    // A field of three lines (92): from its last line; behind its first lines the field's own blur takes the rows.
    expect(ground(132, 92)).toBe(50);
    // Files over the words (a taller field) count as the field.
    expect(ground(150, 110)).toBe(68);
  });

  test("a line, a bar or a banner over the field, or no field measured yet: the ground from the box's top", () => {
    // Someone typing (20) over a one-line field.
    expect(ground(108, 48)).toBe(0);
    // The reply bar (38) over a two-line field.
    expect(ground(150, 72)).toBe(0);
    expect(ground(88, 0)).toBe(0);
  });

  test("the dock lays its ground from the field on the glass only, and the list's end room stays the dock's height", () => {
    const dock = src("features/chat/screen/ChatDock.tsx");
    expect(dock).toContain(
      "() => (glass && field ? dockGroundTop(boxHeight.get(), field.get(), bottomPad, BOX_TOP, COMPOSER_FIELD) : 0),",
    );
    expect(dock).toContain("field={fieldShown ? fieldRow : null}");
    expect(dock).toContain("onFieldHeight={onFieldHeight}");
    // No field where the conversation's agent won't answer me: its audience or its plan keeps me out.
    expect(dock.replace(/\s+/g, " ")).toContain(
      "const fieldShown = !org?.deletion && member && !(dmAgent && (!canTalk(dmAgent) || planKeepsOut(dmAgent))) && channel?.can?.post !== false;",
    );
    // The page's fade and the background's own both start where the box says.
    expect(dock).toContain('<Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, ground]}>');
    expect(dock).toContain("from={from}");
    expect(dock).toContain("const length = now > 0 ? COMPOSER_FIELD : DOCK_FADE;");
    expect(dock).toContain("fade={fade}");
    expect(src("ui/Composer.tsx")).toContain(
      "onLayout={onFieldHeight ? (e) => onFieldHeight(e.nativeEvent.layout.height) : undefined}",
    );
    // The list still ends where the box starts: nothing about following the end, the place or the keyboard changes.
    const screen = readFileSync(join(import.meta.dir, "../../src/features/chat/ChatScreen.tsx"), "utf8");
    expect(screen).toContain("useListEnd({ keyboard: keyboardAt, box: boxHeight, lift, freeze })");
    expect(src("features/chat/screen/ChatList.tsx")).toContain("contentInsetEndAdjustment={listEnd}");
  });
});
