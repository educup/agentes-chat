import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { variantMetrics } from "../../src/ui/type-scale";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

test("in bubbles, the cards under someone else's words are bubbles of that message", () => {
  const row = src("features/chat/MessageRow.tsx");
  expect(row).toContain('? { fill: otherFill, face: bubbleFace(otherFill, scheme === "dark"), edge: bubbleEdge }');
  expect(row).toContain("<RowParts top={cardTop} part={bubblePart} head={bubbleHead}>");
  expect(row).toContain("<BubblePartContext.Provider value={part}>");
  // One gap between every part of a message (its bubble, a card, its thread, its reactions), as between bubbles:
  // nothing joins closer, nothing stands further; cards of a message with no words start where it does.
  expect(row).not.toContain("BUBBLE_JOIN");
  expect(row).toContain('const cardGap = look.style === "bubbles" ? rhythm.part : rhythm.card;');
  expect(row).toContain("const cardTop = body || media ? cardGap - rhythm.part : 0;");
  // The thread's link (and a file's comments, and the agents replying) starts its faces where the words over it do,
  // in the conversation's shape.
  const cards = src("features/chat/cards.tsx");
  expect(cards).toMatch(/tlink: \{[^}]*paddingHorizontal: MESSAGE_CARD_X,[^}]*\}/);
  expect(cards.match(/style=\{\[styles\.tlinkBox, surface, cardCorners\]\}/g)).toHaveLength(3);
  // The work's state badge keeps its word whole; the facts after it give way.
  expect(src("features/shared/StatusBadge.tsx")).toContain("badge: { flexShrink: 0,");
  // Every card on the shared surface takes the bubble's fill and no shadow there.
  const parts = src("features/shared/parts.tsx");
  expect(parts).toMatch(/part\s*\?\s*\{ backgroundColor: part\.fill, \.\.\.part\.edge \}/);
  // The ones outlined elsewhere (its tools, what it changed, a check, a poll, the work it handed) take the one frame
  // of a message's card: the bubble's fill and no outline there (`useMessageCardFrame`, below).
  expect(src("features/chat/Receipts.tsx")).toContain("const frame = [styles.card, card.style];");
  // The agent's own long work is the handed work's bubble too: its state, then its last update under a hairline.
  expect(src("features/chat/WorkLine.tsx")).toContain("const state = h ?? line.handed();");
  expect(src("features/chat/WorkLine.tsx")).toContain(
    "<View style={[styles.handedDetail, { borderTopColor: c.line }]}>",
  );
  expect(src("features/shared/bubble-part.ts")).toContain("export const BUBBLE_PART_CORNERS = MESSAGE_CARD_CORNERS;");
  // A voice message in bubbles is said in its bubble: the name over its player, the bubble its only frame.
  const voiceRow = src("features/chat/MessageRow.tsx");
  // Its played part in the name's color, as who said it.
  expect(voiceRow).toMatch(
    /\{voiced \? \(?\s*<VoiceMessage message=\{m\} bare \{\.\.\.\(nameColor \? \{ tone: nameColor \} : \{\}\)\} \/>\s*\)? : null\}/,
  );
  expect(voiceRow).toContain("{voiceOf(meta) && !voiced ? <VoiceMessage message={m} /> : null}");
});

test("one frame for every card in a message: the bubble's fill with no outline in bubbles, the bubble's sides", () => {
  const look = src("features/chat/look.ts");
  expect(look).toContain(
    "{ backgroundColor: part.fill, ...(part.face ? { backgroundImage: part.face } : null), borderWidth: 0 },",
  );
  // In a message of the other looks, raised with a hairline; outside a message, the app's raised card.
  expect(look).toContain(
    "? { backgroundColor: colors.raised, borderColor: colors.line2, borderWidth: StyleSheet.hairlineWidth }",
  );
  expect(look).toContain(": { backgroundColor: colors.raised, boxShadow: ");
  const framed = [
    "features/chat/Receipts.tsx",
    "features/chat/ToolCalls.tsx",
    "features/chat/FeedbackOffer.tsx",
    "features/chat/WorkLine.tsx",
    "features/right-hand/TeamWeekCard.tsx",
    "features/blocks/PollCard.tsx",
    "features/blocks/ChoicesCard.tsx",
    "features/blocks/LiveBlock.tsx",
    "features/chat/asks.tsx",
    "features/chat/issue-work.tsx",
    "features/missions/cards.tsx",
    "features/files/MessageFiles.tsx",
    "features/browser/HandoffCard.tsx",
    "features/live-files/LiveFileCard.tsx",
  ];
  for (const file of framed) {
    const text = src(file);
    expect([file, text.includes(" = useMessageCardFrame();")]).toEqual([file, true]);
    // Never a surface of its own beside the frame's: that is what left two kinds of card in one conversation.
    expect([
      file,
      /backgroundColor: c(olors)?\.raised, borderColor: c(olors)?\.line2 \}, cardCorners/.test(text),
    ]).toEqual([file, false]);
  }
  // A bubble has no sky across its top, in a poll, a choice or a block as in a request.
  for (const file of ["features/blocks/PollCard.tsx", "features/blocks/LiveBlock.tsx"])
    expect([file, src(file).includes("{card.bubble ? null : (")]).toEqual([file, true]);
  // A choice card is a request card (`AskCard`): its sky comes with it, drawn from a bubble's own fill there.
  expect(src("features/blocks/ChoicesCard.tsx")).toContain("<AskCard");
  // The sides: a bubble's own 16, so a card's content starts where the words over it do.
  expect(src("ui/rhythm.ts")).toContain("export const MESSAGE_CARD_X = 16;");
  expect(src("ui/RowAction.tsx")).toContain(
    "export const ROW_CARD_INSET = { paddingLeft: MESSAGE_CARD_X, paddingRight: MESSAGE_CARD_X - FACE_PAD } as const;",
  );
  for (const file of [
    "features/chat/Receipts.tsx",
    "features/chat/asks.tsx",
    "features/chat/WorkLine.tsx",
    "features/chat/issue-work.tsx",
    "features/missions/cards.tsx",
    "features/files/MessageFiles.tsx",
  ])
    expect([file, src(file).includes("paddingHorizontal: MESSAGE_CARD_X")]).toEqual([file, true]);
  // A tool block's head and rows on the same 16 (the lines' 4 and a row's own 12).
  expect(src("features/chat/ToolCalls.tsx")).toContain("const ROW_PAD = 12;");
});

test("one hierarchy for the words of every card in a message", () => {
  // A step under the message's words (17): the title 15 semibold, what it is 13 semibold over it; on Android Material
  // 3's title small (14/20 medium) over label medium (12/16 medium).
  expect(variantMetrics("ios", "cardTitle")).toEqual({ fontSize: 15, lineHeight: 20, fontWeight: "600" });
  expect(variantMetrics("ios", "cardKind")).toEqual({ fontSize: 13, lineHeight: 18, fontWeight: "600" });
  expect(variantMetrics("android", "cardTitle")).toEqual({
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "500",
    letterSpacing: 0.1,
  });
  expect(variantMetrics("android", "cardKind")).toEqual({
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "500",
    letterSpacing: 0.5,
  });
  const titled = [
    "features/chat/WorkLine.tsx",
    "features/chat/asks.tsx",
    "features/chat/issue-work.tsx",
    "features/missions/cards.tsx",
    "features/files/MessageFiles.tsx",
  ];
  for (const file of titled) expect([file, src(file).includes('variant="cardTitle"')]).toEqual([file, true]);
  // Never the message's own size for a card's title, nor a caption for what it is.
  for (const file of [
    "features/missions/cards.tsx",
    "features/files/MessageFiles.tsx",
    "features/chat/issue-work.tsx",
  ]) {
    const card = src(file);
    expect([file, /<Text variant="(body|callout)"/.test(card)]).toEqual([file, false]);
    expect([file, card.includes('variant="caption" tone="muted" style={styles.bold}')]).toEqual([file, false]);
  }
  // Handed work: its title over its state as a status badge (the lists' and the web's), then its facts.
  const work = src("features/chat/WorkLine.tsx");
  expect(work).toContain("<StatusBadge text={state} tone={badgeTone} color={agentColor} />");
  // The waiting card, a thread's link, the tool block's head and the name line's words take the same roles.
  expect(src("features/shared/WaitingCard.tsx")).toContain('<Text variant="cardTitle" numberOfLines={3}>');
  expect(src("features/chat/ToolCalls.tsx")).toContain('<Text variant="label" tone="ink2" numberOfLines={1}>');
  expect(src("features/chat/cards.tsx")).toContain('<Text variant="label" tone="ink2">');
  expect(src("features/chat/MessageRow.tsx")).not.toContain(
    'variant="caption" tone="muted" numberOfLines={1} style={styles.medium}',
  );
  // "Show more" is an action said as a word, in a bubble as under a folded text.
  for (const file of ["features/chat/ClippedMessage.tsx", "features/chat/FoldedBody.tsx"])
    expect([file, src(file).includes('<Text variant="label" tone="ink2"')]).toEqual([file, true]);
});

test("a message that is only a request is a bubble of its own: its name leads the card's first line, no time on it", () => {
  const row = src("features/chat/MessageRow.tsx");
  expect(row).toContain("[approvalId, question, secret].filter(Boolean).length === 1;");
  expect(row).toContain("const askAlone = bubbled && askOnly;");
  expect(row).toContain("const bubbleHead = askAlone && !compact ? { who: who(true) } : null;");
  expect(row).toContain("{nameLine && !askAlone ? who(false) : null}");
  const asks = src("features/chat/asks.tsx");
  // One line: the name, then what it asks in words. No time on the card: it reads as a message.
  expect(asks).toContain("{who ? <View style={styles.who}>{who}</View> : null}");
  expect(asks).not.toContain("bubbleHead.time");
  // The agent's sky in a bubble too, drawn from the bubble's own fill, and the preview fades into that fill.
  expect(asks).toContain("<CardSky agentId={agentId} fill={fill} ended={ended} />");
  expect(asks).toContain("tones={fromSurface(fill, SKY_DEPTH, color)}");
  expect(asks).toContain("colors={[withOpacity(fill, 0), fill]}");
});
