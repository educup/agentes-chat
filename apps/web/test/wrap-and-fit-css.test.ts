import { expect, test } from "bun:test";
import { atRule, builtCss, declarations, rules, topLevel } from "./built-css";
import { countBy } from "./jsx-scan";
import { cssText, files, ratchet } from "./ratchet";

const css = await builtCss("src/styles.css", "src/pages/routines.css", "src/components/plan-usage.css");
const top = topLevel(css);
const last = (sheet: string, selector: string, property: string) =>
  declarations(sheet, selector)
    .filter(([p]) => p === property)
    .at(-1)?.[1];

test("a settings row's control centres on its words, the row one compact control tall, its controls wrapping rather than squeezing", () => {
  // Nothing lifts or tops what ends a row: the title and its control share the row's middle, a status line included.
  const pinned: string[] = [];
  for (const rule of rules(css))
    for (const s of rule.selectors.filter((s) => /ac-setrow__(end|chevron)/.test(s)))
      for (const [p, v] of rule.declarations)
        if ((p === "translate" && v !== "none") || (p === "align-self" && v === "flex-start"))
          pinned.push(`${s} {${p}: ${v}}`);
  expect(pinned).toEqual([]);
  expect(last(top, ".ac-setrow", "align-items")).toBe("center");
  expect(last(top, ".ac-setrow", "flex-wrap")).toBe("wrap");
  expect(last(top, ".ac-setrows>.ac-setrow", "min-height")?.replace(/\s+/g, "")).toBe(
    "calc(var(--control-h-sm)+2*var(--row-py))",
  );
  // Several controls (a day, an hour and a button) wrap among themselves, never past the row's edge.
  expect(last(top, ".ac-setrow__end", "flex-wrap")).toBe("wrap");
  expect(last(top, ".ac-setrow__end", "max-width")).toBe("100%");
  // On a phone a switch, a chevron or a title alone stays centred on the words; what ends a row of several lines sits
  // on the first line's top.
  const phone = atRule(css, "@media (max-width: 760px)");
  expect(last(phone, ".ac-setrow:is(.ac-setrow--toggle,.ac-setrow--open)", "align-items")).toBe("center");
});

test("a text field of several lines in a settings row keeps its rows: the row's one-line control height spares it", () => {
  expect(last(top, "textarea.ac-input", "height")).toBe("auto");
  // What a rule in a settings row gives a height to, a textarea (`textarea`, or an `.ac-input` not kept to inputs).
  const squeezes = (selector: string) => {
    const inRow = selector.slice(selector.indexOf(".ac-setrow"));
    return (
      /(^|[^\w-])textarea\b/.test(inRow.replaceAll(":not(textarea)", "")) ||
      /\.ac-input(?![\w-])(?!:not\(textarea\))/.test(inRow)
    );
  };
  const squeezed = rules(css).flatMap((rule) =>
    rule.declarations.some(([p]) => p === "height" || p === "block-size")
      ? rule.selectors.filter((s) => s.includes(".ac-setrow") && squeezes(s))
      : [],
  );
  expect(squeezed).toEqual([]);
});

test("what a row says wraps instead of losing its end to an ellipsis", () => {
  for (const selector of [
    ".routine-row__when-text b",
    ".routine-row__when-text small",
    ".plan-acct__sub",
    ".settings__org>span",
  ]) {
    expect([selector, last(top, selector, "text-overflow")]).toEqual([selector, undefined]);
    expect([selector, last(top, selector, "white-space")]).toEqual([selector, undefined]);
  }
  // An agent's and a connector's names wrap by words, never a letter a line; a level stays whole.
  expect(last(top, ".level-matrix th", "white-space")).toBe("normal");
  expect(last(top, ".level-matrix th", "overflow-wrap")).toBe("break-word");
  expect(last(top, ".level-matrix td", "white-space")).toBe("nowrap");
});

test("usage on a phone: the figures under the name, as wide as the row, not squeezed into a column beside it", () => {
  const phone = atRule(css, "@media (max-width: 720px)");
  expect(last(phone, ".plan-api__row", "grid-template-columns")?.replace(/\s+/g, "")).toBe("28pxminmax(0,1fr)");
  expect(last(phone, ".plan-api__value", "grid-column")?.replace(/\s+/g, "")).toBe("1/-1");
  expect(last(phone, ".plan-api__value", "text-align")).toBe("left");
  expect(last(phone, ".plan-source", "grid-template-columns")?.replace(/\s+/g, "")).toBe("minmax(0,1fr)");
  expect(last(phone, ".plan-source__n", "align-items")).toBe("flex-start");
});

test("a long workspace name never widens the settings' nav", () => {
  expect(last(top, ".settings__nav", "min-width")).toBe("0");
});

test("an agent's identity on a phone: its card as wide as the page, a long role wrapping inside its tag", () => {
  for (const sheet of [
    atRule(css, "@media (max-width: 640px)"),
    atRule(css, "@container agp-side (max-width: 640px)"),
  ]) {
    expect(last(sheet, ".agp-id__fields", "align-self")).toBe("stretch");
    // The face above the name and role, so a long one is not squeezed beside it (the panel beside a DM too).
    expect(last(sheet, ".agp-idrow", "flex-direction")).toBe("column");
  }
  expect(last(top, ".agp-roletag", "height")).toBeUndefined();
  expect(last(top, ".agp-roletag", "min-height")).toBe("28px");
  expect(last(top, ".agp-roletag__text", "white-space")).toBeUndefined();
  expect(last(top, ".agp-roletag__text", "text-overflow")).toBeUndefined();
  // The field it turns into keeps the tag's one line.
  expect(last(top, ".agp-roletag.agp-roletag--edit", "height")).toBe("28px");
  // A name that wraps keeps its pencil on its first line.
  expect(last(top, ".agp-inplace", "align-items")).toBe("flex-start");
  expect(last(atRule(css, "@supports (top: 1lh)"), ".agp-inplace__pen", "height")).toBe("1lh");
});

/*
 * Meaning wraps, it isn't cut (G16): `text-overflow: ellipsis` is for a message's preview, a path in code and the like.
 * Held at today's count per sheet (`ratchets/`): a sheet can lose a cut, never gain one.
 */
test("a cut with an ellipsis only goes away", () => {
  const sheets = [
    ...files("apps/web/src/**/*.css"),
    ...files("apps/desktop/src/**/*.css"),
    ...files("packages/ui/src/styles/*.css"),
  ];
  const cuts = countBy(sheets, cssText, (css) => css.match(/text-overflow\s*:\s*ellipsis/g)?.length ?? 0);
  expect(ratchet("ellipsis", cuts)).toEqual([]);
});

test("titles and names in lists, panels and the inbox wrap whole; only a preview keeps one line ending in …", async () => {
  const sheets = await builtCss(
    "src/pages/threads.css",
    "src/components/threads/threads.css",
    "src/pages/drive.css",
    "src/pages/issues.css",
    "src/pages/notifications.css",
    "src/pages/routines.css",
  );
  const lists = topLevel(sheets);
  for (const selector of [
    ".thread-row__name",
    ".thread-title__text",
    ".thread-title__button",
    ".drive-row__title",
    ".drive-uploads__name",
    ".issue-file__name",
    ".issue-subl__tx",
    ".ib-row__line",
    ".routine-row__title",
  ]) {
    expect([selector, last(lists, selector, "text-overflow")]).toEqual([selector, undefined]);
    expect([selector, last(lists, selector, "white-space")]).toEqual([selector, undefined]);
    expect([selector, last(lists, selector, "overflow-wrap")]).toEqual([selector, "anywhere"]);
  }
  // A Drive row's line under its name (who sees a private file, where Where folds away) breaks between whole facts,
  // and its name keeps to the first line with its checkbox whatever a column beside it wraps to.
  expect(last(lists, ".drive-row__subtext", "text-overflow")).toBeUndefined();
  expect(last(lists, ".drive-row__subtext", "white-space")).toBe("normal");
  expect(last(lists, ".drive-row__subtext", "overflow-wrap")).toBe("anywhere");
  expect(last(lists, ".drive-row__name", "align-self")).toBe("start");
  // An agent's files where the list is narrow: the preview beside the title alone, the facts (who sees a private file
  // among them) under both at the row's full width, whole, never cut.
  const narrow = atRule(css, "@container (max-width: 479px)");
  expect(last(narrow, ".agp-file__text", "display")).toBe("contents");
  for (const under of [".agp-file__text>.small", ".agp-file__open"])
    expect([under, last(narrow, under, "grid-column")]).toEqual([under, "1/-1"]);
  expect(last(narrow, ".agp-file__text>.small", "white-space")).toBe("normal");
  expect(last(narrow, ".agp-file__title", "white-space")).toBe("normal");
  // The previews stay one line: a thread's last message, a notification's excerpt.
  for (const preview of [".thread-row__last", ".ib-row__sub"])
    expect([preview, last(lists, preview, "text-overflow")]).toEqual([preview, "ellipsis"]);
});
