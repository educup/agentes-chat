import { expect, test } from "bun:test";
import { parseMarkdown } from "@agenteschat/ui/markdown";
import {
  draftQuotes,
  forgetQuotes,
  insertQuote,
  insertRememberedQuote,
  MAX_QUOTES,
  postedQuotes,
  QUOTE_CHARS,
  quotePassage,
  rememberQuote,
} from "../src/lib/quotes";

const ID = "0193b6a4-7c1e-7d2a-9f3b-1a2b3c4d5e6f";

test("a quote goes in on lines of its own, the caret on the line under it", () => {
  expect(insertQuote("", 0, "  Rodar na sexta  ")).toEqual({ text: "> Rodar na sexta\n", caret: 17 });
  // After words: a blank line first, so they stay a paragraph of their own.
  const one = insertQuote("Na quinta.", 10, "e-mail no sábado");
  expect(one.text).toBe("Na quinta.\n\n> e-mail no sábado\n");
  expect(one.caret).toBe(one.text.length);
  // Above an earlier comment: the words after the caret start the line under it.
  const above = insertQuote("> a\nNa quinta.", 0, "b");
  expect(above.text).toBe("> b\n> a\nNa quinta.");
  expect(above.caret).toBe(4);
  // A passage of several paragraphs stays one quote.
  expect(insertQuote("", 0, "um\n\n\n\ndois").text).toBe("> um\n>\n> dois\n");
});

test("quotes and comments read as quotes and paragraphs once sent", () => {
  let draft = insertQuote("", 0, "sexta de manhã").text;
  draft += "Na quinta.";
  draft = insertQuote(draft, draft.length, "10h de sábado").text;
  draft += "Segunda, 9h.";
  expect(parseMarkdown(draft, { breaks: true }).map((b) => b.type)).toEqual([
    "quote",
    "paragraph",
    "quote",
    "paragraph",
  ]);
});

test("a long passage is cut; an empty one changes nothing", () => {
  const long = quotePassage("a".repeat(QUOTE_CHARS + 50));
  expect(long.length).toBe(QUOTE_CHARS);
  expect(long.endsWith("…")).toBe(true);
  expect(insertQuote("oi", 2, "   ")).toEqual({ text: "oi", caret: 2 });
});

test("only the quotes still in the draft go, in the order they appear, at most MAX_QUOTES", () => {
  const key = "thread:t1";
  rememberQuote(key, "primeiro", { kind: "message", messageId: ID });
  rememberQuote(key, "apagado", { kind: "message", messageId: ID });
  rememberQuote(key, "do documento", { kind: "file", artifactId: ID });
  const body = "> do documento\nsim\n\n> primeiro\nnão";
  expect(draftQuotes(key, body).map((q) => q.text)).toEqual(["do documento", "primeiro"]);
  for (let i = 0; i < MAX_QUOTES + 5; i++) rememberQuote(key, `trecho ${i}`, { kind: "message", messageId: ID });
  const many = Array.from({ length: MAX_QUOTES + 5 }, (_, i) => `> trecho ${i}\n`).join("\n");
  expect(draftQuotes(key, many)).toHaveLength(MAX_QUOTES);
  forgetQuotes(key);
  expect(draftQuotes(key, body)).toEqual([]);
});

test("the order of identical quotes follows their insertion positions, not their insertion times", () => {
  const key = "thread:two-identical-quotes";
  const first = { kind: "message" as const, messageId: ID };
  const second = { kind: "file" as const, artifactId: ID };
  const draft = insertRememberedQuote(key, "", 0, "same words", first).text;
  const both = insertRememberedQuote(key, draft, 0, "same words", second).text;
  expect(draftQuotes(key, both)).toEqual([
    { text: "same words", source: second, line: 0 },
    { text: "same words", source: first, line: 1 },
  ]);
  forgetQuotes(key);
});

test("an identical block typed above a quote cannot take its source", () => {
  const key = "thread:ambiguous-quote";
  const source = { kind: "message" as const, messageId: ID };
  const generated = insertRememberedQuote(key, "", 0, "same words", source).text;
  expect(draftQuotes(key, `a new paragraph\n\n${generated}`)).toEqual([{ text: "same words", source, line: 2 }]);
  expect(draftQuotes(key, `> same words\nMy own paragraph\n\n${generated}`)).toEqual([]);
  forgetQuotes(key);
});

test("what the post carries: each passage with its source's id; a message still on its way is left out", () => {
  expect(
    postedQuotes({
      quotes: [
        { text: "a", source: { kind: "message", messageId: ID } },
        { text: "b", source: { kind: "file", artifactId: ID } },
        { text: "c", source: { kind: "message", messageId: "local-123" } },
      ],
    }),
  ).toEqual([
    { text: "a", messageId: ID },
    { text: "b", artifactId: ID },
  ]);
  expect(postedQuotes(undefined)).toEqual([]);
});
