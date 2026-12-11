import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTORS, connectorsHref } from "../../src/features/connectors/nav";
import {
  CONVERSATION_ROUTE,
  DOCK_HREF,
  DOCK_LABEL,
  DOCK_SECTIONS,
  hrefConversation,
  isGroupedSection,
  isSheetSection,
  MENU_SECTIONS,
  PLACES_SYMBOL,
  placeOf,
  routeConversation,
  SECTION_ROUTE,
  SECTION_TITLE,
  SHEET_SECTIONS,
  sectionSheetHref,
  withPath,
} from "../../src/features/dock/logic";
import {
  afterSheets,
  holdDocked,
  holdSectionSheet,
  isDocked,
  leaveSectionSheet,
  noteBaseStack,
  openSectionLink,
  placeNow,
  type SheetOpen,
  sectionSheetUp,
} from "../../src/features/dock/sheets";
import { featureKeysEn } from "../../src/features/i18n/keys.en";
import { featureKeysPtBR } from "../../src/features/i18n/keys.pt-BR";
import { landsOnRoot } from "../../src/features/links/landing";
import { ALONG_LINE, ALONG_OVER_TOOLBAR, TOOLBAR_RISE } from "../../src/features/work-along/logic";
import { mobileEn } from "../../src/i18n/keys.en";
import { mobilePtBR } from "../../src/i18n/keys.pt-BR";
import { TOOLBAR_SPACING, TOOLBAR_TOP } from "../../src/ui/toolbar-glass";

const APP = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(APP, path), "utf8");
const root = (path: string) => readFileSync(join(APP, "../..", path), "utf8");
const SHARED = "app/(app)/(main,sheet)";

/** The app's source files under a folder of it, as paths from the app's own. */
const sourcesIn = (dir: string): string[] =>
  readdirSync(join(APP, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourcesIn(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
const SOURCES = [...sourcesIn("src"), ...sourcesIn("app")];

/** Text to match as it is, in a pattern. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The values a file imports by name from a module (its types left out), under their own names. */
const valuesFrom = (text: string, module: string) =>
  [...text.matchAll(new RegExp(`import (?:\\w+, )?\\{([^}]*)\\} from "${literal(module)}";`, "g"))]
    .flatMap((m) => (m[1] ?? "").split(","))
    .map((s) => s.trim())
    .filter((s) => s !== "" && !s.startsWith("type "))
    .map((s) => s.split(" as ")[0]?.trim());

/** The modules a file imports a value from by name, each with the names it takes there (as `valuesFrom` reads them). */
const importsOf = (text: string) =>
  [...new Set([...text.matchAll(/import (?:\w+, )?\{[^}]*\} from "([^"]+)";/g)].map((m) => m[1] ?? ""))].map(
    (module) => ({ module, names: valuesFrom(text, module) }),
  );

/** A JSX element's opening tag: its name, its props at the tag's own level, and the spreads on it whole. */
interface OpeningTag {
  name: string;
  props: string;
  spreads: string[];
}

/**
 * The opening tags in a file (`<Name …>`), read by braces, so neither an arrow's `>` in a prop nor an element passed as
 * one ends a tag: a value in braces is cut to `{}` (an element in it is a tag of its own), a comment is left out.
 */
function openingTags(text: string): OpeningTag[] {
  return [...text.matchAll(/<([A-Z][\w.]*)(?=[\s/>])/g)].map((m) => {
    let props = "";
    const spreads: string[] = [];
    let depth = 0;
    let from = 0;
    for (let i = (m.index ?? 0) + m[0].length; i < text.length; i++) {
      const c = text[i];
      if (depth > 0) {
        if (c === "{") depth += 1;
        else if (c === "}") depth -= 1;
        if (depth === 0) {
          const value = text.slice(from, i).trim();
          if (value.startsWith("...")) spreads.push(value);
          props += "{}";
        }
        continue;
      }
      if (c === ">") break;
      if (c === "{") {
        depth = 1;
        from = i + 1;
      } else if (c === '"' || c === "'") {
        const end = text.indexOf(c, i + 1);
        if (end < 0) break;
        props += text.slice(i, end + 1);
        i = end;
      } else if (text.startsWith("//", i)) {
        const end = text.indexOf("\n", i);
        if (end < 0) break;
        i = end - 1;
      } else if (text.startsWith("/*", i)) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) break;
        props += " ";
        i = end + 1;
      } else props += c;
    }
    return { name: m[1] ?? "", props, spreads };
  });
}

/** Whether an element is given `onRefresh`: as a prop, or in an object spread on it. */
const takesRefresh = ({ props, spreads }: OpeningTag) =>
  /(?:^|\s)onRefresh\s*=/.test(props) || spreads.some((s) => /(?<![\w$.])onRefresh\s*[:,}]/.test(s));

/**
 * Whether a file reaches React Native's own RefreshControl past a named import: on a namespace import of React Native
 * (`RN.RefreshControl`), or through `require("react-native")`.
 */
function reachesSystemRefresh(text: string): boolean {
  const required = String.raw`require\(\s*["']react-native["']\s*\)`;
  const whole = [
    required,
    ...[...text.matchAll(/import \* as (\w+) from ["']react-native["']/g)].map((m) => String.raw`\b${m[1]}\b`),
    ...[...text.matchAll(new RegExp(String.raw`\b(\w+)\s*=\s*${required}`, "g"))].map((m) => String.raw`\b${m[1]}\b`),
  ];
  return whole.some((rn) =>
    new RegExp(String.raw`${rn}\s*\.\s*RefreshControl\b|\{[^}]*\bRefreshControl\b[^}]*\}\s*=\s*${rn}`).test(text),
  );
}

/** What the router was asked to do, in order. */
function recorder() {
  const calls: string[] = [];
  const text = (href: unknown) => (typeof href === "string" ? href : JSON.stringify(href));
  const router: SheetOpen = {
    push: (href) => calls.push(`push ${text(href)}`),
    navigate: (href) => calls.push(`navigate ${text(href)}`),
    dismissTo: (href) => calls.push(`dismissTo ${text(href)}`),
  };
  return { calls, router };
}

describe("the iPhone's bar: the system's bottom toolbar at each tab root's foot", () => {
  test("its menu: Drive, Agents and Inbox by the tabs' names, then Members and Connectors, each in a sheet", () => {
    expect([...DOCK_SECTIONS]).toEqual(["chats", "drive", "agents", "activity"]);
    // Chats is the base under every sheet: not in the menu.
    expect([...MENU_SECTIONS]).toEqual(["drive", "agents", "activity"]);
    expect([...SHEET_SECTIONS]).toEqual(["drive", "agents", "activity", "members", "connectors"]);
    expect(DOCK_HREF).toEqual({ drive: "/drive", agents: "/agents", activity: "/activity" });
    expect(DOCK_LABEL).toEqual({
      drive: "mobile.drive.title",
      agents: "mobile.tabs.agents",
      activity: "mobile.tabs.activity",
    });
    // The sheet's bar says what its tab root's bar says (the screen sets it too), Members' and Connectors' for theirs.
    expect(SECTION_TITLE).toEqual({
      drive: "mobile.drive.title",
      agents: "mobile.agents.title",
      activity: "mobile.activity.title",
      members: "members.title",
      connectors: "mobile.connectors.title",
    });
    // Members and Connectors are grouped lists: their sheet takes the grouped gray.
    expect(isGroupedSection("members")).toBe(true);
    expect(isGroupedSection("connectors")).toBe(true);
    expect(isGroupedSection("drive")).toBe(false);
    expect(isGroupedSection(null)).toBe(false);
    expect(sectionSheetHref("agents")).toBe("/(sheet)/section/agents");
    expect(sectionSheetHref("drive", "", "artifact=f1")).toBe("/(sheet)/section/drive?artifact=f1");
    // A measuring build's preview has its own sheets under its base.
    expect(sectionSheetHref("connectors", "/preview")).toBe("/preview/section/connectors");
    expect(isSheetSection("connectors")).toBe(true);
    expect(isSheetSection("chats")).toBe(false);
    expect(isSheetSection(undefined)).toBe(false);
  });

  test("it stands in the tab bar's place only on an iPhone with Liquid Glass; elsewhere the system's tab bar stays", () => {
    const here = read("src/features/dock/here.ts");
    expect(here).toContain("export const DOCK_HERE = liquidHere;");
    expect(here).toContain("return DOCK_HERE && !wide;");
    const layout = read(`${SHARED}/(tabs)/_layout.tsx`);
    expect(layout).toContain("const docked = DOCK_HERE && !wide;");
    expect(layout).toContain(
      "<SystemTabBar chats={bar.chats} waiting={bar.waiting} along={along && !docked} hidden={docked} />",
    );
    expect(layout).toContain("<DockCounts.Provider value={counts}>");
    expect(layout).toContain("const counts = useMemo(() => ({ waiting: bar.waiting }), [bar.waiting]);");
    // The bar hides as a whole, its tabs still holding their screens; Material's navigation bar and UIKit's stay.
    const bar = read("src/features/tabs/SystemTabBar.tsx");
    expect(bar).toContain("hidden={hidden}");
    expect(bar).toContain('labelVisibilityMode="labeled"');
    // Each root sits in it; the toolbar comes after the root's screen, so the list stays the screen's first view.
    for (const [dir, section] of [
      ["(chats)", "chats"],
      ["drive", "drive"],
      ["agents", "agents"],
      ["activity", "activity"],
      ["search", "search"],
    ])
      expect(read(`${SHARED}/(tabs)/${dir}/index.tsx`)).toContain(`<SectionRoot section="${section}">`);
    const root = read("src/features/dock/SectionBar.tsx");
    expect(root.indexOf("{children}")).toBeLessThan(root.indexOf("<Stack.SearchBar"));
  });

  test("it is the system's own: the toolbar, its menu and its search field, nothing drawn by hand", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    expect(bar).toContain('<Stack.Toolbar placement="bottom">');
    expect(bar).toContain("<Stack.Toolbar.SearchBarSlot />");
    expect(bar).toContain("<Stack.SearchBar");
    expect(bar).toContain('placement="integrated"');
    expect(bar).toContain("hideWhenScrolling={false}");
    // No glass, gesture or animation of ours.
    for (const own of ["GestureDetector", "withSpring", "<Glass", "haptics"]) expect(bar).not.toContain(own);
  });

  test("the button is the places, not the section in view: one symbol, what waits on you said with it", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    expect(PLACES_SYMBOL).toBe("square.grid.2x2");
    expect(bar).toContain("icon={PLACES_SYMBOL}");
    // expo-router 58 builds the bottom toolbar's menu item with no badge (its `Stack.Toolbar.Badge` is ignored
    // there): the count is in its words, and under Inbox's name in the menu.
    expect(bar).not.toContain("Stack.Toolbar.Badge");
    expect(bar).toContain(
      'const waiting = counts.waiting > 0 ? t("mobile.mission.waitingYou", { count: counts.waiting }) : undefined;',
    );
    // Its name with what waits, in words ("Go to, 3 waiting for you"): a bare count ("Go to, 3") would not say what it
    // counts. One string with both, never two translations joined by a comma of ours.
    expect(bar).toContain('const goTo = t("mobile.dock.goTo");');
    expect(bar).toContain(
      'const placesLabel = waiting ? t("mobile.dock.goToWaiting", { label: goTo, waiting }) : goTo;',
    );
    expect(bar).toContain("accessibilityLabel={placesLabel}");
    expect(bar).not.toContain('t("mobile.tabs.withCount"');
    expect(bar).not.toMatch(/\}, \$\{/);
    expect([featureKeysEn.dock.goTo, featureKeysEn.mission.waitingYou_other]).toEqual([
      "Go to",
      "{{count}} waiting for you",
    ]);
    // The separator is each language's, as the tab bar's count on a tab's name (`tabs.withCount`).
    expect([featureKeysEn.dock.goToWaiting, featureKeysPtBR.dock.goToWaiting]).toEqual([
      "{{label}}, {{waiting}}",
      "{{label}}, {{waiting}}",
    ]);
    const locale = (code: string) =>
      JSON.parse(read(`src/features/i18n/locales/${code}.json`)) as {
        tabs: { withCount: string };
        dock: { goToWaiting: string };
      };
    expect(locale("ja").dock.goToWaiting).toBe("{{label}}、{{waiting}}");
    expect(locale("zh-Hans").dock.goToWaiting).toBe("{{label}}，{{waiting}}");
    for (const code of ["de", "es", "fr", "id", "it", "ja", "ko", "nl", "pl", "ru", "tr", "zh-Hans"])
      expect(locale(code).dock.goToWaiting).toBe(locale(code).tabs.withCount.replace("{{count}}", "{{waiting}}"));
    // Nothing of the section in view: no stored section, no checkmark, no section glyph on the button.
    for (const gone of ["dockSection", "sectionOf", "isOn=", "shown", "STORED"]) expect(bar).not.toContain(gone);
    expect(read("src/lib/storage.ts")).not.toContain("dock-section");
  });

  test("the menu's rows open Drive, Agents and Inbox in sheets, then Members and Connectors in their own group", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    expect(bar).toContain("{MENU_SECTIONS.map((to) => (");
    expect(bar).toContain('{...(to === "activity" && waiting ? { subtitle: waiting } : {})}');
    expect(bar).toContain("onPress={() => open(to)}");
    expect(bar).toContain("<Stack.Toolbar.Menu inline>");
    expect(bar).toContain('<Stack.Toolbar.MenuAction icon="person.2" onPress={() => open("members")}>');
    expect(bar).toContain('<Stack.Toolbar.MenuAction icon="powerplug" onPress={() => open("connectors")}>');
    expect(bar.indexOf('open("members")')).toBeLessThan(bar.indexOf('open("connectors")'));
    // A personal workspace keeps its people in Settings: no Members there.
    expect(bar).toContain("const personal = isPersonal(useOrg().org);");
    expect(bar).toContain("{personal ? null : (");
    // A row opens its sheet over Chats, once no sheet is still leaving; the search left on the root is over, the
    // system's field closed with it (the bar's close, `end`).
    expect(bar).toMatch(
      /const open = \(to: SheetSection\) => \{\s*if \(model\.active\) end\(\);\s*openSectionSheet\(to, base\);/,
    );
    const sheet = read("src/features/dock/SectionSheet.tsx");
    expect(sheet).toContain("afterSheets(() => router.push(sectionSheetHref(name, base, query) as never));");
    // Agents keeps our agent's glyph in its row, drawn at the screen's scale for the menu to tint.
    expect(bar).toContain('rasterize(tabGlyphSvg("agents", false, "#000000", false), AGENT_GLYPH_PT)');
    expect(bar).toContain(
      'const glyph = (of: MenuSection) => (of === "agents" ? { image: agent } : { icon: SF[of] });',
    );
  });

  test("the search answers in the root's own list: the root's content and its foot step aside, a pull is the search's", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    expect(bar).toMatch(
      /const slot = useMemo\(\s*\(\) => \(\{ active: model\.active \|\| section === "search", body, bar: searchBar, pull \}\),/,
    );
    // A pull while it is in view asks for the search's results again, as the search tab's own page does.
    expect(bar).toContain("const pull = useSearchPull(model);");
    expect(read("src/ui/searchSlot.ts")).toContain("pull: PullRefresh;");
    expect(bar).toContain("<SearchSlot.Provider value={slot}>");
    // The field's handlers keep one identity, so its options are not registered anew on every render.
    expect(bar).toContain("onChangeText={onChangeText}");
    // A place opened from the menu ends the search left on this root.
    expect(bar).toContain("if (model.active) end();");
    const shell = read("src/ui/LargeTitleScreen.tsx");
    expect(shell).toContain("const slot = useContext(SearchSlot);");
    // The search's content is never swapped in for the root's: both are in the list, the root's kept (`SearchSwap`).
    expect(shell).not.toContain("children: slot.body");
    expect(shell.match(/<SearchSwap active=\{searching\} body=\{slot\.body\}/g)).toHaveLength(2);
    // What it draws past the list's end steps aside while the search's content is in view; its pull is the search's,
    // and the list keeps its refresh control (never `pull: undefined`: on iOS that remounted the root's content).
    expect(shell).toMatch(
      /const props: ScreenProps = slot\?\.active\s*\?\s*\{ \.\.\.base, slot, pull: pullWhileSearching\(base\.pull, slot\.pull\), pastEnd: undefined \}\s*:\s*\{ \.\.\.base, slot \};/,
    );
    expect(shell).not.toContain("pull: undefined");
    // Under the system's large title, it folds away for the search's content.
    expect(shell).toContain("const collapsed = folded || searching;");
    expect(shell.match(/\{searching \? null : foot\?\.node\}/g)).toHaveLength(2);
    // The Drive's own field gives way to the toolbar's at its root; in a sheet (no toolbar) it keeps its own, but over
    // nothing at all (`bare`).
    expect(read("src/features/drive/DriveScreen.tsx")).toContain("{toolbarSearch || bare ? null : (");
    // Every search on the phone shares one copy of the recent searches.
    expect(read("src/features/search/hooks.ts")).toContain("const recentStores = new Map<");
    // What the search rewrites (a chip taken out of the words, a recent search) goes back into the system's field.
    expect(bar).toContain("bar.current?.setText(next);");
    // The search's own page draws no field of its own there: the toolbar's is the field.
    const screen = read("src/features/search/SearchScreen.tsx");
    expect(screen).toContain('if (docked) return <LargeTitleScreen title={t("mobile.find.title")} />;');
    const model = read("src/features/search/model.ts");
    expect(model).toContain("active: searching || hasWords,");
  });

  test("the top bar stays while the search is on, and is the search's: its title, and one close at its leading side", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    // UISearchController hides the navigation bar while the field is active, by default: here it stays.
    expect(bar).toContain("hideNavigationBar={false}");
    // Its title is the tab's own name (the field's placeholder too), its close the system's xmark, named Close.
    expect(bar).toContain('const searchTitle = t("mobile.tabs.search");');
    expect(bar).toContain('placeholder={t("mobile.tabs.search")}');
    expect(bar).toContain('const closeLabel = t("mobile.common.close");');
    expect(bar).toContain('close: { icon: "x", sf: "xmark", label: closeLabel, onPress: end }');
    expect([featureKeysEn.tabs.search, featureKeysPtBR.tabs.search]).toEqual(["Search", "Buscar"]);
    expect([mobileEn.common.close, mobilePtBR.common.close]).toEqual(["Close", "Fechar"]);
    // Only while the search is on, and set as it comes and as it goes, never while typing.
    expect(bar).toContain("model.active ? { title: searchTitle, close:");
    expect(bar).toContain("[model.active, searchTitle, closeLabel, end]");
    // The screen gives the bar to the search: its title, its close alone at the leading side (where iOS puts a mode's
    // close), none of the root's buttons nor its mark.
    const shell = read("src/ui/LargeTitleScreen.tsx");
    expect(shell).toContain("return search ? { leftActions: [search.close] } : null;");
    expect(shell.match(/useHeaderActionOptions\(searchItems\(search\) \?\? \{/g)).toHaveLength(2);
    const system = shell.slice(
      shell.indexOf("function SystemTitleScreen("),
      shell.indexOf("function DrawnTitleScreen("),
    );
    expect(system).toContain("const barTitle = search?.title ?? title;");
    expect(system).toMatch(/title: barTitle,\s*headerTitle: barTitle,/);
    // Folded while the search's content is in view: the bar keeps one height under it.
    expect(system).toContain("headerLargeTitleEnabled: !collapsed,");
    const drawn = shell.slice(shell.indexOf("function DrawnTitleScreen("));
    // Over Conversas' drawn title the bar's plain title is the search's, never the root's fading one.
    expect(drawn).toContain("const plainTitle = search?.title ?? (collapsed || searching ? title : null);");
    expect(drawn).toContain(
      "headerTitle: plainTitle ?? (() => <FadingHeaderTitle y={y} from={FOLD.barFrom} to={FOLD.barTo} text={title} />),",
    );
    // The slot says the bar's shape: a title and one close.
    const slot = read("src/ui/searchSlot.ts");
    expect(slot).toContain("bar: SearchSlotBar | null;");
    expect(slot).toMatch(/export interface SearchSlotBar \{\s*title: string;\s*close: HeaderAction;\s*\}/);
  });

  test("the close ends the search exactly as the X beside the field does: words cleared, keyboard down, search over", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    // The field's own cancel (react-native-screens' `cancelSearch`: the text cleared, the system's search deactivated,
    // its cancel and its empty text reported), and the model's cancel at once (words, chips, focus, keyboard).
    expect(bar).toMatch(
      /const end = useLatest\(\(\) => \{\s*bar\.current\?\.cancelSearch\(\);\s*model\.cancel\(\);\s*\}\);/,
    );
    // The field's X reports its cancel to the same model, so both ways end alike.
    expect(bar).toContain("onCancelButtonPress={onClose}");
    const model = read("src/features/search/model.ts");
    expect(model).toMatch(
      /const cancel = \(\) => \{\s*setQ\(""\);\s*setChips\(\[\]\);\s*setSearching\(false\);\s*words\.blur\(\);\s*Keyboard\.dismiss\(\);\s*\};/,
    );
    // The preview leaves the search the same way, by the close's own action.
    expect(bar).toContain("cancel: end,");
  });

  test("the search ends only when the person ends it: a drag puts the keyboard away and the search stays", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    // A blur alone (the keyboard put away as the list is dragged) never ends it, with words or none: the field has no
    // blur handler, and nothing asks whether words are typed to decide it.
    expect(bar).not.toContain("onBlur");
    expect(bar).not.toContain("hasWords");
    // The lists still put the keyboard away as they are dragged, as the system's own searches do.
    const shell = read("src/ui/LargeTitleScreen.tsx");
    expect(shell.match(/keyboardDismissMode="on-drag"/g)).toHaveLength(2);
    // The system's search closing ends the app's: its X (the cancel the field reports) and `onClose` (the search
    // controller dismissed, or no longer active once the field's editing has ended), each the model's cancel.
    expect(bar).toContain("const onClose = useLatest(() => model.cancel());");
    expect(bar).toContain("onCancelButtonPress={onClose}");
    expect(bar).toContain("onClose={onClose}");
    // The app ending it closes the system's too: the top bar's close and a place opened from the menu both go through
    // `end`, which deactivates the system's search, then cancels the model's.
    expect(bar).toMatch(/const end = useLatest\(\(\) => \{\s*bar\.current\?\.cancelSearch\(\);\s*model\.cancel\(\);/);
    expect(bar).toContain('close: { icon: "x", sf: "xmark", label: closeLabel, onPress: end }');
    expect(bar).toContain("if (model.active) end();");
    // No other end: the model's cancel runs from `end` and from the system's close, nowhere else.
    expect(bar.match(/model\.cancel\(\)/g)).toHaveLength(2);
    // The text the X clears comes with its cancel, before the app draws again: words the field already has are no
    // change, so the filters the cancel took out don't come back.
    const change = bar.slice(bar.indexOf("const onChangeText = useLatest("), bar.indexOf("const onSearchButtonPress"));
    expect(change).toMatch(
      /if \(e\.nativeEvent\.text === typed\.current\) return;\s*typed\.current = e\.nativeEvent\.text;\s*model\.change\(e\.nativeEvent\.text\);/,
    );
  });

  test("react-native-screens reports the system's search closing on iOS (`onClose`), which a blur cannot tell", () => {
    const patch = root("patches/react-native-screens@4.30.0.patch");
    const from = patch.indexOf("+++ b/ios/RNSSearchBar.mm");
    expect(from).toBeGreaterThan(0);
    const mm = patch.slice(from, patch.indexOf("\ndiff --git", from));
    // The search bar is its search controller's delegate, only to hear it close: the presentation stays the default.
    expect(mm).toContain("\n+@interface RNSSearchBar () <UISearchControllerDelegate>\n");
    expect(mm).toContain("\n+  _controller.delegate = self;\n");
    expect(mm).not.toContain("presentSearchController:(");
    // Its dismissal, as it starts, is reported as onClose: the spec's event (Android's), which iOS never sent.
    expect(mm).toMatch(
      /\n\+- \(void\)willDismissSearchController:\(UISearchController \*\)searchController\n\+\{\n\+ {2}\[self emitOnCloseEvent\];\n\+\}\n/,
    );
    expect(mm).toContain("\n+        ->onClose(react::RNSSearchBarEventEmitter::OnClose{});\n");
    // A close that doesn't reach the delegate still ends the field's editing: once that turn is over, a search
    // controller no longer active is reported as onClose too. A drag leaves it active, so its blur sends nothing more.
    expect(mm).toMatch(
      /\n {3}\[self emitOnBlurEvent\];\n {3}\[self hideCancelButton\];\n(?:\+ {2}\/\/ .*\n)+\+ {2}__weak auto weakSelf = self;\n\+ {2}dispatch_async\(dispatch_get_main_queue\(\), \^\{\n\+ {4}auto strongSelf = weakSelf;\n\+ {4}if \(strongSelf && !strongSelf->_controller\.active\) \{\n\+ {6}\[strongSelf emitOnCloseEvent\];\n\+ {4}\}\n\+ {2}\}\);\n \}\n/,
    );
    // Those two, and nothing else, send it.
    expect(mm.match(/\[(?:self|strongSelf) emitOnCloseEvent\]/g)).toHaveLength(2);
    // It only adds: the blur, the cancel and the text are reported as before.
    expect(mm).not.toMatch(/^-/m);
  });

  test("the search bar's part of the patch counts its lines and starts each hunk where the last left off", () => {
    // This part is edited by hand, and a hunk whose counts are off makes the whole patch corrupt, with every native
    // change in it.
    const patch = root("patches/react-native-screens@4.30.0.patch");
    const start = patch.indexOf("diff --git a/ios/RNSSearchBar.mm b/ios/RNSSearchBar.mm");
    expect(start).toBeGreaterThan(0);
    const hunks = patch.slice(start, patch.indexOf("\ndiff --git", start)).split("\n@@ ").slice(1);
    expect(hunks.length).toBeGreaterThan(0);
    let shift = 0;
    for (const hunk of hunks) {
      const [header = "", ...body] = hunk.split("\n");
      const counts = /^-(\d+),(\d+) \+(\d+),(\d+) @@/.exec(header);
      expect(counts).not.toBeNull();
      const from = Number(counts?.[1]);
      const before = Number(counts?.[2]);
      const to = Number(counts?.[3]);
      const after = Number(counts?.[4]);
      expect({
        before: body.filter((line) => line.startsWith(" ") || line.startsWith("-")).length,
        after: body.filter((line) => line.startsWith(" ") || line.startsWith("+")).length,
      }).toEqual({ before, after });
      expect(to).toBe(from + shift);
      shift += after - before;
    }
  });

  test("the app's own search fields keep the rule: a blur ends nothing on the search tab's page or in the Drive", () => {
    // On the toolbar's iPhone the search tab's page is the toolbar's search (above); elsewhere, and in the Drive's
    // sheet and folders, the field is the app's own, whose blur only lets the focus go.
    expect(read("src/features/search/SearchScreen.tsx")).toContain(
      'if (docked) return <LargeTitleScreen title={t("mobile.find.title")} />;',
    );
    expect(read("src/ui/SearchField.tsx")).toMatch(
      /onBlur=\{\(e\) => \{\s*setFocused\(false\);\s*onBlur\?\.\(e\);\s*\}\}/,
    );
    for (const screen of ["src/features/search/SearchScreen.tsx", "src/features/drive/DriveScreen.tsx"])
      expect(read(screen)).not.toContain("onBlur");
  });

  test("the work line rides over the toolbar in a capsule, and the lists keep its room", () => {
    expect(ALONG_LINE).toBe(44);
    expect(ALONG_OVER_TOOLBAR).toBe(ALONG_LINE + 12);
    // Its foot over the toolbar's glass by the room the toolbar keeps between its own items, as the system's accessory
    // stands, from the screen's bottom edge as the system places the toolbar (the root's bottom safe area doesn't hold
    // it): 88 over that edge. Its ends line up with the toolbar's items (their margins).
    expect(TOOLBAR_RISE).toBe(TOOLBAR_TOP + TOOLBAR_SPACING);
    expect(TOOLBAR_RISE).toBe(88);
    const line = read("src/features/work-along/WorkAlong.tsx");
    expect(line).toContain("export function AlongOverToolbar() {");
    expect(line).toContain("style={[styles.over, { bottom: TOOLBAR_RISE }]}");
    expect(line).toContain('over: { position: "absolute", left: TOOLBAR_MARGIN, right: TOOLBAR_MARGIN },');
    // The system's glass is not drawn under a view that starts at no opacity: the capsule has no fade.
    expect(line.slice(line.indexOf("export function AlongOverToolbar"))).not.toMatch(/^.*entering=/m);
  });
});

describe("the app's screens twice: under the sheets, and inside a section sheet", () => {
  test("one folder, two groups (expo-router's array group), each with its first screen", () => {
    expect(existsSync(join(APP, SHARED))).toBe(true);
    const layout = read(`${SHARED}/_layout.tsx`);
    // The tabs anchor the screens under the sheets; a section's first screen anchors the sheet's copy.
    expect(layout).toContain(
      'export const unstable_settings = { anchor: "(tabs)", sheet: { anchor: "section/[name]" } };',
    );
    expect(SECTION_ROUTE).toBe("section/[name]");
    // Which copy is told by the segment expo-router hands a layout: `(main)` or `(sheet)`.
    expect(layout).toContain("export default function AppScreens({ segment }: { segment?: string }) {");
    expect(layout).toContain("return segment === SHEET_GROUP ? <SheetCopy /> : <MainStack />;");
    // The same options and listeners in both, a section's first screen with its tab root's bar; the screens under the
    // sheets also tell the router what is in front of them.
    expect(layout).toContain("if (route.name === SECTION_ROUTE) return section(route.params);");
    expect(layout).toContain(
      "return <SectionSheetStack screenOptions={screenOptions} screenListeners={stackListeners} />;",
    );
    expect(layout).toContain("<Stack screenOptions={screenOptions} screenListeners={mainListeners}>");
    expect(layout).toMatch(
      /const mainListeners = \(props: Parameters<typeof stackListeners>\[0\]\) => \(\{\s*\.\.\.stackListeners\(props\),/,
    );
  });

  test("the app's sheets present the sheet's copy full height", () => {
    const sheets = read("app/(app)/_layout.tsx");
    expect(sheets).toContain('export const unstable_settings = { anchor: "(main)" };');
    expect(sheets).toContain('<Sheet.Screen name="(main)" />');
    expect(sheets).toContain('<Sheet.Screen name="(sheet)" options={full} />');
  });

  test("a section's first screen: its tab root's screen, its bar, the sheet's close; an unknown one lands on Chats", () => {
    const route = read(`${SHARED}/section/[name].tsx`);
    expect(route).toContain('if (!isSheetSection(name)) return <LandOn href="/" />;');
    expect(route).toContain("<SheetRoot>");
    expect(route).toContain('if (name === "drive") return <DriveScreen highlightId={artifact} />;');
    expect(route).toContain('if (name === "agents") return <AgentsScreen />;');
    expect(route).toContain('if (name === "members") return <MembersPage />;');
    expect(route).toContain('if (name === "activity") return <ActivityScreen />;');
    expect(route).toContain("return <ConnectorsScreen />;");
    // No toolbar inside a sheet.
    expect(route).not.toContain("SectionRoot");
    const sheet = read("src/features/dock/SectionSheet.tsx");
    // The tab roots' bar (`TabStack`): its large title, its title, its background; Members and Connectors on the
    // grouped gray.
    expect(sheet).toContain("...largeTitle,");
    expect(sheet).toContain('title: section ? t(SECTION_TITLE[section]) : "",');
    expect(sheet).toContain(
      "contentStyle: { backgroundColor: isGroupedSection(section) ? colors.grouped : colors.bg, ...side },",
    );
    // The close only on the sheet's first screen: a section pushed inside a sheet has the system's back.
    expect(sheet).toContain("const first = navigation.getState()?.routes[0]?.key === route.key;");
    expect(sheet).toContain(
      'first ? { icon: "x", sf: "xmark", label: t("mobile.common.close"), onPress: () => goBack() } : null',
    );
  });

  test("a section pushed inside another section's sheet goes back and comes in as every pushed screen does", () => {
    const sheet = read("src/features/dock/SectionSheet.tsx");
    const hook = sheet.slice(
      sheet.indexOf("export function useSectionOptions("),
      sheet.indexOf("export function SheetRoot("),
    );
    // The pushed screens' back and slide, under the section's large-title options (View in Drive from a file in the
    // Agents sheet, a link to Inbox while a sheet is up): its back showed the title under it, with no Reduce Motion fade.
    expect(hook).toContain("const { headerBackButtonDisplayMode, headerBackTitle, animation } = usePushedOptions();");
    expect(hook).toMatch(
      /return \{\s*headerBackButtonDisplayMode,\s*headerBackTitle,\s*animation,\s*\.\.\.largeTitle,/,
    );
    // What they are: the chevron alone, named Back for VoiceOver, and a fade under Reduce Motion.
    const nav = read("src/ui/navigation.tsx");
    const pushed = nav.slice(nav.indexOf("export function usePushedOptions("), nav.indexOf("export function goBack("));
    expect(pushed).toContain('headerBackButtonDisplayMode: "minimal",');
    expect(pushed).toContain("headerBackTitle: backTitle,");
    expect(pushed).toContain('animation: reducedMotion ? "fade" : "slide_from_right",');
    // The large title's options set none of them, so the section's own never undo them.
    const large = nav.slice(
      nav.indexOf("export function useLargeTitleOptions("),
      nav.indexOf("export function TabStack("),
    );
    for (const key of ["headerBackButtonDisplayMode", "headerBackTitle", "animation"]) expect(large).not.toContain(key);
    // The app's sheet copy and the preview's both take a section's options from here.
    expect(read(`${SHARED}/_layout.tsx`)).toContain("if (route.name === SECTION_ROUTE) return section(route.params);");
    expect(read("app/preview/(dock)/(sheet)/_layout.tsx")).toContain(
      "route.name === SECTION_ROUTE ? section(route.params) : page;",
    );
  });

  test("the close is the system's bar button, first on the leading side, where the screen's own mark stood", () => {
    const actions = read("src/ui/headerActions.tsx");
    expect(actions).toContain("export const SheetClose = createContext<HeaderAction | null>(null);");
    expect(actions).toContain("const close = IOS ? sheetClose : null;");
    expect(actions).toContain("const leading = close ? [close, ...(leftActions ?? [])] : leftActions;");
    expect(actions).toContain("const hasLeft = left != null && !close;");
    // Native left items (`unstable_headerLeftItems`): an SF Symbol bar button, said by its label (its words alone for a
    // text action: the first run's "Sign out").
    expect(actions).toContain("options.unstable_headerLeftItems = lefts.length");
    expect(actions).toContain("...(a.text ? {} : { icon: barIcon(a) }),");
    // A pushed large title (Connectors) sets its bar's items when only the close is there.
    expect(read("src/features/shared/parts.tsx")).toContain(
      "const hasActions = (actions?.length ?? 0) > 0 || lead != null || closes;",
    );
    // The tab roots' workspace mark stays under the sheet: in one, a section's leading side is its close, or the
    // system's back where it is pushed inside the sheet (a leading item of its own would stand in its place).
    expect(read("src/features/shared/tabHeader.tsx")).toContain(
      "if (inSheet) return { left: undefined, trail: undefined, actions };",
    );
  });

  test("the sheet's copy: Android lands under the sheets, the router knows it is up, its color follows the screen", () => {
    const layout = read(`${SHARED}/_layout.tsx`);
    expect(layout).toContain('if (Platform.OS === "android") return <LandOn href={androidPlace(name)} />;');
    expect(layout).toMatch(
      /`\/\$\{BASE_GROUP\}\$\{isMenuSection\(name\) \? DOCK_HREF\[name\] : name === "connectors" \? "\/connectors" : ""\}`/,
    );
    const sheet = read("src/features/dock/SectionSheet.tsx");
    // Held from the first frame (a layout effect, before any screen in it follows a link) until it is gone, with how
    // it closes: back down to its navigator's base route, every sheet over it closing.
    expect(sheet).toMatch(/useLayoutEffect\(\s*\(\) =>\s*holdSectionSheet\(\(\) => \{/);
    expect(sheet).toContain('if (base) latest.current.dispatch({ type: "POP_TO", payload: { name: base } });');
    expect(sheet).toContain("sheet.setOptions({ backgroundColor: background } as never);");
    expect(sheet).toContain("follow(backgroundOf(screenOptions({ route: props.route })));");
    expect(sheet).toContain("<InSectionSheet.Provider value>");
  });

  test("a drag down from the top of a section sheet's list is the sheet's: no list in it has a pull to refresh", () => {
    // iOS hands a pull at the list's top to the scroll view's refresh control before the sheet (React Native sets it as
    // the scroll view's `refreshControl`): with one, the list reloaded and the sheet moved only from its bar. Every list
    // takes the app's control, which draws none inside a section sheet and is the system's everywhere else.
    const control = read("src/ui/RefreshControl.tsx");
    expect(control).toContain(
      'import { type RefreshControlProps, RefreshControl as SystemRefreshControl } from "react-native";',
    );
    expect(control).toContain("const inSheet = useContext(InSectionSheet);");
    expect(control).toContain("if (inSheet) return props.children ?? null;");
    expect(control).toContain("return <SystemRefreshControl {...props} />;");
    expect(read("src/ui/index.ts")).toContain('export { RefreshControl } from "./RefreshControl";');
    // The sheet's stack tells every screen in it, the ones pushed inside it too; the context is a leaf of the kit.
    expect(read("src/ui/inSectionSheet.ts")).toContain("export const InSectionSheet = createContext(false);");
    const sheet = read("src/features/dock/SectionSheet.tsx");
    expect(sheet).toContain('import { InSectionSheet } from "@/ui/inSectionSheet";');
    expect(sheet).toMatch(/<InSectionSheet\.Provider value>\s*<Stack screenOptions=\{screenOptions\}/);
    // No list takes React Native's own: not the sections' first screens (the tab roots' large title for Drive, Agents
    // and Inbox, Connectors' pushed one), nor any screen a sheet pushes.
    const lists = SOURCES.filter((file) => /<RefreshControl\b/.test(read(file)));
    expect(lists).toContain("src/ui/LargeTitleScreen.tsx");
    expect(lists).toContain("src/features/connectors/ConnectorsScreen.tsx");
    expect(lists).toContain("src/features/drive/DriveScreen.tsx");
    expect(lists.length).toBeGreaterThan(30);
    for (const file of lists.filter((f) => f !== "src/ui/RefreshControl.tsx")) {
      const kit = file.startsWith("src/ui/") ? "./RefreshControl" : "@/ui";
      expect({ file, ours: valuesFrom(read(file), kit).includes("RefreshControl") }).toEqual({ file, ours: true });
    }
    // A refresh control is imported from the kit alone: React Native's own only into the kit's, and none from another
    // library (the gesture library's RefreshControl and LegacyRefreshControl wrap React Native's).
    const kitModules = ["@/ui", "@/ui/RefreshControl", "./RefreshControl"];
    const controls = SOURCES.flatMap((file) =>
      importsOf(read(file))
        .filter(({ module, names }) => !kitModules.includes(module) && names.some((n) => n?.endsWith("RefreshControl")))
        .map(({ module }) => `${file} from ${module}`),
    );
    expect(controls).toEqual(["src/ui/RefreshControl.tsx from react-native"]);
    // Nor is React Native's own reached past a named import: on a namespace import of it, or through `require`.
    expect(SOURCES.filter((file) => reachesSystemRefresh(read(file)))).toEqual([]);
    expect(reachesSystemRefresh('import * as RN from "react-native";\nconst pull = <RN.RefreshControl />;')).toBe(true);
    expect(reachesSystemRefresh('const { RefreshControl } = require("react-native");')).toBe(true);
    // Nor does a list make React Native's own from `onRefresh`: a FlatList, SectionList or LegendList given it puts one
    // on its scroll view (unless it is passed a `refreshControl`). Only the kit's control is given `onRefresh`, and the
    // pages that hand it on to it (`SettingsPage`, the You pages' `Page`); a list takes `refreshControl` with the kit's.
    const given = SOURCES.flatMap((file) =>
      openingTags(read(file))
        .filter(takesRefresh)
        .map((tag) => `${file}: ${tag.name}`),
    );
    expect(given.filter((tag) => !/: (?:RefreshControl|SettingsPage|Page)$/.test(tag))).toEqual([]);
    expect(given).toContain("src/ui/LargeTitleScreen.tsx: RefreshControl");
    expect(given).toContain("src/features/members/MembersPage.tsx: Page");
    expect(given).toContain("src/features/settings/AuditScreen.tsx: SettingsPage");
    expect(read("src/features/settings/parts.tsx")).toContain(
      "return onRefresh ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} /> : undefined;",
    );
    expect(read("src/features/me/parts.tsx")).toContain(
      "? { refreshControl: <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} /> }",
    );
    // How a tag is read: an arrow's `>`, a comment, an element passed as a prop and a spread neither end nor hide one.
    const sample = [
      "<FlatList renderItem={({ item }) => <Row item={item} />} // the list's rows",
      "  onRefresh={read} refreshing={busy} />",
      "<FlatList refreshControl={<RefreshControl refreshing={busy} onRefresh={read} />} />",
      "<Animated.FlatList {...(more ? { onRefresh: read, refreshing: busy } : {})} />",
    ].join("\n");
    expect(openingTags(sample).map((tag) => `${tag.name} ${takesRefresh(tag)}`)).toEqual([
      "FlatList true",
      "Row false",
      "FlatList false",
      "RefreshControl true",
      "Animated.FlatList true",
    ]);
  });

  test("the system's sheet takes that drag from the list itself: TrueSheet is pointed at no scroll view there", () => {
    // TrueSheet follows one scroll view per sheet (`scrollableRef`), never a stack's screen in front; on iOS it would add
    // its own keyboard inset to it, hide iOS 26's scroll edge effects under the bar and report its drags. The drag at
    // the list's top is UIKit's either way.
    const sheet = read("src/features/dock/SectionSheet.tsx");
    expect(sheet).not.toContain("scrollableRef:");
    expect(sheet).not.toContain("scrollableOptions");
    // The one option set from inside the sheet is its color, which follows the screen in front.
    expect(sheet.match(/\.setOptions\(/g)).toHaveLength(1);
    expect(read("app/(app)/_layout.tsx")).toContain("full: sheet([1]),");
    const kit = read("src/ui/Sheet.tsx");
    const route = kit.slice(
      kit.indexOf("export function useRouteSheetOptions("),
      kit.indexOf("export function useRouteSheetScrollable("),
    );
    expect(route).not.toContain("scrollable");
    // The section screens' lists hang on no sheet's scrollable either.
    for (const file of [
      "src/features/drive/DriveScreen.tsx",
      "src/features/agents/AgentsScreen.tsx",
      "src/features/activity/ActivityScreen.tsx",
      "src/features/connectors/ConnectorsScreen.tsx",
      "src/ui/LargeTitleScreen.tsx",
      "src/features/shared/PushedLargeTitle.tsx",
    ])
      expect({ file, wired: /scrollableRef|useRouteSheetScrollable/.test(read(file)) }).toEqual({ file, wired: false });
  });

  test("Connectors keeps its plain links: inside the sheet they land in the sheet's copy", () => {
    expect(CONNECTORS).toBe("/connectors");
    expect(connectorsHref("/category", { c: "dev", personal: undefined })).toBe("/connectors/category?c=dev");
    expect(connectorsHref("/a b")).toBe("/connectors/a b");
    expect(connectorsHref("/tools", { id: "c 1" })).toBe("/connectors/tools?id=c%201");
    expect(read("src/features/connectors/nav.ts")).not.toContain("connectors-sheet");
    // Pushed over the app's screens from You, an agent's page or a card, as always.
    expect(placeOf("/connectors", { docked: true, sheetUp: false })).toEqual({ kind: "as-is" });
    expect(placeOf("/connectors/tools", { docked: true, sheetUp: true })).toEqual({ kind: "as-is" });
  });
});

describe("the router follows a link where it lives on this phone", () => {
  test("docked, a section's tab root opens its sheet; elsewhere its tab", () => {
    for (const section of MENU_SECTIONS) {
      expect(placeOf(DOCK_HREF[section], { docked: true, sheetUp: false })).toEqual({ kind: "sheet", section });
      expect(placeOf(DOCK_HREF[section], { docked: true, sheetUp: true })).toEqual({ kind: "sheet", section });
      expect(placeOf(DOCK_HREF[section], { docked: false, sheetUp: false })).toEqual({ kind: "as-is" });
    }
    // Only the exact root: a page under it is a screen of its own.
    expect(placeOf("/drive/x", { docked: true, sheetUp: false })).toEqual({ kind: "as-is" });
  });

  test("while a section sheet is up, a conversation opens under it, named with its group; a tab's root leaves it", () => {
    const up = { docked: true, sheetUp: true };
    expect(placeOf("/chat/c1", up)).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    // A tab's root leaves the sheet: it closes, and the link is followed from the screens under it once it is gone.
    expect(placeOf("/", up)).toEqual({ kind: "leave", path: "/(main)" });
    expect(placeOf("/search", up)).toEqual({ kind: "leave", path: "/(main)/search" });
    // Unfolded with a sheet up (not docked), a section's root is its tab again, under the sheet.
    expect(placeOf("/agents", { docked: false, sheetUp: true })).toEqual({ kind: "leave", path: "/(main)/agents" });
    // Everything else stays in the sheet: expo-router ranks the sheet's copy of the route first there.
    for (const path of ["/agent/a1", "/file/f1", "/approval/p1", "/mission/m1", "/conversations/threads", "/me"])
      expect(placeOf(path, up)).toEqual({ kind: "as-is" });
    // With no sheet up, nothing moves; a group named in the link is where it goes.
    expect(placeOf("/chat/c1", { docked: true, sheetUp: false })).toEqual({ kind: "as-is" });
    expect(placeOf("/(main)/chat/c1", up)).toEqual({ kind: "as-is" });
    expect(placeOf("/(sheet)/section/drive", up)).toEqual({ kind: "as-is" });
    // The link keeps its query, and its params when it is expo-router's object.
    expect(withPath("/chat/c1?thread=t1", "/(main)/chat/c1")).toBe("/(main)/chat/c1?thread=t1");
    expect(withPath({ pathname: "/drive", params: { artifact: "f1" } }, "/(sheet)/section/drive")).toEqual({
      pathname: "/(sheet)/section/drive",
      params: { artifact: "f1" },
    });
    // A tab's root named with its group is still one: a screen leaving for it goes down to it.
    expect(landsOnRoot("/(main)")).toBe(true);
    expect(landsOnRoot("/(main)/drive")).toBe(true);
    expect(landsOnRoot({ pathname: "/(main)/search" })).toBe(true);
    expect(landsOnRoot("/(sheet)/section/drive")).toBe(false);
  });

  test("a browser request's bare link opens where it is followed; from a sheet, its way on is placed from inside it", () => {
    const up = { docked: true, sheetUp: true };
    // No conversation of its own: from a sheet it opens in the sheet's copy. Sent under the sheet, it mounted while
    // the sheet was still sliding away, and its way on was placed as if from inside the sheet.
    expect(placeOf("/handoff/h1", up)).toEqual({ kind: "as-is" });
    expect(placeOf("/handoff/h1", { docked: true, sheetUp: false })).toEqual({ kind: "as-is" });
    expect(existsSync(join(APP, SHARED, "handoff/[id].tsx"))).toBe(true);
    const release = holdSectionSheet();
    expect(placeNow("/handoff/h1")).toEqual({ kind: "as-is" });
    // Its way on (`landOn`): to its conversation, replacing it, which leaves the sheet (the bare screen goes with the
    // sheet), in one action unless another conversation is in front under the sheet; with nothing waiting any more,
    // down to Inbox: the sheet's own first screen.
    const route = read(`${SHARED}/handoff/[id].tsx`);
    expect(route).toContain('landOn(href && !href.startsWith("/handoff/") ? href : "/activity");');
    expect(placeNow("/chat/c1?handoff=h1")).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    noteBaseStack({
      index: 1,
      routes: [{ name: "(tabs)" }, { name: CONVERSATION_ROUTE, params: { channelId: "c2" } }],
    });
    expect(placeNow("/chat/c1?handoff=h1")).toEqual({ kind: "leave", path: "/(main)/chat/c1", push: true });
    noteBaseStack(undefined);
    const run = recorder();
    openSectionLink("/activity", "activity", "dismissTo", run.router);
    expect(run.calls).toEqual(["dismissTo /(sheet)/section/activity"]);
    release();
  });

  test("a conversation followed from a sheet over another one leaves the sheet and is pushed over it", () => {
    const up = { docked: true, sheetUp: true };
    const c1 = { channelId: "c1", threadId: null };
    const t1 = { channelId: "c1", threadId: "t1" };
    const pushed = (path: string) => ({ kind: "leave", path, push: true });
    expect(CONVERSATION_ROUTE).toBe("chat/[channelId]");
    expect(existsSync(join(APP, SHARED, `${CONVERSATION_ROUTE}.tsx`))).toBe(true);
    // In one action only TrueSheet's navigator gets the link's push: expo-router reaches the stack under it with a
    // navigation without pop, and a conversation in front there (no id of its own) took the new one's params in its
    // place. So over another conversation the sheet closes and the link is pushed from the screens under it, as it
    // asked or not: what it would replace (a bare link's own screen) went with the sheet.
    expect(placeOf("/chat/c2", { ...up, under: c1 })).toEqual(pushed("/(main)/chat/c2"));
    // A thread and its channel are two conversations: a thread of the one in front is pushed over it, and so are its
    // channel and another of its threads over a thread in front.
    expect(placeOf("/chat/c1?thread=t1", { ...up, under: c1 })).toEqual(pushed("/(main)/chat/c1"));
    expect(placeOf("/chat/c1", { ...up, under: t1 })).toEqual(pushed("/(main)/chat/c1"));
    expect(placeOf("/chat/c1?thread=t2", { ...up, under: t1 })).toEqual(pushed("/(main)/chat/c1"));
    // Over the tabs or any other screen (no conversation in front) a conversation still opens in one action; a tab's
    // root leaves as it asked.
    for (const under of [null, undefined])
      expect(placeOf("/chat/c2", { ...up, under })).toEqual({ kind: "base", path: "/(main)/chat/c2" });
    expect(placeOf("/", { ...up, under: c1 })).toEqual({ kind: "leave", path: "/(main)" });
    expect(placeOf("/agent/a1", { ...up, under: c1 })).toEqual({ kind: "as-is" });
    // No sheet up: nothing moves.
    expect(placeOf("/chat/c2", { docked: true, sheetUp: false, under: c1 })).toEqual({ kind: "as-is" });
  });

  test("a link to the conversation in front under the sheet goes back to it in one action, never a second copy", () => {
    const up = { docked: true, sheetUp: true };
    const c1 = { channelId: "c1", threadId: null };
    const t1 = { channelId: "c1", threadId: "t1" };
    const back = (path: string) => ({ kind: "base", path });
    // The same channel and thread: the sheet closes as it lands there, the conversation taking the link's params (a
    // message to open at, a request's card); a thread that is the channel's own id is the channel, as `chatHref` says.
    for (const href of ["/chat/c1", "/chat/c1?m=x", "/chat/c1?handoff=h1", "/chat/c1?thread=c1"])
      expect(placeOf(href, { ...up, under: c1 })).toEqual(back("/(main)/chat/c1"));
    expect(placeOf("/chat/c1?thread=t1&m=x", { ...up, under: t1 })).toEqual(back("/(main)/chat/c1"));
    // expo-router's object form: the thread among its params, the channel in its path or among its params.
    expect(placeOf({ pathname: "/chat/c1", params: { thread: "t1" } }, { ...up, under: t1 })).toEqual(
      back("/(main)/chat/c1"),
    );
    const byParams = (channelId: string) => ({ pathname: "/chat/[channelId]", params: { channelId } });
    expect(placeOf(byParams("c1"), { ...up, under: c1 })).toEqual(back("/(main)/chat/[channelId]"));
    expect(placeOf(byParams("c2"), { ...up, under: c1 })).toEqual({
      kind: "leave",
      path: "/(main)/chat/[channelId]",
      push: true,
    });
    // How the router reads the conversation a link opens, and the one a route in front shows.
    expect(hrefConversation("/chat/c1?thread=t1&m=x")).toEqual(t1);
    expect(hrefConversation("/chat/c1?m=x#top")).toEqual(c1);
    expect(hrefConversation("/chat/c1?thread=c1")).toEqual(c1);
    expect(hrefConversation("/agent/a1")).toBeNull();
    expect(hrefConversation({ pathname: "/chat/[channelId]" })).toBeNull();
    expect(routeConversation({ name: CONVERSATION_ROUTE, params: { channelId: "c1", thread: "t1", m: "x" } })).toEqual(
      t1,
    );
    expect(routeConversation({ name: CONVERSATION_ROUTE, params: { channelId: "c1", m: "t1" } })).toEqual(c1);
    expect(routeConversation({ name: "file/[id]", params: { id: "f1" } })).toBeNull();
    expect(routeConversation({ name: "(tabs)" })).toBeNull();
  });

  test("the router reads what is in front under the sheets from their stack's every state", () => {
    const release = holdSectionSheet();
    const chat = (params: object) => ({ name: CONVERSATION_ROUTE, params });
    // A section sheet opened over a conversation (a card in it opened Inbox, View in Drive from a file opened there).
    noteBaseStack({ index: 1, routes: [{ name: "(tabs)" }, chat({ channelId: "c1" })] });
    expect(placeNow("/chat/c2?m=x")).toEqual({ kind: "leave", path: "/(main)/chat/c2", push: true });
    expect(placeNow("/chat/c1?thread=t1")).toEqual({ kind: "leave", path: "/(main)/chat/c1", push: true });
    // A link to that same conversation goes back to it in one action, as before: never a second copy of it.
    expect(placeNow("/chat/c1")).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    expect(placeNow("/chat/c1?m=x")).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    // A thread in front, its conversation under it: its own link goes back to it, its channel's is pushed over it.
    noteBaseStack({
      index: 2,
      routes: [{ name: "(tabs)" }, chat({ channelId: "c1", m: "t1" }), chat({ channelId: "c1", thread: "t1" })],
    });
    expect(placeNow("/chat/c1?thread=t1&m=x")).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    expect(placeNow("/chat/c1")).toEqual({ kind: "leave", path: "/(main)/chat/c1", push: true });
    // Over the tabs, or a file opened from a conversation: in one action.
    noteBaseStack({ index: 0, routes: [{ name: "(tabs)" }] });
    expect(placeNow("/chat/c2")).toEqual({ kind: "base", path: "/(main)/chat/c2" });
    noteBaseStack({ index: 2, routes: [{ name: "(tabs)" }, chat({ channelId: "c1" }), { name: "file/[id]" }] });
    expect(placeNow("/chat/c2")).toEqual({ kind: "base", path: "/(main)/chat/c2" });
    noteBaseStack(undefined);
    expect(placeNow("/chat/c2")).toEqual({ kind: "base", path: "/(main)/chat/c2" });
    release();
    // Told by the screens under the sheets on each new state of their stack, whatever changed it; the sheet's own
    // stack tells nothing.
    const layout = read(`${SHARED}/_layout.tsx`);
    expect(layout).toContain("state: (e: { data?: { state?: StackState } }) => noteBaseStack(e.data?.state),");
    expect(layout.match(/noteBaseStack\(/g)).toHaveLength(1);
    const sheets = read("src/features/dock/sheets.ts");
    expect(sheets).toContain("under = route ? routeConversation(route) : null;");
    expect(sheets).toContain("placeOf(href, { docked: isDocked(), sheetUp: sectionSheetUp(), under });");
    // The link is followed once the sheet is gone, pushed whatever it asked.
    const nav = read("src/ui/navigation.tsx");
    expect(nav).toMatch(
      /const then = place\.push \? "push" : how;\s*afterSheets\(\(\) => FOLLOW\[then\]\(href, options\)\);/,
    );
  });

  test("a section's root opens its sheet as the link asked: pushed, gone to, or gone down to", () => {
    const drive = { pathname: "/drive", params: { artifact: "f1" } };
    // From the screens under the sheets: over the screen in front; a screen leaving for it goes down to Chats.
    let run = recorder();
    openSectionLink("/agents", "agents", "navigate", run.router);
    openSectionLink(drive, "drive", "dismissTo", run.router);
    expect(run.calls).toEqual([
      "push /(sheet)/section/agents",
      "dismissTo /(main)",
      `push ${JSON.stringify({ pathname: "/(sheet)/section/drive", params: { artifact: "f1" } })}`,
    ]);
    // Inside a sheet: pushed in it, gone to in it, or down to its first screen.
    const release = holdSectionSheet();
    run = recorder();
    openSectionLink("/drive?artifact=f1", "drive", "push", run.router);
    openSectionLink("/drive?artifact=f1", "drive", "navigate", run.router);
    openSectionLink("/agents", "agents", "replace", run.router);
    expect(run.calls).toEqual([
      "push /(sheet)/section/drive?artifact=f1",
      "navigate /(sheet)/section/drive?artifact=f1",
      "dismissTo /(sheet)/section/agents",
    ]);
    release();
  });

  test("the app's router places every link it follows; nothing navigates with expo-router's own", () => {
    const nav = read("src/ui/navigation.tsx");
    expect(nav).toContain("export const router: typeof expoRouter = new Proxy(expoRouter");
    expect(nav).toContain('key === "push" || key === "navigate" || key === "replace" || key === "dismissTo";');
    expect(nav).toContain("const place = placeNow(href as AnyHref);");
    expect(nav).toContain(
      'if (place.kind === "sheet") return openSectionLink(href as AnyHref, place.section, how, sheetRouter);',
    );
    // A tab's root: the sheet closes, and the same link is followed from the screens under it once it is gone.
    expect(nav).toMatch(
      /if \(place\.kind === "leave"\) \{\s*leaveSectionSheet\(\);[^}]*const then = place\.push \? "push" : how;\s*afterSheets\(\(\) => FOLLOW\[then\]\(href, options\)\);/,
    );
    expect(nav).toContain('const to = place.kind === "base" ? (withPath(href as AnyHref, place.path) as Href) : href;');
    // A link from outside (a universal link, the app's scheme, the agents' island) is placed the same way.
    const intent = read("app/+native-intent.tsx");
    expect(intent).toContain("if (island) return placed(island);");
    // As a link from outside, a tab's root opens under the sheet at once: expo-router goes back down to it.
    expect(intent).toContain(
      'if (place.kind === "base" || place.kind === "leave") return String(withPath(href, place.path));',
    );
    expect(intent).toContain("return placed(link.href);");
    expect(intent).toContain("const there = own === null ? null : placed(own);");
    // A conversation row's link would follow itself into the sheet: inside one it opens through the app's router.
    const row = read("src/features/chats/ConversationRowView.tsx");
    expect(row).toContain("const inSheet = useContext(InSectionSheet);");
    expect(row).toContain('const peeks = Platform.OS === "ios" && peekHref !== null && !opener && !inSheet;');
    // A widget's link opens its widget: inside a sheet it stays there, as every screen but a conversation does.
    expect(read("src/features/dashboards/WidgetPeek.tsx")).toContain("<Link href={href} asChild>");
  });

  test("what the router reads: a sheet up while its stack is mounted, the toolbar while a root carries it", () => {
    expect(sectionSheetUp()).toBe(false);
    expect(isDocked()).toBe(false);
    const docked = holdDocked();
    expect(isDocked()).toBe(true);
    expect(placeNow("/drive")).toEqual({ kind: "sheet", section: "drive" });
    expect(placeNow("/chat/c1")).toEqual({ kind: "as-is" });
    const first = holdSectionSheet();
    const second = holdSectionSheet();
    expect(placeNow("/chat/c1?m=x")).toEqual({ kind: "base", path: "/(main)/chat/c1" });
    // What waits for the sheets runs once the last one is gone, in order; given back twice, a hold counts once.
    const ran: string[] = [];
    afterSheets(() => ran.push("a"));
    afterSheets(() => ran.push("b"));
    first();
    first();
    expect(ran).toEqual([]);
    expect(sectionSheetUp()).toBe(true);
    second();
    expect(ran).toEqual(["a", "b"]);
    expect(sectionSheetUp()).toBe(false);
    afterSheets(() => ran.push("now"));
    expect(ran).toEqual(["a", "b", "now"]);
    docked();
    expect(isDocked()).toBe(false);
  });

  test("a link that leaves the sheet closes the latest one up", () => {
    const closed: string[] = [];
    const first = holdSectionSheet(() => closed.push("first"));
    const second = holdSectionSheet(() => closed.push("second"));
    leaveSectionSheet();
    expect(closed).toEqual(["second"]);
    second();
    leaveSectionSheet();
    expect(closed).toEqual(["second", "first"]);
    first();
    leaveSectionSheet();
    expect(closed).toEqual(["second", "first"]);
    expect(sectionSheetUp()).toBe(false);
  });

  test("a section's hidden tab in focus lands on Chats with its sheet up, with no timer", () => {
    const bar = read("src/features/dock/SectionBar.tsx");
    expect(bar).toContain("useDockedRoot(section, base);");
    const sheet = read("src/features/dock/SectionSheet.tsx");
    const hook = sheet.slice(
      sheet.indexOf("export function useDockedRoot("),
      sheet.indexOf("export function useSectionOptions("),
    );
    expect(hook).toContain("useEffect(holdDocked, []);");
    expect(hook).toContain("if (!isMenuSection(section)) return;");
    expect(hook).toContain('router.navigate((base || "/(main)") as never);');
    expect(hook).toContain("openSectionSheet(section, base, query);");
    expect(hook).not.toContain("setTimeout");
  });
});

describe("the preview shows the sections' sheets as the app opens them", () => {
  test("its tabs under a sheet navigator, as the app's screens under theirs", () => {
    const sheets = read("app/preview/(dock)/_layout.tsx");
    expect(sheets).toContain('export const unstable_settings = { anchor: "(tabs)" };');
    expect(sheets).toContain('<Sheet.Screen name="(sheet)" options={full} />');
    const stack = read("app/preview/(dock)/(sheet)/_layout.tsx");
    expect(stack).toContain('export const unstable_settings = { anchor: "section/[name]" };');
    expect(stack).toContain('return PERF_BENCH && Platform.OS === "ios" ? <SheetStack /> : <LandOn href="/" />;');
    expect(stack).toContain("route.name === SECTION_ROUTE ? section(route.params) : page;");
    expect(stack).toContain("return <SectionSheetStack screenOptions={screenOptions} />;");
    const screens = read("src/features/preview/PreviewScreens.tsx");
    expect(screens).toContain("<SheetRoot>");
    expect(screens).toContain('export const PREVIEW_PUSHED = "/preview/agent";');
  });

  test("the toolbar's walk keeps its steps and adds each sheet, a screen pushed in one and back", () => {
    const tabs = read("app/preview/(dock)/(tabs)/_layout.tsx");
    const walk = tabs.slice(tabs.indexOf("  toolbar: ["), tabs.indexOf('{ name: "done", ms: 0 },\n  ],\n};'));
    const steps = [...walk.matchAll(/name: "([^"]+)"/g)].map((m) => m[1]);
    expect(steps).toEqual([
      "tb-chats",
      "tb-drive",
      "tb-agents",
      "tb-chats-again",
      "tb-search",
      "tb-typed",
      "tb-left",
      "tb-chats-end",
      "tb-search-end",
      "tb-left-end",
      "tb-sheet-drive",
      "tb-sheet-agents",
      "tb-sheet-pushed",
      "tb-sheet-root",
      "tb-sheet-activity",
      "tb-sheet-connectors",
      "tb-sheet-closed",
      "tb-search-page",
    ]);
    expect(tabs).toContain('{ name: "tb-sheet-drive", ms: 4200, run: () => openSectionSheet("drive", BASE) },');
    expect(tabs).toContain('{ name: "tb-sheet-pushed", ms: 4200, run: () => router.push(PREVIEW_PUSHED as never) },');
    expect(tabs).toContain("<DockBase.Provider value={BASE}>");
    // The pictures' job walks it by default.
    const ios = readFileSync(join(APP, "../../.github/workflows/ios.yml"), "utf8");
    expect(ios).toContain(
      'default: "preview?tour=toolbar&v=toolbar preview/kit preview/kit?header=menu preview/sheet"',
    );
  });
});
