import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@agenteschat/client";
import { inTimeOrder, replyingKeyOf } from "../../src/features/chat/logic";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

const at = (id: string, createdAt: string) => ({ id, createdAt }) as Pick<Message, "id" | "createdAt">;

describe("a conversation's rows are drawn again only for what changed in them", () => {
  test("who replies under which message is one key: an agent's step leaves the map, and the rows, as they were", () => {
    const a = new Map([
      ["m1", ["ada"]],
      ["m2", ["ada", "theo"]],
    ]);
    const b = new Map([
      ["m1", ["ada"]],
      ["m2", ["ada", "theo"]],
    ]);
    expect(replyingKeyOf(a)).toBe(replyingKeyOf(b));
    expect(replyingKeyOf(new Map([["m1", ["ada"]]]))).not.toBe(replyingKeyOf(a));
    expect(replyingKeyOf(new Map())).toBe("");
    const data = src("features/chat/screen/useChatData.ts");
    expect(data).toContain("const NO_REPLYING = new Map<string, string[]>();");
    expect(data).toContain("(isThread ? NO_REPLYING : replyingUnder(live.runs, topIds, linkThreads))");
    expect(data).toContain("const replying = useMemo(() => replyingNow, [replyingKey]);");
    // The list redraws its mounted rows on a version of what they are handed, not on each new `renderItem`.
    const list = src("features/chat/screen/ChatList.tsx");
    expect(list).toContain("const rowsVersion = useVersionOf(renderItem);");
    expect(list).toContain("extraData={rowsVersion}");
    expect(list).not.toContain("extraData={renderItem}");
  });

  test("how far up the person reads is read from the list at most every 100 ms while it moves, and where it stops", () => {
    const list = src("features/chat/screen/ChatList.tsx");
    expect(list).toContain("const FAR_CHECK_MS = 100;");
    expect(list).toContain("const wait = farAt.current + FAR_CHECK_MS - Date.now();");
    expect(list).toMatch(/farTimer\.current \?\?= setTimeout\(\(\) => \{\s*farTimer\.current = null;\s*checkFar\(\);/);
    // The waiting requests are measured a few frames apart, and once after the last ask.
    const asks = src("features/chat/asks.tsx");
    expect(asks).toContain("const ASK_LOOK_MS = 80;");
    expect(asks).toContain("const wait = lastLook.current + ASK_LOOK_MS - Date.now();");
  });

  test("the messages are put in time order with plain comparisons, and not copied when they already are", () => {
    const sorted = [
      at("a", "2026-11-01T10:00:00.000Z"),
      at("b", "2026-11-01T10:00:00.000Z"),
      at("c", "2026-11-02T09:00:00.000Z"),
    ];
    expect(inTimeOrder(sorted)).toBe(sorted);
    const mixed = [
      at("c", "2026-11-02T09:00:00.000Z"),
      at("b", "2026-11-01T10:00:00.000Z"),
      at("a", "2026-11-01T10:00:00.000Z"),
    ];
    const byLocale = [...mixed].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));
    expect(inTimeOrder(mixed).map((m) => m.id)).toEqual(byLocale.map((m) => m.id));
    expect(mixed.map((m) => m.id)).toEqual(["c", "b", "a"]);
    expect(src("features/chat/screen/useChatRows.ts")).not.toContain("localeCompare");
  });
});

describe("a row mounts only what it shows", () => {
  test("a thread's root mark and the pull's styles are mounted only where they apply", () => {
    const thread = src("features/chat/thread-open.tsx");
    expect(thread).toContain("return mark ? <Veil mark={mark} corners={corners} /> : null;");
    const veil = thread.slice(thread.indexOf("export function ThreadBubbleVeil("), thread.indexOf("function Veil("));
    expect(veil).not.toContain("useAnimatedStyle");
    expect(veil).not.toContain("useTheme");
  });

  test("a code card reads only the lines it shows, once per code", () => {
    const card = src("features/chat/CodeCard.tsx");
    expect(card).toContain("const { shown, count } = useMemo(() => shownLines(code, lang), [code, lang]);");
    expect(card).toContain('shown: highlightCode(cut ? all.slice(0, SHOWN).join("\\n") : code, lang),');
    expect(card).not.toContain("const lines = useMemo(() => highlightCode(code, lang)");
  });

  test("a voice message makes no paths on each render, nor a number format on each mount", () => {
    const voice = src("features/voice/VoiceMessage.tsx");
    expect(voice).not.toContain("useSharedValue(Skia.Path.Make())");
    expect(voice).toContain("const inner = useSharedValue(blankPath());");
    expect(voice).toContain("const speedFormat = speedFormatOf(i18n.language);");
    expect(voice.match(/new Intl\.NumberFormat\(/g)).toHaveLength(1);
  });

  test("the words' saved heights are read off the JS thread after the launch, in the render only if none came yet", () => {
    const clipped = src("features/chat/ClippedMessage.tsx");
    expect(clipped).toContain('afterLaunch(() => preloadSavedHeights(i18n.language || "en"));');
    expect(clipped).toMatch(/\.text\(\)\s*\.then\(\(text\) => \{/);
    expect(clipped).toContain("if (heightsIn) return;");
  });
});

describe("the conversation's live data reads again only what an event changed", () => {
  const live = src("features/chat/live.ts");

  test("a message too big for its event reads its own list again, never everything under the channel's key", () => {
    expect(live).toContain("else refreshMessageLists(qc, orgId, channelId, event.threadId);");
    expect(live).not.toContain('else void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId] });');
    expect(live).toMatch(
      /if \(threadId\) \{\s*void qc\.invalidateQueries\(\{ queryKey: keys\.thread\(orgId, channelId, threadId\) \}\);\s*return;/,
    );
    expect(live).toContain("void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });");
  });

  test("a thread's change reads the thread lists, and the message lists only when messages moved", () => {
    const thread = live.slice(live.indexOf('case "thread.updated":'), live.indexOf('case "mission.updated":'));
    expect(thread).toContain("void qc.invalidateQueries({ queryKey: keys.threads(orgId) });");
    expect(thread).toContain('if (["context", "moved", "returned", "deleted"].includes(event.change)) {');
    expect(thread).toContain("refreshMessageLists(qc, orgId, event.channelId);");
    expect(thread).not.toContain('["org", orgId, "channel", event.channelId]');
  });
});

describe("living things move only where they are seen", () => {
  test("the working line at the list's end holds still while the person reads more than a screen above it", () => {
    const line = src("features/chat/screen/work-line.tsx");
    expect(line).toContain("const away = useFooterAway();");
    expect(line).toContain("<LivePause paused={away}>");
    const list = src("features/chat/screen/ChatList.tsx");
    expect(list).toContain("<FooterAwayContext.Provider value={far}>");
  });

  test("a list's row can hold its living things still while the list says it is off screen", () => {
    const live = src("agent/live.tsx");
    expect(live).toContain("const onScreen = useSyncExternalStore(rows.subscribe, () => rows.isLive(id));");
    expect(live).toContain("return <LivePause paused={!onScreen}>{children}</LivePause>;");
  });
});
