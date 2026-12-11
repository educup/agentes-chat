import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { shiftOf } from "../src/ui/reorder";

const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
/** A function's text, from its signature to the next top-level declaration. */
const body = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  return source.slice(from, source.indexOf(end, from + start.length));
};

describe("Android's grouped lists are Material 3's lists", () => {
  const grouped = src("ui/Grouped.tsx");

  test("on a page a segmented list: each row its own container, 2 apart, outer corners 16 and inner ones 4", () => {
    expect(grouped).toContain("if (ANDROID) return <MaterialList items={items} bleed={bleed} />;");
    expect(grouped).toContain("const SEGMENT = { gap: 2, outer: 16, inner: 4 } as const;");
    const list = body(grouped, "function MaterialList(", "\ninterface GroupedHeaderProps");
    expect(list).toContain("const top = joined ? 0 : i === 0 ? SEGMENT.outer : SEGMENT.inner;");
    expect(list).toContain(
      "const bottom = i < last && joins(items[i + 1]?.props) ? 0 : i === last ? SEGMENT.outer : SEGMENT.inner;",
    );
    expect(list).toContain("marginTop: i > 0 && !joined ? SEGMENT.gap : 0,");
    // The row's ripple keeps to its container; no hairline and no outline between or around rows.
    expect(grouped).toContain('segment: { overflow: "hidden" },');
    expect(list).toContain("backgroundColor: c.raised,");
    expect(list).not.toContain("separator");
    expect(list).not.toContain("cardEdge");
    // A tree's nested rows share the container of the row above, so its lines run on unbroken.
    const joins = body(grouped, "const joins = (props: unknown) => {", "\n};\n");
    expect(joins).toContain(
      'return p?.tree === "mid" || p?.tree === "end" || (typeof p?.depth === "number" && p.depth > 0);',
    );
  });

  test("on a sheet the rows lie flat on it from edge to edge, headers and footers with them", () => {
    expect(grouped).toContain(
      "export function SheetLists({ inset, flat = false, children }: { inset: number; flat?: boolean; children: ReactNode }) {",
    );
    // On iOS only a plain sheet (`flat`) lays its lists flat: its rows reach its edges too, with hairlines of their own.
    expect(grouped).toContain("const plain = flat && !ANDROID;");
    expect(grouped).toContain("<SheetInset.Provider value={ANDROID || plain ? inset : null}>");
    expect(grouped).toContain("if (plain) return <PlainList items={items} bleed={bleed} />;");
    expect(grouped).toContain("return inset === null ? null : { marginHorizontal: -inset };");
    expect(grouped.match(/const bleed = useSheetBleed\(\);/g)).toHaveLength(4);
    // No container on a sheet: the sheet's own color shows.
    expect(body(grouped, "function MaterialList(", "\ninterface GroupedHeaderProps")).toMatch(/bleed\s*\? null\s*: \[/);
  });

  test("every sheet whose body has the sheet's sides lays its lists flat: a screen's sheets, their steps, route sheets, New and Share", () => {
    const sheet = src("ui/Sheet.tsx");
    expect(sheet).toContain('import { SheetLists } from "./Grouped";');
    expect(body(sheet, "export function Sheet(", "\n}\n")).toContain(
      "<SheetLists inset={SHEET_X}>{children}</SheetLists>",
    );
    // Not the bare content: it also holds sheets that lay out their own sides, whose lists would bleed past them.
    expect(body(sheet, "export function SheetContent(", "\n}\n")).not.toContain("SheetLists");
    const screen = src("ui/SheetScreen.tsx");
    expect(screen).toContain('import { SheetLists } from "./Grouped";');
    expect(screen).toMatch(/<SheetLists inset=\{SHEET_X\} flat=\{flat\}>\s*\{children\}\s*<\/SheetLists>/);
    const host = src("features/shared/SheetHost.tsx");
    expect(host).toContain('import { SheetLists } from "@/ui/Grouped";');
    expect(host).toContain("<SheetLists inset={SHEET_X}>{step.content}</SheetLists>");
    expect(src("ui/SheetSurface.tsx")).not.toContain("SheetLists");
    // The picker is a `Sheet` (the kit's, from `@/ui`): its lists lie flat through it, with no wrapper of its own.
    const picker = src("features/shared/PickerSheet.tsx");
    expect(picker).toMatch(/import \{[^}]*\bSheet,[^}]*\} from "@\/ui";/);
    expect(picker).toMatch(/return \(\s*<Sheet\s+open=\{open\}/);
    expect(picker).not.toContain("<SheetLists");
    // New and Share build their own body on `SheetSurface`, at the sheet's sides: each wraps its lists itself.
    const create = src("features/new/NewScreen.tsx");
    expect(create).toContain('import { SheetLists } from "@/ui/Grouped";');
    expect(create).toMatch(/<View style=\{styles\.lists\}>\s*<SheetLists inset=\{SHEET_X\}>/);
    expect(create).toMatch(/<\/SheetLists>\s*<\/View>\s*<\/View>\s*<\/ScrollView>/);
    expect(create).toContain("lists: { paddingHorizontal: SHEET_X, paddingBottom: 24 },");
    const share = src("features/share/ShareScreen.tsx");
    expect(share).toContain('import { SheetLists } from "@/ui/Grouped";');
    expect(share).toMatch(/<View style=\{styles\.content\}>\s*<SheetLists inset=\{SHEET_X\}>/);
    expect(share).toMatch(/<\/SheetLists>\s*<\/View>\s*<\/ScrollView>/);
    expect(share).toContain("content: { paddingHorizontal: SHEET_X, paddingTop: 8 },");
  });

  test("rows are 56, 72 and 88 tall by their lines, 16 at the sides, the lead in a 40 column and 12 before the words", () => {
    // Material 3's list item (ListTokens): 10 above and below and 12 between its slots, as a sheet's action rows.
    expect(grouped).toMatch(
      /const M3_ROW = \{\s*oneLine: 56,\s*twoLine: 72,\s*threeLine: 88,\s*padX: 16,\s*padY: 10,\s*lead: 40,\s*icon: 24,\s*gap: 12,\s*\} as const;/,
    );
    expect(grouped).toContain(
      "const m3Height = underLines === 0 ? M3_ROW.oneLine : underLines === 1 ? M3_ROW.twoLine : M3_ROW.threeLine;",
    );
    expect(grouped).toContain("ANDROID ? [m3.row, { minHeight: m3Height }] : null,");
    expect(grouped).toContain(
      "row: { gap: M3_ROW.gap, paddingHorizontal: M3_ROW.padX, paddingVertical: M3_ROW.padY },",
    );
    expect(grouped).toContain("const LEAD_COLUMN = ANDROID ? M3_ROW.lead : LEAD;");
    expect(grouped).toContain('lead: { width: LEAD_COLUMN, alignItems: "center", justifyContent: "center" },');
    // Past two lines of text everything starts at the top, 10 down, as Material's list has it.
    expect(grouped).toContain('tall: { alignItems: "flex-start", paddingVertical: M3_ROW.padY },');
    // Android centres one and two lines (Material's two-line item); iOS's own first-line rows don't touch it.
    expect(grouped).toContain('const line = (tall || headFirst) && !ANDROID ? textLineOf("body", fontScale) : null;');
    expect(grouped).toContain("const headFirst = flat && laid.label > (ANDROID ? 2 : 1);");
    // A tree's portrait starts at that top too, where its lines meet it.
    expect(grouped).toContain("const TREE_TOP = ANDROID ? M3_ROW.padY : GROUPED_ROW.tallPadY;");
  });

  test("a row's tile is the list's 40dp avatar with a 24dp icon, cornered 12; iOS keeps the 30-point tile", () => {
    const tile = src("ui/IconTile.tsx");
    expect(tile).toContain("export const ROW_TILE = ANDROID ? 40 : 30;");
    expect(tile).toContain("const ROW_GLYPH = 24;");
    expect(tile).toContain("size = ROW_TILE,");
    expect(tile).toContain("const glyph = ANDROID && size === ROW_TILE ? ROW_GLYPH : fitted;");
    expect(tile).toContain("borderRadius: Math.round(size * 0.3)");
    expect(Math.round(40 * 0.3)).toBe(12);
    expect(grouped).toContain("const TILE = ROW_TILE;");
  });

  test("what a row is set to is its summary under the label, in the secondary ink, as a setting's", () => {
    // A figure (a count, a share used) stays at the row's end, Material's trailing supporting text.
    expect(grouped).toContain(
      'const summary = ANDROID && !valueLeading && !figure ? [value, valueNote].filter(Boolean).join(" · ") : "";',
    );
    expect(grouped).toMatch(
      /\{summary \? \(\s*<Text variant=\{SMALL_TEXT\.variant\} numberOfLines=\{1\} style=\{\{ color: valueColor \}\}>/,
    );
    expect(grouped).toContain("{summary ? null : valueLeading || valueNote ? (");
    expect(grouped).toMatch(
      /const valueColor =\s+valueTone === "ok"\s+\? c\.ok\s+: valueTone === "danger"\s+\? c\.danger\s+: valueTone === "amber"\s+\? c\.amberInk\s+: valueTone === "ink"\s+\? c\.ink2\s+: quiet;/,
    );
    // The small line and the line of facts under it: 14/20 in the secondary ink (Material's supporting text), the
    // subhead's on a plain sheet (iOS) too.
    expect(grouped).toContain("return useContext(PlainSheet) ? PLAIN_SMALL : SMALL_TEXT;");
    expect(
      grouped.match(/variant=\{(?:SMALL_TEXT|small)\.variant\}\s+tone=\{(?:SMALL_TEXT|small)\.tone\}/g)?.length,
    ).toBeGreaterThanOrEqual(4);
  });

  test("no chevron, no up-down mark and no trailing check: a choice is a radio at the row's start", () => {
    for (const mark of ["menu", "checked", "chevron"])
      expect({ mark, ios: grouped.includes(`{${mark} && !ANDROID ? (`) }).toEqual({ mark, ios: true });
    expect(grouped).toContain("const radio = ANDROID && checked !== undefined;");
    expect(grouped).toMatch(/\{radio \? \(\s*<View style=\{m3\.icon\}>\s*<RadioMark on=\{Boolean\(checked\)\} \/>/);
    expect(grouped).toContain('accessibilityRole={toggle !== undefined ? "switch" : radio ? "radio" : "button"}');
    const marks = src("ui/RowMarks.tsx");
    // The marks themselves draw nothing on Android, wherever they are used.
    expect(body(marks, "export function Disclosure(", "\n}\n")).toContain("if (ANDROID) return null;");
    expect(body(marks, "export function MenuMark(", "\n}\n")).toContain("if (ANDROID) return null;");
    // Material's radio: a 20dp ring of a 2dp line, a 10dp dot, 100 ms; the chosen one in the brand's ink.
    expect(marks).toContain("const RADIO = { size: 20, line: 2, dot: 10, ms: 100 } as const;");
    expect(marks).toContain("interpolateColor(k.value, [0, 1], [muted, ink])");
  });

  test("the × and a row's buttons are a finger's targets around 24dp glyphs, pressed with a 40dp ripple", () => {
    expect(grouped).toContain("const REMOVE_GLYPH = ANDROID ? 24 : 16;");
    expect(grouped).toContain("const BUTTON_GLYPH = ANDROID ? 24 : 18;");
    expect(grouped).toContain("const MORE_GLYPH = ANDROID ? 24 : 20;");
    expect(grouped.match(/android_ripple=\{rippleOf\(c\.ripple, ICON_RIPPLE\)\}/g)).toHaveLength(2);
    expect(grouped).toMatch(
      /buttons: \{\s*gap: 0,\s*marginVertical: -\(TOUCH - BUTTON_GLYPH\) \/ 2,\s*marginLeft: -\(TOUCH - BUTTON_GLYPH\) \/ 2,\s*marginRight: -\(TOUCH - BUTTON_GLYPH\) \/ 2,\s*\},/,
    );
  });

  test("every row ripples, a lone action starts at the start with its icon, a selected row is the tonal shape", () => {
    expect(grouped).toContain("android_ripple={rippleOf(c.ripple)}");
    // A lone action: start-aligned, led by its icon or the trash; on iOS its words alone in the middle, no tile.
    expect(grouped).toContain("centered && !ANDROID ? styles.centered : null");
    expect(grouped).toMatch(/centered\s*\? \(icon \?\? \(danger \? "trash" : undefined\)\)/);
    expect(grouped).toContain(") : icon && !centered ? (");
    // Material's selected item: the tonal fill in its 16dp shape.
    expect(grouped).toContain("? [m3.selected, { backgroundColor: c.tonal }]");
    expect(grouped).toContain("const SELECTED_CORNER = 16;");
  });

  test("a group's header is Material's title small, 24 over the group; its footer in the secondary ink", () => {
    expect(grouped).toContain("header: { paddingTop: 24, fontWeight: weights.medium, letterSpacing: 0.1 },");
    expect(grouped).toContain("headerText: { fontWeight: weights.medium, letterSpacing: 0.1 },");
    expect(grouped).toContain('const FOOTER_TONE = ANDROID ? "muted" : "faint";');
  });

  test("a labeled field is stacked, its label in Material's label medium over its value, the row at least 56", () => {
    expect(grouped).toContain("if (stacked || ANDROID)");
    expect(grouped).toContain("fieldLabel: { fontWeight: weights.medium, letterSpacing: 0.5 },");
    expect(grouped).toContain("stack: { minHeight: M3_ROW.oneLine },");
    expect(grouped).toContain("{onPress && !ANDROID ? (");
  });
});

describe("Android's other lists and cards", () => {
  test("a full-width row: the name in body large, the time a label, a 6dp dot in the error color, no hairline", () => {
    const row = src("ui/ListRow.tsx");
    expect(row).toContain('const TITLE_VARIANT = ANDROID ? "body" : "title";');
    expect(row).toContain('const TIME_VARIANT = IOS ? "footnote" : "caption";');
    expect(row).toContain("const ANDROID_TIME: TextStyle = { fontWeight: weights.medium, letterSpacing: 0.5 };");
    expect(row).toContain("dot: { width: 6, height: 6, borderRadius: 3 },");
    expect(row).toContain("{ backgroundColor: ANDROID ? c.danger : c.badge }");
    expect(row).toContain(
      "{divider && !ANDROID ? <View style={[styles.divider, { backgroundColor: c.separator }]} /> : null}",
    );
    // No chevron on Android; on iOS it stands on the face's band (`listRowBand`).
    expect(row).toMatch(/\{chevron && !ANDROID \? \(\s*<View style=\{\[styles\.end, band\]\}>\s*<Disclosure \/>/);
    // The secondary ink on Android, as Material's trailing text; darker when unread on both.
    expect(row).toContain('tone={unread ? "ink2" : ANDROID ? "muted" : "faint"}');
  });

  test("a row in a card: 56/72, the 40 column, the title in body large, a 1dp divider 16 in from both sides", () => {
    const row = src("ui/Row.tsx");
    expect(row).toContain("const LEAD = ANDROID ? 40 : 36;");
    expect(row).toContain('const TITLE = ANDROID ? "body" : "title";');
    expect(row).toContain("ANDROID ? { left: CARD_PAD, right: CARD_PAD, height: 1 } : null,");
    expect(row).toContain("{chevron && !ANDROID ? (");
    expect(row).toContain("hold={chevron && !ANDROID}");
    expect(row).toContain("android_ripple={rippleOf(colors.ripple)}");
  });

  test("a card is Material's outlined card: 12 at the corners, a 1dp line, the surface's color, no shadow", () => {
    const card = src("ui/Card.tsx");
    expect(card).toContain("const OUTLINED = { radius: 12, line: 1 } as const;");
    const android = body(card, "  if (ANDROID)", "\n  return (\n    <View\n      style={[{ borderRadius: 20");
    expect(android).toContain("borderColor: colors.separator,");
    expect(android).toContain("backgroundColor: colors.bg,");
    expect(android).not.toContain("boxShadow");
    expect(android).toContain("borderRadius: OUTLINED.radius - OUTLINED.line");
  });

  test("a section's way on is a text button: 40 tall, its words 12 in, a 48 target, a ripple, no chevron", () => {
    const header = src("ui/SectionHeader.tsx");
    expect(header).toContain("const TEXT_BUTTON = { height: 40, line: 20, padX: 12, slop: 4 } as const;");
    const android = header.slice(
      header.indexOf("ANDROID ? (\n          <Pressable"),
      header.indexOf(") : (\n          <Pressable"),
    );
    expect(android).toContain("android_ripple={rippleOf(colors.ripple)}");
    expect(android).toContain("hitSlop={{ top: TEXT_BUTTON.slop, bottom: TEXT_BUTTON.slop }}");
    expect(android).not.toContain('name="right"');
    expect(header).toContain("marginRight: -TEXT_BUTTON.padX,");
    expect(header).toContain('overflow: "hidden",');
    // The count at the title's own size; the title and the action in Material's medium weight, 0.1 apart.
    expect(header).toContain("size={ANDROID ? 14 : 15}");
    expect(header).toContain("title: { fontWeight: weights.medium, letterSpacing: 0.1 },");
  });

  test("a picker's faces are the list's avatar, its check a 24dp icon, and a pick gives no vibration", () => {
    const picker = src("features/shared/PickerSheet.tsx");
    expect(picker).toContain("const FACE = ANDROID ? 40 : 36;");
    expect(picker).toContain("const CHECK = ANDROID ? 24 : 18;");
    expect(picker).toContain('<Icon name="check" size={CHECK} color={c.ink} />');
    expect(picker).not.toMatch(/onPress: \(\) => \{\s*haptics\.selection\(\);/);
  });

  test("a picker's note starts at the sheet's side under the bar's title there; iOS keeps it centred", () => {
    expect(src("features/shared/PickerSheet.tsx")).toMatch(
      /note: ANDROID\s*\? \{ paddingHorizontal: SHEET_X, paddingBottom: 8 \}\s*: \{ textAlign: "center", paddingHorizontal: 24, paddingBottom: 8 \},/,
    );
  });

  test("a list that reorders and Activity's rows draw no hairline between rows, as Material's lists", () => {
    const reorder = src("ui/ReorderList.tsx");
    expect(reorder).toContain('const ANDROID = Platform.OS === "android";');
    expect(reorder).toContain(
      "{divider && !ANDROID ? <View style={[styles.divider, { backgroundColor: colors.separator }]} /> : null}",
    );
    const activity = src("features/activity/ActivityScreen.tsx");
    expect(activity).toContain('const ANDROID = Platform.OS === "android";');
    expect(
      activity.match(
        /\{divider && !ANDROID \? <View style=\{\[styles\.divider, \{ backgroundColor: c\.separator \}\]\} \/> : null\}/g,
      ),
    ).toHaveLength(2);
    expect(activity).not.toContain("{divider ? <View");
  });

  test("a list that reorders is Material 3's segmented list: each row its own container, 2 apart, cornered where it shows", () => {
    const reorder = src("ui/ReorderList.tsx");
    // The segments of `GroupedList`'s Android list.
    expect(reorder).toContain("const SEGMENT = { gap: 2, outer: 16, inner: 4 } as const;");
    expect(src("ui/Grouped.tsx")).toContain("const SEGMENT = { gap: 2, outer: 16, inner: 4 } as const;");
    expect(reorder).toContain("const GAP = ANDROID ? SEGMENT.gap : 0;");
    expect(reorder).toContain("segments: { gap: SEGMENT.gap },");
    // `GroupedList` holds the whole list in one container: the page's gray laid over its fill shows between the rows.
    expect(reorder).toContain("<View style={ANDROID ? [styles.segments, { backgroundColor: colors.grouped }] : null}>");
    expect(reorder).toContain("style={[style, { backgroundColor: colors.raised }, ANDROID ? styles.segment : null]}");
    expect(reorder).toContain('segment: { overflow: "hidden" },');
    // A row steps by its height and the gap after it, so a drop lands where the rows it passed stood.
    expect(reorder).toContain("const h = e.nativeEvent.layout.height + GAP;");
    // The list's round corners at its two ends and the nearly square ones between, where each row shows on screen.
    const corners = body(reorder, "function cornersAt(", "\n}\n");
    expect(corners).toContain("const top = slot === 0 ? SEGMENT.outer : SEGMENT.inner;");
    expect(corners).toContain("const bottom = slot === last ? SEGMENT.outer : SEGMENT.inner;");
    // A row it passed takes its new place's corners; the held row is Material 3's dragged item, round all around.
    expect(reorder).toContain(": cornersAt(index + shiftOf(index, from, to, 1), last)");
    const heldCorners = body(reorder, "...(ANDROID", ": cornersAt(");
    expect(heldCorners).toContain("? held");
    expect(heldCorners.match(/: SEGMENT\.outer,/g)).toHaveLength(4);
    expect(reorder).toContain("last={items.length - 1}");
    // Mid-drag the held row shows where it would land and each row it passed a place up or down: every place once.
    const slots = (count: number, from: number, to: number) =>
      Array.from({ length: count }, (_, i) => (i === from ? to : i + shiftOf(i, from, to, 1)));
    expect(slots(4, -1, -1)).toEqual([0, 1, 2, 3]);
    expect(slots(4, 1, 1)).toEqual([0, 1, 2, 3]);
    expect(slots(4, 0, 2)).toEqual([2, 0, 1, 3]);
    expect(slots(4, 3, 1)).toEqual([0, 2, 3, 1]);
  });
});
