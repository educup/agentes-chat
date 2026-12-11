import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Manifest } from "./capture";
import { fakeFetch } from "./fake-fetch";
import { hashesToSend, report } from "./report";
import { suiteOf } from "./suites";

const dir = mkdtempSync(join(tmpdir(), "catalog-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const manifest: Manifest = {
  version: 1,
  commit: "merge0000",
  environment: { chrome: "HeadlessChrome/140", os: "linux-x64", fonts: "f" },
  modes: [{ id: "light-1280", theme: "light", width: 1280, scale: 1, locale: "en" }],
  stories: [
    {
      id: "kit-button--primary",
      title: "Kit/Actions/Button",
      name: "Primary",
      file: "./Button.stories.tsx",
      tags: [],
      shots: { "light-1280": { hash: "aa", width: 1, height: 1 }, "dark-1280": { hash: "bb", width: 1, height: 1 } },
    },
    {
      id: "kit-chip--new",
      title: "Kit/Chip",
      name: "New",
      file: "./Chip.stories.tsx",
      tags: [],
      shots: { "light-1280": { hash: "cc", width: 1, height: 1 }, "dark-1280": { unstable: true } },
    },
  ],
};
const pictures = join(dir, "pictures");
mkdirSync(pictures, { recursive: true });
for (const h of ["aa", "bb", "cc"]) writeFileSync(join(pictures, `${h}.png`), `png ${h}`);
const input = { manifest, pictures: [pictures], coverage: null, catalog: null };
const SITE = { PICTURES_URL: "https://pictures.example.com/", PICTURES_TOKEN: "test-token-not-real" };

describe("report", () => {
  test("nothing configured: one line, no call", async () => {
    const { fetch, calls } = fakeFetch({});
    const lines: string[] = [];
    await report(input, {}, fetch, (l) => lines.push(l));
    await report({ ...input, part: "blobs" }, {}, fetch, (l) => lines.push(l));
    expect(calls).toEqual([]);
    expect(lines).toHaveLength(2);
  });

  test("main: every picture, and the manifest with the coverage", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: ["bb"] }),
      "PUT /api/ci/blobs/bb": () => new Response("", { status: 201 }),
      "POST /api/ci/main": () => ({}),
    });
    const lines: string[] = [];
    await report({ ...input, coverage: { kit: 1 } }, SITE, fetch, (l) => lines.push(l));
    expect(calls[0]?.body).toEqual({ hashes: ["aa", "bb", "cc"] });
    expect(calls.find((c) => c.url.endsWith("/api/ci/main"))?.body).toEqual({
      commit: "merge0000",
      manifest,
      coverage: { kit: 1 },
    });
    expect(calls.every((c) => c.url.startsWith("https://pictures.example.com/api/ci/"))).toBe(true);
    expect(lines).toEqual(["Pictures: main at merge00 sent, 1 new pictures."]);
  });

  test("main's catalog alone: one body, its list first, each file gzipped at its place, and the run's number", async () => {
    const built = join(dir, "built");
    mkdirSync(join(built, "assets"), { recursive: true });
    const files = { "index.html": "<p>catalog</p>", "assets/app-1.js": "app()", "assets/empty.css": "" };
    for (const [path, text] of Object.entries(files)) writeFileSync(join(built, path), text);
    const answers = [new Response("", { status: 503 }), Response.json({ stored: true })];
    const { fetch, calls } = fakeFetch({ "PUT /api/ci/catalog/merge0000": () => answers.shift() });
    const lines: string[] = [];
    const send = { ...input, part: "catalog" as const, catalog: built };
    await report(
      send,
      { ...SITE, GITHUB_RUN_ID: "41" },
      fetch,
      (l) => lines.push(l),
      async () => {},
    );
    expect(calls).toHaveLength(2);
    const said = new URL(calls[1]?.url ?? "").searchParams;
    const body = calls[1]?.body as Uint8Array;
    const start = Number(said.get("list"));
    const list = JSON.parse(new TextDecoder().decode(body.slice(0, start))) as Record<string, [number, number]>;
    expect(said.get("order")).toBe("41");
    expect(said.get("sha256")).toBe(new Bun.CryptoHasher("sha256").update(body).digest("hex"));
    const unpacked = Object.entries(list).map(([path, [at, length]]) => [
      path,
      gunzipSync(body.slice(start + at, start + at + length)).toString(),
    ]);
    expect(Object.fromEntries(unpacked)).toEqual(files);
    // The same run again: sent, and not stored.
    answers.push(Response.json({ stored: false }));
    await report(send, { ...SITE, GITHUB_RUN_ID: "41" }, fetch, (l) => lines.push(l));
    expect(lines).toEqual([
      "Pictures: the catalog sent (0.0 MB).",
      "Pictures: the catalog sent (0.0 MB); the picture site already has this run's or a newer one.",
    ]);
  });

  test("main's phone run: its pictures, and main's manifest under the suite's name", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/main": () => ({}),
    });
    await report({ ...input, suite: suiteOf("phone") }, SITE, fetch, () => {});
    expect(calls.find((c) => c.url.endsWith("/api/ci/main"))?.body).toEqual({
      suite: "phone",
      commit: "merge0000",
      manifest,
      coverage: {
        kit: { covered: [], uncovered: [] },
        routes: { covered: [], uncovered: [] },
        overlays: { covered: [], uncovered: [] },
      },
    });
    expect(calls.some((c) => c.url.includes("/api/ci/catalog/"))).toBe(false);
  });

  test("in two halves: the pictures alone, then the run with no picture", async () => {
    const stored = new Set(["aa"]);
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": (b) => ({
        missing: (b as { hashes: string[] }).hashes.filter((h) => !stored.has(h)),
      }),
      "PUT /api/ci/blobs/\\w+": (b) => {
        stored.add(new TextDecoder().decode(b as Uint8Array).slice("png ".length));
        return new Response("", { status: 201 });
      },
      "POST /api/ci/main": () => ({}),
    });
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);

    await report({ ...input, part: "blobs" }, SITE, fetch, log);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/blobs/missing",
      "PUT /api/ci/blobs/bb",
      "PUT /api/ci/blobs/cc",
    ]);
    expect(lines).toEqual(["Pictures: 2 new pictures sent."]);

    calls.length = 0;
    lines.length = 0;
    await report({ ...input, coverage: { kit: 1 }, part: "run" }, SITE, fetch, log);
    // One question, so a post never names a picture the site lacks.
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/blobs/missing",
      "POST /api/ci/main",
    ]);
    expect(lines).toEqual(["Pictures: main at merge00 sent."]);
  });

  test("what is sent: every picture of the run, once", () => {
    expect(hashesToSend(manifest)).toEqual(["aa", "bb", "cc"]);
  });
});

describe("a picture site that fails", () => {
  const ok = () => new Response("", { status: 201 });
  const fail = (status: number, headers?: Record<string, string>) => () => new Response("", { status, headers });
  /** Answers each call to a route with the next answer, then the last one again. */
  const answers = (...list: (() => Response)[]) => {
    let n = 0;
    return () => (list[Math.min(n++, list.length - 1)] as () => Response)();
  };
  const everything = (b: unknown) => ({ missing: (b as { hashes: string[] }).hashes });
  const main = { ...input, part: "blobs" as const };
  const puts = (calls: { method: string; url: string }[], hash: string) =>
    calls.filter((c) => c.method === "PUT" && c.url.endsWith(`/blobs/${hash}`)).length;
  function waits() {
    const waited: number[] = [];
    return { waited, wait: async (ms: number) => void waited.push(ms) };
  }

  test("a 500 then a 201: the picture is sent on the second try", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": everything,
      "PUT /api/ci/blobs/aa": answers(fail(500), ok),
      "PUT /api/ci/blobs/\\w+": ok,
    });
    const { waited, wait } = waits();
    const lines: string[] = [];
    await report(main, SITE, fetch, (l) => lines.push(l), wait);
    expect(puts(calls, "aa")).toBe(2);
    expect(waited).toEqual([1000]);
    expect(lines).toEqual(["Pictures: 3 new pictures sent."]);
  });

  test("four 500s: that picture is counted, the others are sent, and the part fails", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": everything,
      "PUT /api/ci/blobs/bb": fail(500),
      "PUT /api/ci/blobs/\\w+": ok,
    });
    const { waited, wait } = waits();
    await expect(report(main, SITE, fetch, () => {}, wait)).rejects.toThrow(
      "Pictures: 2 new pictures sent, 1 could not be sent (HTTP 500).",
    );
    expect(puts(calls, "bb")).toBe(4);
    expect([puts(calls, "aa"), puts(calls, "cc")]).toEqual([1, 1]);
    expect(waited).toEqual([1000, 3000, 9000]);
  });

  test("a 400 is not tried again", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": everything,
      "PUT /api/ci/blobs/aa": fail(400),
      "PUT /api/ci/blobs/\\w+": ok,
    });
    const { waited, wait } = waits();
    await expect(report(main, SITE, fetch, () => {}, wait)).rejects.toThrow("1 could not be sent (HTTP 400)");
    expect(puts(calls, "aa")).toBe(1);
    expect(waited).toEqual([]);
  });

  test("no answer, then an answer: sent", async () => {
    const { fetch, calls } = fakeFetch({ "POST /api/ci/blobs/missing": everything, "PUT /api/ci/blobs/\\w+": ok });
    let dropped = false;
    const flaky = async (url: string, init?: RequestInit) => {
      if (!dropped && url.endsWith("/blobs/cc")) {
        dropped = true;
        throw new TypeError("fetch failed");
      }
      return fetch(url, init);
    };
    const { waited, wait } = waits();
    const lines: string[] = [];
    await report(main, SITE, flaky, (l) => lines.push(l), wait);
    expect(puts(calls, "cc")).toBe(1);
    expect(waited).toEqual([1000]);
    expect(lines).toEqual(["Pictures: 3 new pictures sent."]);
  });

  test("a site that refuses every picture: the send gives up after three, the rest never tried", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `h${i}`);
    for (const h of many) writeFileSync(join(pictures, `${h}.png`), `png ${h}`);
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: many }),
      "PUT /api/ci/blobs/\\w+": fail(500),
    });
    const { wait } = waits();
    await expect(report(main, SITE, fetch, () => {}, wait)).rejects.toThrow(
      "Pictures: 0 new pictures sent, 30 could not be sent (HTTP 500).",
    );
    // Eight at a time: the first eight and the two taken before the third gave up, four tries each.
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(40);
  });

  test("Retry-After up to 30 seconds sets the wait", async () => {
    const { fetch } = fakeFetch({
      "POST /api/ci/blobs/missing": answers(
        fail(429, { "retry-after": "7" }),
        fail(503, { "retry-after": "0" }),
        fail(503, { "retry-after": "120" }),
        () => Response.json({ missing: [] }),
      ),
    });
    const { waited, wait } = waits();
    await report(main, SITE, fetch, () => {}, wait);
    expect(waited).toEqual([7000, 3000, 9000]);
  });

  test("main's run with a picture the site lacks: no post, a sentence in the log and the summary", async () => {
    const { fetch, calls } = fakeFetch({ "POST /api/ci/blobs/missing": () => ({ missing: ["bb"] }) });
    const summary = join(dir, `summary-${Math.random()}.md`);
    const lines: string[] = [];
    await report(
      { ...input, coverage: { kit: 1 }, part: "run" },
      { ...SITE, GITHUB_STEP_SUMMARY: summary },
      fetch,
      (l) => lines.push(l),
    );
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/ci/blobs/missing"]);
    const sentence =
      "Pictures: the picture site lacks 1 of this run's pictures, so it keeps what it showed before until a later run has sent them.";
    expect(lines).toEqual([sentence]);
    expect(readFileSync(summary, "utf8")).toContain(sentence);
  });

  test("the whole report on main, a picture that fails all its tries: main is not posted", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": everything,
      "PUT /api/ci/blobs/bb": fail(503),
      "PUT /api/ci/blobs/\\w+": ok,
      "POST /api/ci/main": () => ({}),
    });
    const { wait } = waits();
    const lines: string[] = [];
    await report(input, SITE, fetch, (l) => lines.push(l), wait);
    expect(calls.some((c) => c.url.endsWith("/api/ci/main"))).toBe(false);
    expect(lines).toEqual([
      "Pictures: the picture site lacks 1 of this run's pictures, so it keeps what it showed before until a later run has sent them.",
    ]);
  });

  test("a site with no answer for main's run: a sentence, and no failure", async () => {
    const fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const { waited, wait } = waits();
    const lines: string[] = [];
    await report({ ...input, part: "run" }, SITE, fetch, (l) => lines.push(l), wait);
    expect(lines).toEqual([
      "Pictures: the picture site is not working (no answer), so it keeps what it showed before; the next run reports again.",
    ]);
    expect(waited).toEqual([1000, 3000, 9000]);
  });

  test("main's manifest is tried again on a 500", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/main": answers(fail(500), () => Response.json({})),
    });
    const { wait } = waits();
    const lines: string[] = [];
    await report({ ...input, part: "run" }, SITE, fetch, (l) => lines.push(l), wait);
    expect(calls.filter((c) => c.url.endsWith("/api/ci/main"))).toHaveLength(2);
    expect(lines).toEqual(["Pictures: main at merge00 sent."]);
  });

  test("a refused token still fails the run", async () => {
    const { fetch } = fakeFetch({ "POST /api/ci/blobs/missing": fail(401) });
    await expect(report({ ...input, part: "run" }, SITE, fetch, () => {})).rejects.toThrow("401");
  });
});
