import { locateQuotedPassages, quoteLines } from "@agenteschat/ui/markdown";

export { quoteLines };

/**
 * "Citar": a passage selected in a message or a document goes into the draft as Markdown quote lines at the caret,
 * with the caret on the line under it for the comment, and several accumulate in one draft. Where each passage came
 * from waits beside the draft (`rememberQuote`, per draft key, while the app runs) and goes with the message as
 * `meta.quotes` while its lines are still in the words (`draftQuotes`), so the agent reads each with its source.
 */

/** The most quotes one message carries (the server's limit too). */
export const MAX_QUOTES = 20;
/** The most characters of one quoted passage (the server's limit too). */
export const QUOTE_CHARS = 1000;

export type QuoteSource = { kind: "message"; messageId: string } | { kind: "file"; artifactId: string };

export interface DraftQuote {
  text: string;
  line?: number;
  source: QuoteSource;
}

/** The passage as quoted: trimmed, one blank line at most between its lines, cut at `QUOTE_CHARS`. */
export function quotePassage(raw: string): string {
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : text;
}

/**
 * The draft with the passage quoted at `caret`, on lines of its own (a blank line before it after other words), and
 * the caret at the start of the line under it.
 */
export function insertQuote(draft: string, caret: number, raw: string): { text: string; caret: number } {
  const passage = quotePassage(raw);
  if (!passage) return { text: draft, caret };
  const at = Math.max(0, Math.min(caret, draft.length));
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const head = `${before}${lead}${quoteLines(passage)}\n`;
  // Words right after the caret start the line under the quote; a line break there would leave an empty one.
  return { text: `${head}${after.startsWith("\n") && after.length > 1 ? after.slice(1) : after}`, caret: head.length };
}

/** The remembered quotes whose lines are still in `body`, in the order they appear, at most `MAX_QUOTES`. */
export function quotesIn(body: string, remembered: readonly DraftQuote[], unchanged = false): DraftQuote[] {
  return locateQuotedPassages(body, remembered, unchanged ? "stored" : "unique")
    .filter((quote): quote is DraftQuote & { line: number } => quote.line !== undefined)
    .sort((a, b) => a.line - b.line)
    .slice(0, MAX_QUOTES);
}

const remembered = new Map<string, { body?: string; quotes: DraftQuote[] }>();
const normalizedDraft = (body: string) => body.replace(/\r\n?/g, "\n").trim();

/** Keeps where a passage quoted into the draft `key` came from. */
export function rememberQuote(key: string, text: string, source: QuoteSource) {
  const passage = quotePassage(text);
  if (!passage) return;
  const draft = remembered.get(key);
  const list = draft?.quotes ?? [];
  // ponytail: kept for the app's life per draft; a draft quoted and erased hundreds of times keeps only its last 100.
  remembered.set(key, {
    body: draft?.body,
    quotes: [...list.filter((q) => q.text !== passage), { text: passage, source }].slice(-100),
  });
}

/** Insert a quote and keep its exact position, including when identical text came from a different source. */
export function insertRememberedQuote(key: string, draft: string, caret: number, raw: string, source: QuoteSource) {
  const next = insertQuote(draft, caret, raw);
  const text = quotePassage(raw);
  if (!text) return next;
  const count = (value: string) => value.replace(/\r\n?/g, "\n").split("\n").length;
  const line = count(next.text.slice(0, next.caret).trimStart()) - count(text) - 1;
  const added = count(next.text.trim()) - count(draft.trim());
  const previous = draftQuotes(key, draft).map((q) => ({
    ...q,
    line: q.line !== undefined && q.line >= line ? q.line + added : q.line,
  }));
  remembered.set(key, { body: normalizedDraft(next.text), quotes: [...previous, { text, source, line }] });
  return next;
}

/** The quotes the draft `key`'s words still hold, with their sources. */
export const draftQuotes = (key: string, body: string) => {
  const draft = remembered.get(key);
  return draft ? quotesIn(body, draft.quotes, draft.body === normalizedDraft(body)) : [];
};

/** The draft was sent or dropped. */
export const forgetQuotes = (key: string) => void remembered.delete(key);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `meta.quotes` of a message being sent, as `chat.post` takes it: the passage and its source's id. */
export function postedQuotes(
  meta: Record<string, unknown> | undefined,
): { text: string; line?: number; messageId?: string; artifactId?: string }[] {
  const list = meta?.quotes;
  if (!Array.isArray(list)) return [];
  return list.flatMap((q: Partial<DraftQuote>) => {
    if (!q || typeof q.text !== "string" || !q.source) return [];
    const id = q.source.kind === "message" ? q.source.messageId : q.source.artifactId;
    // A message still on its way has no id the server knows.
    if (typeof id !== "string" || !UUID.test(id)) return [];
    return [
      q.source.kind === "message"
        ? { text: q.text, line: q.line, messageId: id }
        : { text: q.text, line: q.line, artifactId: id },
    ];
  });
}
