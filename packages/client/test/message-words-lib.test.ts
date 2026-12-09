import { describe, expect, test } from "bun:test";
import { sitePill } from "../src/lib/link-pills";
import { splitPhones, telOf } from "../src/lib/phones";
import { previewLinks, previewThumbnailPath } from "../src/lib/preview-links";
import { splitQuoted, wholeQuote } from "../src/lib/quoted-words";

describe("phone numbers in a message", () => {
  test("the shapes people write, each with the address that calls it", () => {
    expect(splitPhones("Liga no +55 21 96875-0271 amanhã")).toEqual([
      { text: "Liga no " },
      { text: "+55 21 96875-0271", tel: "tel:+5521968750271" },
      { text: " amanhã" },
    ]);
    expect(splitPhones("(21) 96875-0271")).toEqual([{ text: "(21) 96875-0271", tel: "tel:21968750271" }]);
    expect(splitPhones("Call 415-555-0123.")).toEqual([
      { text: "Call " },
      { text: "415-555-0123", tel: "tel:4155550123" },
      { text: "." },
    ]);
    expect(telOf("+1 (415) 555-0123")).toBe("tel:+14155550123");
  });

  test("a year range, a date, or digits inside a word stay as written", () => {
    for (const text of ["De 2025-2026", "Até 12/05/2026", "id abc96875-0271", "Sem números"])
      expect(splitPhones(text)).toEqual([{ text }]);
  });
});

describe("quotes in a message", () => {
  test("a paragraph that is one quotation, its marks left out", () => {
    expect(wholeQuote('"Vamos lançar na sexta."')).toBe("Vamos lançar na sexta.");
    expect(wholeQuote("“Isso é tudo”.")).toBe("Isso é tudo.");
    expect(wholeQuote('Ele disse "oi" e saiu')).toBeNull();
    expect(wholeQuote('"a" e "b"')).toBeNull();
  });

  test("a quote inside a line, apart; an inch mark or a mark left open on a line isn't one", () => {
    expect(splitQuoted('Ele disse "vamos lá" e saiu.')).toEqual([
      { text: "Ele disse " },
      { text: "vamos lá", quoted: true },
      { text: " e saiu." },
    ]);
    const inches = 'Uma TV de 27" e outra de 32"';
    expect(splitQuoted(inches)).toEqual([{ text: inches }]);
    const open = '"abre\nfecha"';
    expect(splitQuoted(open)).toEqual([{ text: open }]);
  });
});

describe("a bare link of any other site", () => {
  test("the site as people say it and the piece of the path that names the page", () => {
    expect(sitePill("https://pt.wikipedia.org/wiki/Rio_de_Janeiro")).toEqual({
      text: "pt.wikipedia.org/…/Rio_de_Janeiro",
    });
    // Words alone: with no host, neither app's pill has a site to load an icon from.
    expect(sitePill("https://www.example.com")).toEqual({ text: "example.com" });
    expect(sitePill("https://example.com/blog")?.text).toBe("example.com/blog");
    // An id names nothing a person reads: the first piece instead.
    expect(sitePill("https://www.example.com/photo/7674199450029395223")?.text).toBe("example.com/photo/…");
    // A long piece ends in "…".
    expect(sitePill("https://example.com/blog/um-titulo-muito-longo-que-passa-do-limite")?.text).toBe(
      "example.com/…/um-titulo-muito-longo-que-p…",
    );
  });

  test("anything but a plain https host keeps the whole address in view", () => {
    for (const href of [
      "http://example.com/x",
      "https://user@example.com/x",
      "https://example.com:8080/x",
      "https://example.com/a/../b",
    ])
      expect(sitePill(href)).toBeNull();
  });
});

describe("the links that get a preview card", () => {
  test("bare and Markdown links in order, each once, at most three; never an image", () => {
    expect(previewLinks("Olha https://a.com/x e [b](https://b.com/y) e ![img](https://c.com/i.png)")).toEqual([
      "https://a.com/x",
      "https://b.com/y",
    ]);
    expect(previewLinks("https://a.com https://a.com https://b.com https://c.com https://d.com")).toEqual([
      "https://a.com",
      "https://b.com",
      "https://c.com",
    ]);
  });

  test("never in code or a table, never a page of this server", () => {
    expect(previewLinks("`https://a.com` e\n```\nhttps://b.com\n```")).toEqual([]);
    expect(previewLinks("| site |\n| https://a.com |")).toEqual([]);
    expect(previewLinks("https://app.example.com/c/1 e https://x.com", ["https://app.example.com"])).toEqual([
      "https://x.com",
    ]);
    expect(previewLinks("sem link")).toEqual([]);
  });
});

test("link cards only load a local preview thumbnail", () => {
  const id = "a1bc799e-5619-48c7-a5fe-d0b8d7265187";
  const path = `/api/app/organizations/${id}/link-preview-thumbnail/${id}/${id}`;
  expect(previewThumbnailPath(path)).toBe(path);
  expect(previewThumbnailPath(`https://pictures.example${path}`)).toBeNull();
  expect(previewThumbnailPath(`//pictures.example${path}`)).toBeNull();
  expect(previewThumbnailPath(`${path}?redirect=1`)).toBeNull();
});
