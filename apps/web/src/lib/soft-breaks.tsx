import { Fragment, type ReactNode } from "react";

/**
 * A path or a page's address that wraps after its separators, never inside a folder's or a page's name unless it must
 * (with `overflow-wrap: anywhere` on its box). After each separator but a leading one, so "/Users/" stays whole.
 * `after`: the separators, for another kind of name (an email address breaks after "@" and each dot).
 */
export function softBreaks(text: string, after = "\\\\/"): ReactNode {
  const parts = text.split(new RegExp(`(?<=.[${after}])`));
  if (parts.length < 2) return text;
  return parts.map((part, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one path, in order
    <Fragment key={i}>
      {/* Inline, said outright: a reader of accessible names that finds no display for it (a test DOM) would put a
          space in the name around it. */}
      {i > 0 && <wbr style={{ display: "inline" }} />}
      {part}
    </Fragment>
  ));
}
