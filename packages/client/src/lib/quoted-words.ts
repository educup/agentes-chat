import { QUOTED_WORDS } from "@agenteschat/ui/markdown";

/**
 * Words in quotation marks in a message. Agents quote often (a message they sent, a page's title, a caption), and
 * straight marks in the run of a sentence read as part of it: a quote alone in its paragraph reads as a quote (the
 * plate of a `> quote`, without its marks), and a quote inside a sentence in italics between typographic marks.
 */

/** The typographic marks a quote shows between. */
export const OPEN_QUOTE = "“";
export const CLOSE_QUOTE = "”";

export { wholeQuote } from "@agenteschat/ui/markdown";

export interface QuotedPart {
  text: string;
  /** Words that were between quotation marks, without them. */
  quoted?: true;
}

/**
 * A quote opens at the start of the words or after a space or an opening bracket, and closes before a space, the
 * sentence's marks or the end; between them, words with no mark of their own on one line. An inch mark (`27"`) or a
 * lone mark stays as written.
 */
const INLINE = new RegExp(String.raw`(^|[\s([{])(?:"(${QUOTED_WORDS})"|“(${QUOTED_WORDS})”)(?=$|[\s)\]}.,;:!?…])`, "g");

/** The words of `text` with its quotes apart (`quoted`), their marks left out. */
export function splitQuoted(text: string): QuotedPart[] {
  if (!/["“]/.test(text)) return [{ text }];
  const out: QuotedPart[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const words = m[2] ?? m[3] ?? "";
    // One line only: a mark left open on one line never quotes the next ones.
    if (words.includes("\n")) continue;
    const at = (m.index ?? 0) + (m[1]?.length ?? 0);
    if (at > last) out.push({ text: text.slice(last, at) });
    out.push({ text: words, quoted: true });
    last = at + words.length + 2;
  }
  if (last === 0) return [{ text }];
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
