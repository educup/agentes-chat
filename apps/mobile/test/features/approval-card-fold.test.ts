import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { approvalDetail, approvalPlace, whereOnCard } from "@agenteschat/client/lib/approval-review";
import { approvalTitle } from "@agenteschat/client/lib/approval-words";
import { hasOwnMark } from "../../src/features/connectors/logic";
import { APPROVAL_STATES, PREVIEW_APPROVALS } from "../../src/features/preview/approval-states";
import { translator } from "./fixtures";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src/features", path), "utf8");
/** A function's source, up to the next declaration at the file's top level. */
const fn = (source: string, name: string) => {
  const start = source.indexOf(`function ${name}(`);
  expect({ name, found: start >= 0 }).toEqual({ name, found: true });
  const ends = ["\nfunction ", "\nexport ", "\nconst "].map((next) => source.indexOf(next, start + 1));
  return source.slice(start, Math.min(...ends.filter((at) => at > 0)));
};
/** A style's line in a file's `StyleSheet`. */
const style = (source: string, name: string) => {
  const start = source.indexOf(`\n  ${name}: {`);
  expect({ name, found: start >= 0 }).toEqual({ name, found: true });
  return source.slice(start, source.indexOf("},\n", start) + 1);
};
/** The source between two of its own lines, both of which must be there. */
const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  expect({ from, found: start >= 0 }).toEqual({ from, found: true });
  expect({ to, found: end > start }).toEqual({ to, found: true });
  return source.slice(start, end);
};

describe("the approval card in a conversation", () => {
  test("the first line: the agent's face where the row has none beside the card, then what it asks in words, no icon", () => {
    const cards = src("chat/cards.tsx");
    // The card of one request and the card of several say it ("Asks for your approval"), in the past once decided:
    // "your" for whom it's asked, or who decided it.
    for (const name of ["ApprovalAsk", "ApprovalGroupAsk"]) {
      const card = fn(cards, name);
      expect([name, /\bheadless\b/.test(card)]).toEqual([name, false]);
      expect([name, card.includes("mine={")]).toEqual([name, true]);
      for (const gone of ["kindNote", "asker=", "ASK_ICON"])
        expect([name, gone, card.includes(gone)]).toEqual([name, gone, false]);
    }
    const asks = src("chat/asks.tsx");
    expect(asks).not.toContain("ASK_ICON");
    expect(fn(asks, "askWords")).toContain("if (!ended) return askKindWords(t, kind, mine);");
    const card = fn(asks, "AskCard");
    const head = between(
      card,
      "<View style={[styles.head, face && !headless ? null : styles.onBaseline]}>",
      "{lead ? (",
    );
    // The face where the row doesn't draw it beside the card (a DM's bubbles, a screen of its own), the message's name
    // in bubbles, then the words.
    expect(card).toContain("const face = !inRow || !look.faces;");
    expect(head).toContain("{face && !headless ? <AgentFace agentId={agentId} size={ASK_FACE} live={false} /> : null}");
    expect(head.indexOf("<AgentFace")).toBeLessThan(
      head.indexOf("{who ? <View style={styles.who}>{who}</View> : null}"),
    );
    expect(head.indexOf("{who ? <View")).toBeLessThan(head.indexOf("{headless ? null : ("));
    expect(card).toContain("{headless && !who ? null : (");
  });

  test("a secret's card keeps its kind words: its title is the agent's own label, which needn't say a secret is asked", () => {
    const secret = src("chat/SecretCard.tsx");
    expect(secret).toContain('kind="secret"');
    expect(secret).not.toMatch(/\bheadless\b/);
    expect(secret).toContain("heading={{ title: label, where: where || null }}");
  });

  test("“Change when it asks” is in the card's ⋯, as on the web's card, never a link of its own on it", () => {
    const cards = src("chat/cards.tsx");
    for (const gone of ["WhenAsksLink", "when-asks"]) expect([gone, cards.includes(gone)]).toEqual([gone, false]);
    // The ⋯ entries come from one hook, for the card of one, each request on a card of several and each run.
    expect(cards.match(/useApprovalEntries\(/g)?.length).toBe(3);
    const entries = src("approvals/ApprovalDecision.tsx");
    expect(entries).toContain("const when = useWhenAsks(a);");
    expect(entries).toContain('label: t("approvalsLevel.change"), value: when.value');
  });

  test("when its agent asks is in the request's details: its group, the choice and what it does, for the next ones", async () => {
    const details = src("approvals/RequestScreens.tsx");
    const group = between(details, "{pending && when.shown ? (", ") : null}");
    expect(group).toContain('t("mobile.approval.sheet.whenAsks", { name })');
    expect(group).toContain("label={when.title}");
    expect(group).toContain("sub={when.text}");
    // While the agent follows the workspace's choice, the line under it says so.
    expect(group).toContain('when.follows ? t("mobile.approval.sheet.nextOnesLikeWorkspace")');
    // It changes in its row through the picker (the up-down mark), never on a screen of its own.
    expect(group).toContain("menu");
    expect(group).not.toContain("chevron");
    expect(group).toContain("onPress={when.open}");
    // The request's own sheet has no row for it.
    expect(src("approvals/ApprovalSheet.tsx")).not.toContain("useWhenAsks");
    // While a choice saves, the row says the one asked for, a choice for every agent following the workspace; saved,
    // the agents' list already holds it (`changeWhenAsksMutation`), so the old one never shows again in between.
    const when = src("approvals/when-asks.tsx");
    expect(when).toContain(
      "const level = (change.isPending ? change.variables?.level : undefined) ?? approvalsLevelOf(agent);",
    );
    expect(when).toContain(
      "const follows = change.isPending ? Boolean(change.variables?.everyAgent) : followsWorkspace(agent);",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the component's own template, read as source text
    expect(when).toContain("value: t(`approvalsLevel.${level}.when`),");
    expect(when).toContain('note: follows ? t("approvalsLevel.likeWorkspace") : undefined,');
    // The cards lead there: the card of one request by "See the whole request", each one on a card of several by its
    // words.
    const cards = src("chat/cards.tsx");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the component's own template, read as source text
    const opens = "onPress: () => router.push(`/approval/${a.id}`)";
    expect(fn(cards, "ApprovalAsk")).toContain(`see={{ label: t("approval.seeRequest"), ${opens} }}`);
    const item = fn(cards, "ApprovalGroupItem");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the component's own template, read as source text
    expect(item).toContain("onPress={() => router.push(`/approval/${a.id}`)}");
    expect(item).toContain('accessibilityHint={t("approval.seeRequest")}');
    // In words a person reads: the label and the value one plain sentence, with the picker's own verb (its choices
    // "Always ask" and "Never ask"), the workspace's choice said after it.
    const pt = await translator("pt-BR");
    const en = await translator("en");
    const levels = ["always", "risky", "never"] as const;
    const said = (tr: typeof pt) =>
      levels.map((level) => [tr("approvalsLevel.whenAsks"), tr(`approvalsLevel.${level}.when`)]);
    expect(said(pt)).toEqual([
      ["Perguntar antes de agir", "Sempre"],
      ["Perguntar antes de agir", "Só o arriscado"],
      ["Perguntar antes de agir", "Nunca"],
    ]);
    expect(said(en)).toEqual([
      ["Ask before acting", "Always"],
      ["Ask before acting", "Only what is risky"],
      ["Ask before acting", "Never"],
    ]);
    for (const [tr, verb] of [
      [pt, /pergunt/i],
      [en, /\bask\b/i],
    ] as const) {
      expect(tr("approvalsLevel.whenAsks")).toMatch(verb);
      for (const level of ["always", "never"] as const) expect(tr(`approvalsLevel.${level}.title`)).toMatch(verb);
    }
    expect([pt("approvalsLevel.likeWorkspace"), en("approvalsLevel.likeWorkspace")]).toEqual([
      "como o workspace",
      "like the workspace",
    ]);
  });

  test("under the right hand's digest, the same words on one line that wraps, with the choice now", async () => {
    const link = fn(src("approvals/when-asks.tsx"), "WhenAsksLink");
    expect(link).toContain(
      't("approvalsLevel.whenAsksLine", { level: [when.value, when.note].filter(Boolean).join(" · ") })',
    );
    // The digest's own shape: a line of words as its "See the other N", never a button that cuts a long sentence.
    expect(link).toContain('<Text variant="footnote" style={styles.semibold}>');
    expect(link).not.toContain("<Button");
    expect(link).not.toContain("numberOfLines");
    expect(link).toContain("onPress={when.open}");
    expect(link).not.toContain("approvalsLevel.change");
    expect(src("ai/OfferApprovals.tsx")).toContain("{oneAgent ? <WhenAsksLink approval={oneAgent} /> : null}");
    const pt = await translator("pt-BR");
    const en = await translator("en");
    expect(pt("approvalsLevel.whenAsksLine", { level: "Só o arriscado · como o workspace" })).toBe(
      "Perguntar antes de agir: Só o arriscado · como o workspace",
    );
    expect(en("approvalsLevel.whenAsksLine", { level: "Never" })).toBe("Ask before acting: Never");
  });

  test("no time on the card: it reads as a message; decided, its result line says when it ended", () => {
    const card = fn(src("chat/asks.tsx"), "AskCard");
    // The first line holds no time: the name line over the card keeps the message's, a bubble's is on the pull.
    expect(card).not.toContain("bubbleHead.time");
    expect(
      between(card, "<View style={[styles.head, face && !headless ? null : styles.onBaseline]}>", "{lead ? ("),
    ).not.toContain(".time");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the component's own template, read as source text
    expect(fn(src("chat/asks.tsx"), "AskResult")).toContain("`${answer.words} · ${answer.time}`");
    // A decision's own time, or an expired one's deadline (expiring records no decision), as the web dates it.
    const answer = fn(src("chat/cards.tsx"), "useApprovalAnswer");
    expect(answer).toContain("const endedAt = approvalEndedAt(a);");
    expect(answer).toContain("time: endedAt ? when.short(endedAt) : undefined,");
    // A message that is only a request keeps its time on its name line, as every message.
    const row = src("chat/MessageRow.tsx");
    expect(row).toContain("const bubbleHead = askAlone && !compact ? { who: who(true) } : null;");
    expect(row).toContain("{inBubble || compact ? null : (");
  });

  test("a card of several: each decided request says how it ended and when, the card itself no time", () => {
    const cards = src("chat/cards.tsx");
    const group = fn(cards, "ApprovalGroupAsk");
    // Decided once none waits; the card ends with no answer of its own: each item says how it ended.
    expect(group).toContain("ended={waiting.length === 0}");
    expect(group).not.toContain("answer=");
    for (const gone of ["dated", "timed="]) expect([gone, group.includes(gone)]).toEqual([gone, false]);
    // Each one's line is the card of one request's, with its time: its decision's, or an expired one's deadline.
    const item = fn(cards, "ApprovalGroupItem");
    expect(item).toContain("const answer = useApprovalAnswer(a);");
    const decided = between(item, "if (answer) {", "{/* Its words across the card's whole width");
    expect(decided).toContain(
      '<AskResult answer={notRun ? { ...answer, note: [notRun, answer.note].filter(Boolean).join("\\n") } : answer} />',
    );
  });

  test("decided, it keeps what it did and one line of how it ended in that state's color, no hairline, no buttons", () => {
    const asks = src("chat/asks.tsx");
    const card = fn(asks, "AskCard");
    // What it did stays to read: where it acted, what it changed and "See the whole request ›"; the agent's words and
    // the notice go (its callers pass no words once decided).
    expect(card).toContain("{heading.where ? <WhereLine where={heading.where} mark={heading.mark} /> : null}");
    expect(card).toContain("{see ? (");
    expect(card).toContain("{notice && !ended ? notice : null}");
    // How it ended where the buttons were: after what it did.
    expect(card.indexOf("{answer ? (")).toBeGreaterThan(card.indexOf("{see ? ("));
    const folded = card.slice(card.indexOf("{answer ? ("), card.indexOf(") : waits && !foot ? ("));
    expect(folded).toContain("<AskResult answer={answer} column={marked || (face && !headless)} />");
    expect(folded).not.toContain("styles.edge");
    // The sky goes fainter once decided.
    expect(fn(asks, "CardSky")).toContain("const opacity = SKY_OPACITY[scheme] * (ended ? SKY_ENDED : 1);");
    // One line in its state's color: green when it went through, red when refused, quiet otherwise.
    const result = fn(asks, "AskResult");
    expect(result).toContain("const tone = answer.done ? c.ok : answer.refused ? c.danger : c.muted;");
    expect(result).toContain("{ color: tone }");
    expect(result).toContain('name={answer.done ? "check" : "x"}');
    expect(result).not.toContain("styles.edge");
    // Nothing to decide on it any more, and no hairline over the decision while it waits either. An approval's card
    // keeps no empty slot for a decision when there is none to make (it would still take the card's gap); every other
    // card keeps the slot, with or without a foot, as its spacing was set with it.
    expect(card).toContain(') : ended || (!foot && (heading || kind === "approval")) ? null : (');
    expect(card).toContain("<Animated.View exiting={reduced ? undefined : FADE_OUT} style={styles.footSlot}>");
    const cards = src("chat/cards.tsx");
    expect(fn(cards, "useApprovalAnswer")).toContain('refused: a.status === "refused",');
    // Decided, the card drops the agent's why and keeps what it changed.
    const ask = fn(cards, "ApprovalAsk");
    expect(ask).toContain('lead={decided ? "" : (approvalWords(a) ?? "")}');
    expect(ask).toContain("const change = approvalChange(a);");
    expect(ask).toContain("const preview = change ? (");
  });

  test("on a card of several, a decided request folds as the card of one: its title, one result line and its time", () => {
    const item = fn(src("chat/cards.tsx"), "ApprovalGroupItem");
    const decided = between(item, "if (answer) {", "{/* Its words across the card's whole width");
    // The card of one request's answer (who decided, when, in its state's color, what can still be done), with the
    // line saying an approved one never ran under it.
    expect(decided).toContain("<AskResult");
    expect(decided).toContain('t("approval.line.notRun")');
    // Neither where it acts, nor its why, nor its buttons once decided.
    for (const gone of ["<WhereLine", "own.why", "styles.itemActs", "<Button"])
      expect([gone, decided.includes(gone)]).toEqual([gone, false]);
  });

  test("a card of several: each request a block, its own buttons under its words, never in a column beside them", () => {
    const cards = src("chat/cards.tsx");
    // The action line put the buttons beside the words while they fit, and squeezed the words to a letter or two a
    // line ("Rename PR #131" broken inside its words): no request or run on the card lays out that way.
    expect(cards).not.toContain("ACT_LINE");
    const item = fn(cards, "ApprovalGroupItem");
    const live = item.slice(item.indexOf("{/* Its words across the card's whole width"));
    // Its words, the card's whole width (code drawn as code), then its buttons under them.
    const words = between(live, "<Pressable", "</Pressable>");
    expect(words).toContain("style={({ pressed }) => [styles.itemWords, pressed && styles.pressed]}");
    expect(words).toContain("{title}");
    expect(words).toContain("<Spans inline={parseInline(own.why)} />");
    expect(words).not.toContain("numberOfLines");
    expect(live.indexOf("</Pressable>")).toBeLessThan(live.indexOf("<ApprovalDecision"));
    expect(style(cards, "itemWords")).toContain('alignSelf: "stretch"');
    // A run among others: its head and "See each one" over its buttons too.
    const run = between(fn(cards, "ApprovalGroupAsk"), "const runBlock = ", "const partial =");
    const acts = run.indexOf('decide(run, t("approval.run.approve"), true)');
    expect(run.indexOf("{head(run)}")).toBeLessThan(acts);
    expect(run.indexOf('t("approval.run.show")')).toBeLessThan(acts);
  });

  test("a card of several says where each request acts as the card of one does: in words, never its raw values", async () => {
    const cards = src("chat/cards.tsx");
    const item = fn(cards, "ApprovalGroupItem");
    // The card of one request's title and where, from the same helpers: the raw values ("Owner: acme · Repo: loja ·
    // Pull number: 131") came from the values helper, which no card here reads any more.
    expect(item).toContain("const title = approvalHeadline(t, a, i18n.language);");
    expect(item).toContain("const where = useApprovalWhere(a, title);");
    expect(item).toContain("mark={where.marked ? <ApprovalMark approval={a} size={WHERE_MARK} bare /> : null}");
    expect(fn(cards, "ApprovalAsk")).toContain("const where = useApprovalWhere(a, title);");
    for (const gone of ["approvalSummary", "approvalDetail", "approvalValues", "approvalTable"])
      expect([gone, cards.includes(gone)]).toEqual([gone, false]);
    // One line for both, the mark at the text's size on the words' first line.
    const line = fn(src("chat/asks.tsx"), "WhereLine");
    expect(line).toContain('<LineIcon variant="footnote" size={WHERE_MARK}>');
    expect(item).toContain("<WhereLine");
    // State 9's change to a pull request: "acme/loja" after GitHub's mark, and the same words from the line every list
    // of requests reads (its values, "Owner: acme · Repo: loja · Pull number: 131 · Title: …", came from there).
    const change = APPROVAL_STATES.find((s) => s.name === "9-several")?.also?.find((a) => a.connector === "github");
    if (!change) throw new Error("state 9 holds a connector's change");
    const title = approvalTitle(await translator("pt-BR"), change);
    expect(title).toBe("Renomear o PR #131");
    expect(whereOnCard(approvalPlace(change), title, { kind: "connector", name: "GitHub", logo: true })).toEqual({
      card: "acme/loja",
      marked: true,
    });
    expect(approvalDetail(change, { title, service: "GitHub" })).toBe("acme/loja");
    expect(approvalDetail(change)).toBe("acme/loja");
  });

  test("no phone card shows the values a request runs with: a connector's line says where it acts, in words", async () => {
    const pt = await translator("pt-BR");
    // Every connector's request the preview draws: its line is the card's own where, never a list of its values.
    const github = { kind: "connector" as const, name: "GitHub", logo: true };
    const connectors = PREVIEW_APPROVALS.filter((a) => a.connector);
    expect(connectors.length).toBeGreaterThanOrEqual(4);
    for (const a of connectors) {
      const title = approvalTitle(pt, a);
      const line = approvalDetail(a, { title, service: "GitHub" });
      expect([a.id, line]).toEqual([a.id, whereOnCard(approvalPlace(a), title, github).card]);
      expect([a.id, /: |=/.test(line)]).toEqual([a.id, false]);
    }
    // The one-line list of values is gone, and only these lists read a request's line: a task's screen draws a
    // connector's where as the conversation's card does (its mark, the place in words), the right hand's digest names
    // where each acts, and the request's details screen reads it for the app's own tools only, over all its values.
    const root = join(import.meta.dir, "../../src");
    const sources = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
    const read = (f: string) => readFileSync(join(root, f), "utf8");
    for (const f of sources) expect([f, read(f).includes("approvalSummary")]).toEqual([f, false]);
    expect(sources.filter((f) => read(f).includes("approvalDetail(")).sort()).toEqual([
      "features/ai/OfferApprovals.tsx",
      "features/approvals/RequestScreens.tsx",
      "features/task-manager/TaskScreen.tsx",
    ]);
    const ask = fn(src("task-manager/TaskScreen.tsx"), "AskOk");
    expect(ask).toContain("const where = useApprovalWhere(a, title);");
    expect(ask).toContain("const detail = a.connector ? null : approvalDetail(a);");
    expect(ask).toContain("mark={where.marked ? <ApprovalMark approval={a} size={WHERE_MARK} bare /> : null}");
    expect(ask.indexOf("<WhereLine")).toBeLessThan(ask.indexOf("{detail}"));
    const details = src("approvals/RequestScreens.tsx");
    expect(details).toContain("const detail = !a.connector && !a.email ? approvalDetail(a) : null;");
    expect(details).toContain("const facts = approvalTable(a, Number.POSITIVE_INFINITY, nameOf, true);");
  });

  test("the first line wraps instead of cutting: the name keeps its line, the words go under it whole", () => {
    const asks = src("chat/asks.tsx");
    const card = fn(asks, "AskCard");
    expect(style(asks, "head")).toContain('flexWrap: "wrap"');
    expect(style(asks, "who")).toContain("flexShrink: 1");
    // The words are never cut (they wrap at a large text size).
    const words = between(card, '<Text variant="cardKind" tone="ink2" style={styles.shrink}>', "</Text>");
    expect(words).not.toContain("numberOfLines");
    for (const gone of ["headRest", "headEnd"]) expect([gone, asks.includes(gone)]).toEqual([gone, false]);
  });

  test("who else decides is said where the buttons would be, never on the top line beside a long name", () => {
    const card = fn(src("chat/asks.tsx"), "AskCard");
    const top = between(
      card,
      "<View style={[styles.head, face && !headless ? null : styles.onBaseline]}>",
      "{lead ? (",
    );
    // The first line holds the face, the name and the words only.
    expect(top).not.toContain("{waits");
    // In the buttons' place, at the card's left, the first letter up ("Esperando Rui").
    expect(card).toContain(") : waits && !foot ? (");
    expect(card).toContain("{capitalize(waits)}");
    expect(card.indexOf("{capitalize(waits)}")).toBeGreaterThan(card.indexOf("{answer ? ("));
  });

  test("no tile and no plate: a connector's mark at the text's size, the app's own tools and a mailbox bare", () => {
    const asks = src("chat/asks.tsx");
    const card = fn(asks, "AskCard");
    for (const gone of ["plate", "heading.tile", '<Text variant="callout"'])
      expect([gone, card.includes(gone)]).toEqual([gone, false]);
    expect(card).toContain('<Text variant="cardTitle">{heading.title}</Text>');
    expect(asks).toContain("export const WHERE_MARK = 14;");
    // No message on a plate inside a request of a card of several: the request's screen shows it whole.
    const item = fn(src("chat/cards.tsx"), "ApprovalGroupItem");
    for (const gone of ["ApprovalLetter", "sunken", "borderRadius"])
      expect([gone, item.includes(gone)]).toEqual([gone, false]);
    // Where: only a connector's, only what the title doesn't say, its own name after its mark; the app's own tools and
    // a mailbox, nothing.
    const github = { kind: "connector" as const, name: "GitHub", logo: true };
    const own = { kind: "builtin" as const, name: "agentes.chat tool" };
    const mail = { kind: "mail" as const, name: "ana@acme.com" };
    expect(whereOnCard("acme/loja", "Atualizar a descrição do PR #128", github)).toEqual({
      card: "acme/loja",
      marked: true,
    });
    expect(whereOnCard("acme/app", "Rodar deploy em acme/app", github)).toEqual({ card: "GitHub", marked: true });
    expect(whereOnCard(null, "Rodar código python", own)).toEqual({ card: null, marked: false });
    expect(whereOnCard("#geral", "Postar em #geral", own)).toEqual({ card: null, marked: false });
    expect(whereOnCard("vendas.csv", "Rodar o script", own)).toEqual({ card: null, marked: false });
    expect(whereOnCard(null, "Responder a ana@acme.com", mail)).toEqual({ card: null, marked: false });
    // The request's screen keeps the mailbox it goes from.
    const where = fn(src("approvals/parts.tsx"), "useApprovalWhere");
    expect(where).toContain("return { card: null, marked: false, target: from };");
  });

  test("a service with no mark of its own goes by its name, never by a letter on a colored tile", () => {
    // A server with no icon, or the catalog still loading: its name in the words, once, and no mark.
    const acme = { kind: "connector" as const, name: "Acme", logo: false };
    expect(whereOnCard("projeto-x", "Sincronizar a base", acme)).toEqual({ card: "projeto-x · Acme", marked: false });
    expect(whereOnCard(null, "Sincronizar a base", acme)).toEqual({ card: "Acme", marked: false });
    // What has a mark: the catalog's one-color icon, its maker's own, a server's uploaded icon.
    expect(hasOwnMark({ iconUrl: "/connectors/acme.svg" })).toBe(true);
    expect(hasOwnMark({ iconUrl: "/brands/acme.svg" })).toBe(true);
    const uploaded =
      "/api/app/connector-icons/0f8fad5b-d9cb-469f-a165-70867728950e/7c9e6679-7425-40de-944b-e07fc1f90ae7/0123456789abcdef.png";
    expect(hasOwnMark(null, uploaded)).toBe(true);
    for (const none of [null, { iconUrl: null }, { iconUrl: "https://example.com/x.svg" }])
      expect([none, hasOwnMark(none)]).toEqual([none, false]);
    // The source says it, and the card and each request of a card of several draw a mark only then.
    expect(src("approvals/parts.tsx")).toContain("logo: hasOwnMark(def, custom?.image) };");
  });

  test("on a card of several, no mark beside a run or a request: a connector's only, on its line of where it acts", () => {
    const cards = src("chat/cards.tsx");
    for (const name of ["ApprovalGroupAsk", "ApprovalGroupItem"]) {
      const body = fn(cards, name);
      for (const gone of ["<ApprovalMark approval={a} size={20}", "<ApprovalMark approval={lead}", "itemMark", "tile:"])
        expect([name, gone, body.includes(gone)]).toEqual([name, gone, false]);
    }
    // A connector's own mark at the text's size, before where it acts, and only there.
    const item = fn(cards, "ApprovalGroupItem");
    expect(item.match(/<ApprovalMark /g)).toHaveLength(1);
    expect(item).toContain("<ApprovalMark approval={a} size={WHERE_MARK} bare />");
    // A run with no mark: its title and details from the card's edge.
    const asks = src("chat/asks.tsx");
    expect(asks).toContain("{well.tile ? <View style={styles.lineMark}>{well.tile}</View> : null}");
    expect(asks).toContain("untiled: { marginLeft: 0 },");
  });

  test("every state the preview draws has a title that says what will happen, never a bare verb", async () => {
    const pt = await translator("pt-BR");
    const titles = PREVIEW_APPROVALS.map((a) => approvalTitle(pt, a));
    for (const title of titles) expect(["Aprovar", "Publicar", ""]).not.toContain(title.trim());
    // The agent's own request reads as its summary.
    const asked = APPROVAL_STATES.find((s) => s.name === "3-waiting-bare-title")?.approval;
    expect(asked && approvalTitle(pt, asked)).toBe("Dar 15% de desconto na renovação anual da Loja Exemplo");
    const canceled = APPROVAL_STATES.find((s) => s.name === "6-cancelled")?.approval;
    expect(canceled && approvalTitle(pt, canceled)).toBe("Publicar a página de preços nova");
  });
});
