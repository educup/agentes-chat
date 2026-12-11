import { expect, test } from "bun:test";
import { atRule, builtCss, declarations, topLevel } from "./built-css";

test("the members column: the right column's width on the work's sheet, rows at 14 and 13, offline rows quieter, round role marks, a sheet on a phone", async () => {
  const css = await builtCss(
    "src/styles.css",
    "src/components/members/members.css",
    "src/components/channel-header.css",
  );
  const shipped = topLevel(css);
  const phone = atRule(css, "@media (max-width: 760px)");
  const last = (sheet: string, selector: string, property: string) =>
    declarations(sheet, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];

  // As wide as the person dragged the right column (`SideColumnGrip`), 300px until then; it scrolls inside.
  expect(last(shipped, ".members-side", "width")).toBe("var(--side-col-w,300px)");
  expect(last(shipped, ".members-side", "flex")).toBe("0 0 var(--side-col-w,300px)");
  expect(last(shipped, ".members-side", "overflow")).toBe("hidden");
  expect(last(shipped, ".members-side", "container-type")).toBe("inline-size");
  // On the work's sheet, not the sidebar's paper: the presence rings cut the faces from the same surface.
  expect(last(shipped, ".members-side", "background")).toBe("var(--pane)");
  expect(last(shipped, ".members-side", "--presence-ring")).toBe("var(--pane)");
  // A name at 14 in the regular weight, the line under it at 13.
  expect(last(shipped, ".members-side__name", "font-size")).toBe("14px");
  expect(last(shipped, ".members-side__name", "font-weight")).toBe("400");
  expect(last(shipped, ".members-side__line", "font-size")).toBe("13px");
  // A face the size of a message's and the sidebar's (`--name-face`).
  expect(last(shipped, ".members-side__inner > .ac-avatar", "width")).toBe("var(--name-face)");
  expect(last(shipped, ".members-side__inner > .ac-avatar", "height")).toBe("var(--name-face)");
  // An agent's role is a quiet line as any other, no tag.
  expect(last(shipped, ".members-side__line.ac-tag", "display")).toBeUndefined();
  // Inside the chat's main, beside the conversation's column and under the header (whose line spans both).
  expect(last(shipped, ".members-side", "height")).toBeUndefined();
  expect(last(shipped, ".channel__body", "display")).toBe("flex");
  expect(last(shipped, ".channel__body", "min-height")).toBe("0");
  expect(last(shipped, ".channel__col", "flex-direction")).toBe("column");
  expect(last(shipped, ".channel__col", "min-width")).toBe("0");
  // Everyone under Offline (people, and agents out of office, paused or with no AI) is faded alike.
  expect(last(shipped, ".members-side__group[data-off] .members-side__inner", "opacity")).toBe(".45");
  expect(last(shipped, ".members-side__inner[data-presence=offline]", "opacity")).toBeUndefined();
  // The open card's row keeps the chosen plate, hover the lighter one.
  expect(last(shipped, ".members-side__row.profile-trigger[data-state=open]", "background")).toBe("var(--side-chosen)");
  expect(last(shipped, ".members-side__row.profile-trigger:hover", "background")).toBe("var(--side-hover)");
  // Every role mark (the group headers' too) is a full circle.
  expect(last(shipped, ".ac-rolemark", "border-radius")).toBe("50%");
  // A phone: no column, the members in a sheet.
  expect(last(phone, ".members-side", "display")).toBe("none");
  expect(last(shipped, ".members-sheet", "width")).toBe("86%");
});

test("the column's add row: a row as a member's, its 32px plus tile where a face is, ringed by a hairline", async () => {
  const shipped = topLevel(await builtCss("src/styles.css", "src/components/members/members.css"));
  const last = (selector: string, property: string) =>
    declarations(shipped, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];
  expect(last(".members-side__add", "font-size")).toBe("14px");
  expect(last(".members-side__add", "padding")).toBe("var(--space-2)");
  expect(last(".members-side__add", "gap")).toBe("var(--space-3)");
  expect(last(".members-side__add .member-row__plus", "width")).toBeUndefined();
  expect(last(".members-side__add .member-row__plus", "border")).toBe("1px solid var(--line)");
  // The dialogs' tile, 32px as the faces beside it.
  expect(last(".member-row__plus", "width")).toBe("32px");
});

test("a DM's sidebar: the row that opens its AI is a plate like the panel's other rows, its icon 8 inside it", async () => {
  const css = await Bun.file(new URL("../src/components/agents/agent-sidebar.css", import.meta.url).pathname).text();
  const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
  const row = rule(".dm-side .side-sec .ac-setrow--open");
  // The plate reaches 8 past the section's sides and pads 8, so the icon starts on the heading's edge.
  expect(row).toContain("margin: 0 calc(-1 * var(--space-2))");
  expect(row).toContain("padding: var(--space-2)");
  expect(row).toContain("width: calc(100% + 2 * var(--space-2))");
  expect(row).toContain("border-top: 0");
  expect(rule(".dm-side .side-sec .ac-setrow--open:hover")).toContain("background: var(--side-hover)");
  // Only there: Settings' rows keep their layout.
  expect(css.match(/^[^\n]*ac-setrow[^\n]*\{$/gm)?.every((line) => /^\.dm-side \.side-sec /.test(line))).toBe(true);
});

test("a DM's floating sidebar: 360px over the chat, and where panels take the whole screen it does too", async () => {
  const css = await builtCss("src/components/agents/agent-sidebar.css");
  const width = (sheet: string) =>
    declarations(sheet, ".thread-panel.dm-side--float").find(([p]) => p === "width")?.[1];
  expect(width(topLevel(css))).toBeUndefined();
  expect(width(atRule(css, "@media (min-width: 861px)"))).toBe("min(360px,100vw - 16px)");
});
