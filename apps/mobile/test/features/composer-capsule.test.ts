import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatScreenSource } from "./chat-screen-source";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

test("on iOS the '+' at the capsule's start and the quiet buttons inside it on the neutral fill; Android's beside it", () => {
  const composer = src("ui/Composer.tsx");
  // Android: the "+" beside the field in its row, a circle on the capsule's own surface.
  const row = composer.slice(composer.indexOf("<View style={styles.row}>"), composer.indexOf("styles.field,"));
  expect(row).toContain("{onPlus && ANDROID ? (");
  expect(row).toContain(
    '<PlusButton label={t("mobile.a11y.attach")} onPress={onPlus} glass={glass} anchor={plusAnchor} />',
  );
  // iOS: in the capsule, before the words, the field's start inset as at its end.
  const field = composer.slice(
    composer.indexOf("styles.field,"),
    composer.indexOf("<Animated.View style={[styles.inputBox, veil.style]}>"),
  );
  expect(field).toContain("{onPlus && !ANDROID ? (");
  expect(field).toContain(
    '<PlusButton inside label={t("mobile.a11y.attach")} onPress={onPlus} glass={glass} anchor={plusAnchor} />',
  );
  expect(field).toContain("paddingLeft: onPlus && !ANDROID ? INSET : 16,");
  expect(field).toContain("fieldSurface(colors, glass),");
  // Android's: a circle of the capsule's height; iOS's in the capsule, a quiet button as the mic is.
  expect(composer).toContain(": { width: FIELD, height: FIELD, borderRadius: FIELD / 2 },");
  expect(composer).toMatch(
    /inside\s*\? \[styles\.media, \{ backgroundColor: quietFill\(colors, glass\) \}\]\s*: \[styles\.plus, fieldSurface\(colors, glass\)\]/,
  );
  // The quiet buttons inside the capsule: the send button's size, the neutral fill (none on iOS 26's glass).
  expect(composer).toContain("style={[styles.media, { backgroundColor: quietFill(colors, glass) }, veil.style]}");
  expect(composer).toContain('(glass ? "transparent" : colors.chip)');
  expect(src("features/voice/useVoiceComposer.tsx")).toContain(
    'style={[styles.button, { backgroundColor: phase === "hold" ? c.ink : quietFill(c, glass) }, micStyle]}',
  );
  // One surface for the capsule, the "+" and a take's bar: on iOS before 26 raised, its edge reading on any ground
  // (the system's separator); the glass only where the system has it (`composer-glass.test.ts`).
  expect(composer).toContain(": { backgroundColor: colors.raised, boxShadow: FIELD_SHADOW(colors.separator) };");
  expect(composer.match(/fieldSurface\(colors, glass\)/g)).toHaveLength(3);
  expect(composer).toContain("style={[styles.bar, fieldSurface(colors, glass)]}");
  expect(composer.match(/<Glass\b/g)).toHaveLength(1);
  expect(composer).toContain("if (!on) return null;");
});

test("on Android the capsule is Material's text field and its buttons Material's icon buttons", () => {
  const composer = src("ui/Composer.tsx");
  // A tonal fill (Android's bar tone) with no shadow.
  expect(composer).toContain("? { backgroundColor: colors.chrome }");
  // 40dp buttons in the field's 48 with 24dp glyphs: send, the stickers, the "+" and the formatting bar's.
  expect(composer).toContain("const SEND = ANDROID ? 40 : 36;");
  expect(composer).toContain("const INSET = (FIELD - SEND) / 2;");
  expect(composer).toContain("const ANDROID_GLYPH = 24;");
  // The send glyph is Google's paper plane there (the icon table's `send`).
  expect(composer).toContain('<Icon name="send" size={ANDROID ? ANDROID_GLYPH : 18} color={onFill} />');
  expect(composer).toContain('<Icon name="sticker" size={ANDROID ? ANDROID_GLYPH : 20} color={colors.muted} />');
  expect(composer).toContain(
    '<Icon name="plus" size={ANDROID ? ANDROID_GLYPH : 22} color={inside ? colors.muted : colors.ink} />',
  );
  expect(composer).toContain("<Icon name={kind} size={ANDROID ? ANDROID_GLYPH : 20} color={colors.ink2} />");
  // The "+": a 40dp tonal circle centered in its 48's height, which its slop fills, its edge on the row's own.
  expect(composer).toContain("? { width: SEND, height: SEND, borderRadius: SEND / 2, marginVertical: INSET }");
  // The send button's press: Material's state layer in its glyph's color, kept in the circle.
  expect(composer).toContain("android_ripple={rippleOf(withAlpha(onFill, 0.2), { foreground: true })}");
  // The mic and a take's controls: the same 40 and 24, the take drawn on the field's surface.
  const voice = src("features/voice/useVoiceComposer.tsx");
  expect(voice).toContain("const MIC = ANDROID ? 40 : 36;");
  expect(voice).toContain("const GLYPH = ANDROID ? 24 : 20;");
  expect(voice).toContain("const INSET = (LEAD - MIC) / 2;");
  expect(voice).toContain("const surface = takeSurface(c, glass);");
  expect(composer).toContain("ANDROID ? colors.chrome : glass ? null : colors.raised;");
  expect(voice).toContain(
    "style={[styles.overlay, styles.overlayLive, surface ? { backgroundColor: surface } : null]}",
  );
  // The way back to the latest messages: Material's 24dp glyph.
  expect(src("features/chat/screen/parts.tsx")).toContain(
    '<Icon name="down" size={ANDROID ? 24 : 20} color={colors.ink2} />',
  );
});

test("on Android each control's own box holds its slop: a touch outside a view's box never reaches inside it there", () => {
  const composer = src("ui/Composer.tsx");
  // The send button's, the stickers' and the mic's boxes in the field, and the "+" beside it (iOS's is in the field).
  expect(composer).toContain("const BOX_SLOP = ANDROID ? INSET : undefined;");
  expect(composer.match(/hitSlop=\{BOX_SLOP\}/g)).toHaveLength(3);
  expect(composer).toContain("hitSlop={inside ? INSET : BOX_SLOP}");
  // The formatting bar: 40dp buttons 8 apart in a 48dp bar, each a 48dp target of its own.
  expect(composer).toContain("const FORMAT_GAP = ANDROID ? 8 : 2;");
  expect(composer).toContain("const FORMAT_SLOP = ANDROID ? 4 : { top: 4, bottom: 4 };");
  expect(composer).toContain(
    'format: { flexDirection: "row", height: SEND + 8, padding: 4, gap: FORMAT_GAP, borderRadius: (SEND + 8) / 2 },',
  );
  // "Enviar como arquivo": its line in a 48dp box of its own, with Material's press.
  expect(composer).toContain("hitSlop={ANDROID ? undefined : 13}");
  expect(composer).toContain("asFile: { paddingVertical: AS_FILE_PAD },");
  // The way back: a 48 box around its 40 circle, the layout keeping the 40.
  const parts = src("features/chat/screen/parts.tsx");
  expect(parts).toContain("style={ANDROID ? styles.jumpBox : undefined}");
  expect(parts).toContain("margin: -JUMP_SLOP,");
  // A waiting thumbnail's ×: a finger's square inside the thumbnail, from its corner.
  expect(src("features/chat/AttachmentStrip.tsx")).toContain(
    "{ top: X_EDGE, right: X_EDGE, bottom: TOUCH - X - X_EDGE, left: TOUCH - X - X_EDGE }",
  );
});

test("the hold's ring on Android is plain vector drawing, never a Skia texture view", () => {
  const composer = src("ui/Composer.tsx");
  expect(composer).toMatch(
    /\{ANDROID \? \(\s*<HoldRing ring=\{ring\} track=\{colors\.line2\} ink=\{fill\} \/>\s*\) : \(\s*<Canvas style=\{styles\.ring\}/,
  );
  const ring = composer.slice(composer.indexOf("function HoldRing("), composer.indexOf("const SendButton = memo("));
  expect(ring).toContain("strokeDashoffset: RING_LENGTH * (1 - ring.value),");
  expect(ring).not.toContain("<Canvas");
  // Around the button, 4 past it on every side, on both.
  expect(composer).toContain("const RING = SEND + 8;");
});

test("the capsule sits 16 from the screen's sides, and what lines up with it follows", () => {
  const chat = chatScreenSource();
  expect(chat).toContain("const DOCK_SIDE = 16;");
  expect(chat).toContain("composer: { paddingHorizontal: DOCK_SIDE, paddingTop: BOX_TOP },");
  expect(chat).toContain("float: { paddingHorizontal: DOCK_SIDE },");
  // The way back to the latest messages, centered over the capsule's last button.
  expect(chat).toContain('jumpAt: { alignSelf: "flex-end", marginRight: DOCK_SIDE + 4, marginBottom: 10 },');
});
