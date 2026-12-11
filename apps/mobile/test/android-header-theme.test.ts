import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Android's top bar and what goes with it as Material 3 draws them: the bar's title, its tone once a page scrolls under
 * it, the band behind three-button navigation, the keyboard with no bar of iOS's over it, and a copy the system
 * confirms itself. iOS keeps its own in every case.
 */
const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");
/** A function's text, from its signature to the next top-level declaration. */
const body = (source: string, start: string, end = "\n}\n") => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  return source.slice(from, source.indexOf(end, from + start.length));
};

describe("the bar's title", () => {
  test("the native title is Title Large on Android (22sp regular), the system's own on iOS, in every stack", () => {
    const nav = src("ui/navigation.tsx");
    expect(body(nav, "export function barTitleStyle(")).toContain(
      'return ANDROID ? { color, fontFamily: "sans-serif", fontWeight: "400", fontSize: 22 } : { color };',
    );
    // The tabs' clear bars, Início's and every pushed screen's.
    expect(nav.match(/headerTitleStyle: barTitleStyle\(colors\.ink\),/g)).toHaveLength(3);
    expect(nav).not.toContain("headerTitleStyle: { color: colors.ink }");
  });

  test("the titles the app draws in a bar take the same look, and their line Label Medium", () => {
    const cover = src("ui/cover.tsx");
    expect(cover).toMatch(
      /export const BAR_TITLE: \{ variant: TextVariant; style: TextStyle \} = ANDROID\s*\? \{ variant: "title2", style: \{ fontWeight: "400" \} \}\s*: \{ variant: "body", style: \{ fontWeight: "600" \} \};/,
    );
    expect(cover).toMatch(
      /\? \{ variant: "caption", style: \{ fontWeight: "500", letterSpacing: 0\.5 \} \}\s*: \{ variant: "caption", style: null \};/,
    );
    expect(body(cover, "export function FadingHeaderTitle(")).toContain(
      "<Text variant={BAR_TITLE.variant} numberOfLines={1} style={BAR_TITLE.style}>",
    );
  });
});

describe("the bar once content scrolls under it", () => {
  test("a clear bar's band on Android is the bars' tone, solid and exactly as tall as the bar", () => {
    const backdrop = body(src("ui/cover.tsx"), "export function CoverBarBackdrop(");
    expect(backdrop).toMatch(
      /if \(ANDROID\)\s*return \(\s*<Animated\.View pointerEvents="none" style=\{\[styles\.backdrop, \{ height, backgroundColor: colors\.chrome \}, fade\]\} \/>/,
    );
    expect(src("ui/cover.tsx")).not.toContain("LinearGradient");
    expect(src("ui/cover.tsx")).not.toContain("EDGE_FADE");
    // No caller hands it a tone any more where the screens are this sweep's.
    for (const file of [
      "ui/LargeTitleScreen.tsx",
      "features/ai/ConnectAi.tsx",
      "features/connectors/ConnectionScreen.tsx",
    ])
      expect({ file, tone: /<CoverBarBackdrop[^>]*\btone=/.test(src(file)) }).toEqual({ file, tone: false });
  });

  test("a pushed screen's opaque bar takes the bars' tone through the header's native props, only on Android", () => {
    const hook = body(src("ui/navigation.tsx"), "export function useScrolledBar(");
    expect(hook).toContain("unstable_nativeProps: now ? { headerConfig: { backgroundColor: tone } } : {},");
    expect(hook).toContain("const tone = colors.chrome;");
    // A sheet's navigator has no such bar; nothing is set until the page crosses its top.
    expect(hook).toContain('if (navigation.getState()?.type !== "stack") return;');
    expect(hook).toContain("if (now === scrolled.current) return;");
    expect(hook).toContain("return ANDROID && on ? onScroll : undefined;");
    // The pages with an opaque pushed bar hand it their scroll, never in a pane (its bar is the pane's).
    for (const file of [
      "features/shared/PushedLargeTitle.tsx",
      "features/settings/parts.tsx",
      "features/usage/UsageScreen.tsx",
      "features/ai/ConnectAi.tsx",
    ])
      expect({ file, hook: src(file).includes("useScrolledBar(usePane() === null)") }).toEqual({ file, hook: true });
    expect(src("features/shared/PushedLargeTitle.tsx")).toContain(
      "{...(onScroll ? { onScroll, scrollEventThrottle: 16 } : {})}",
    );
  });
});

describe("three-button navigation over a page that scrolls under it", () => {
  test("a band in the page's color behind the buttons, never with gesture navigation nor on iOS", () => {
    const nav = src("ui/navigation.tsx");
    const scrim = body(nav, "export function NavBarScrim(");
    expect(scrim).toContain("if (!ANDROID || bottom < THREE_BUTTON_NAV) return null;");
    expect(scrim).toContain('pointerEvents="none"');
    expect(scrim).toContain("{ height: bottom, backgroundColor: withAlpha(color, NAV_SCRIM) }");
    expect(nav).toContain("const THREE_BUTTON_NAV = 40;");
    expect(nav).toContain("const NAV_SCRIM = 0.8;");
    expect(nav).toContain('navScrim: { position: "absolute", left: 0, right: 0, bottom: 0 },');
  });

  test("the pages with no bar of their own at the foot draw it; a dock or a docked action paints that strip itself", () => {
    expect(src("features/shared/PushedLargeTitle.tsx")).toContain("{dock || <NavBarScrim color={page} />}");
    expect(src("features/settings/parts.tsx")).toMatch(
      /<\/KeyboardStickyView>\s*\) : \(\s*<NavBarScrim color=\{c\.grouped\} \/>\s*\)\}/,
    );
    expect(src("features/ai/ConnectAi.tsx")).toMatch(/<\/BottomBar>\s*\) : \(\s*<NavBarScrim color=\{c\.grouped\} \/>/);
    for (const file of ["features/usage/UsageScreen.tsx", "features/connectors/ConnectionScreen.tsx"])
      expect({ file, scrim: src(file).includes("<NavBarScrim color={c.grouped} />") }).toEqual({ file, scrim: true });
  });
});

describe("Android's keyboard", () => {
  test("no bar of iOS's over it: the fields' own return keys walk a form, and nothing keeps room for a bar", () => {
    const auth = src("ui/auth/AuthScaffold.tsx");
    expect(auth).toContain('export const TOOLBAR_HEIGHT = Platform.OS === "ios" ? 42 : 0;');
    expect(body(auth, "export function KeyboardBar(")).toContain('if (Platform.OS !== "ios") return null;');
    // The forms that ask for the bar walk their fields by the keyboard's action key on Android.
    expect(src("features/settings/parts.tsx")).toContain(
      'onSubmitEditing: () => KeyboardController.setFocusTo("next"),',
    );
  });

  test("a tab's root keeps room for the keyboard over its tab bar, so what a search finds stays within reach", () => {
    const screen = src("ui/LargeTitleScreen.tsx");
    const room = body(screen, "function KeyboardRoom(");
    expect(room).toContain("const { height } = useReanimatedKeyboardAnimation();");
    expect(room).toContain("const under = NAV_BAR + bottom;");
    expect(room).toContain("({ height: Math.max(0, -height.value - under) })");
    expect(screen).toContain("const NAV_BAR = 80;");
    const drawn = body(screen, "function DrawnTitleScreen(");
    expect(drawn).toContain("{IOS ? null : <KeyboardRoom />}");
  });
});

test("Android 13 and later confirm a copy themselves: a command's toast is copyText's to show, the row still says Copiado", () => {
  const parts = src("features/settings/parts.tsx");
  // copyText alone decides where the system confirms a copy (Android 13 and later): the command has no check of its own.
  expect(parts).not.toContain("SYSTEM_SAYS_COPIED");
  expect(src("features/shared/parts.tsx")).toContain("if (copied && !SYSTEM_SAYS_COPIED) confirm?.();");
  const block = body(parts, "export function CommandBlock(");
  expect(block).toMatch(
    /void copyText\(command, \{\s*sensitive,\s*confirm: \(\) => toast\(\{ title: copiedTitle \?\? t\("machines\.commandCopied"\), icon: "copy" \}\),\s*\}\)\.then\(\(ok\) => \{\s*if \(!ok\) return;\s*successHaptic\(\);\s*setCopied\(true\);\s*\}\)/,
  );
  expect(block).toContain('label={copied ? t("common.copied") : t("common.copy")}');
  expect(block).toContain("sensitive = false,");
  // A token or a secret stays out of Android's preview of the copy and the keyboard's clipboard suggestions.
  for (const [file, call] of [
    [
      "features/settings/IntegrationsScreen.tsx",
      '<CommandBlock command={shown.token} copiedTitle={t("apps.tokens.copied")} sensitive />',
    ],
    [
      "features/routines/WebhookCard.tsx",
      '<CommandBlock command={secret} copiedTitle={t("routines.webhook.secretCopied")} sensitive />',
    ],
    [
      "features/routines/EventWebhookSetup.tsx",
      '<CommandBlock command={setup.secret} copiedTitle={t("routines.setup.copied")} sensitive />',
    ],
  ])
    expect({ file, sensitive: src(file).includes(call) }).toEqual({ file, sensitive: true });
  // The webhook's example request carries the secret while it is shown.
  expect(src("features/routines/WebhookCard.tsx")).toContain("sensitive={Boolean(data.signed && secret)}");
});

describe("over art, on Android", () => {
  test("Conectar uma IA's first page and an agent's sign-in and key: white back arrow and clock over the night, the theme's once the band is in", () => {
    // One cover for all three (`CoverStep`), which sets its own tint.
    const cover = src("features/ai/CoverStep.tsx");
    expect(cover).toContain("() => y.value < COVER_SCENE,");
    expect(cover).toContain(
      "const tint = useMemo(() => ({ headerTintColor: overNight ? NIGHT_INK : c.ink }), [overNight, c.ink]);",
    );
    expect(cover).toContain('const NIGHT_INK = "#ffffff";');
    expect(cover).toContain('{focused && (ANDROID ? overNight : !titled) ? <StatusBar style="light" /> : null}');
    expect(cover).toContain("{ANDROID ? <Stack.Screen options={tint} /> : null}");
    // The flow's other pages set the theme's: the bar keeps the last one set.
    const flow = src("features/ai/ConnectAi.tsx");
    expect(flow).toContain("const tint = useMemo(() => ({ headerTintColor: c.ink }), [c.ink]);");
    expect(flow.match(/\{barTint\}/g)).toHaveLength(1);
    for (const screen of ["AgentSignInScreen", "AgentKeyScreen"])
      expect(src(`features/ai/${screen}.tsx`)).toContain("<CoverStep");
  });

  test("a connection's head starts under the bar the navigator reports on Android", () => {
    expect(src("features/connectors/ConnectionScreen.tsx")).toContain(
      'paddingTop: Platform.OS === "android" ? headerHeight : insets.top + 56',
    );
  });
});
