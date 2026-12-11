import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Manifest } from "./capture";
import type { Diff } from "./compare";
import { fakeFetch } from "./fake-fetch";
import {
  BOT,
  comment,
  contexts,
  hashesToSend,
  MARKER,
  OLD_CONTEXT,
  type PullRequest,
  report,
  reportPull,
  statusOf,
  statusOfDiff,
} from "./report";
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
const diff: Diff = {
  base_commit: "main1111",
  changed: [{ story: "kit-button--primary", mode: "light-1280", before: "a0", after: "aa" }],
  added: [{ story: "kit-chip--new", mode: "light-1280", after: "cc" }],
  removed: [],
  unstable: [{ story: "kit-chip--new", mode: "dark-1280" }],
  errors: [],
  listed: null,
  unlisted: [{ story: "kit-button--primary", mode: "light-1280" }],
  state: "needs_person",
};

function event(body: string | null, headRepo = "acme/app") {
  const file = join(dir, `event-${Math.random()}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      pull_request: {
        number: 7,
        title: "Rounder buttons",
        body,
        html_url: "https://github.com/acme/app/pull/7",
        draft: false,
        user: { login: "walter" },
        head: { sha: "head2222abc", repo: { full_name: headRepo } },
        base: { repo: { full_name: "acme/app" } },
      },
    }),
  );
  return file;
}

const pull = (body: string | null, headRepo = "acme/app"): PullRequest => ({
  number: 7,
  state: "open",
  title: "Rounder buttons",
  body,
  html_url: "https://github.com/acme/app/pull/7",
  draft: false,
  user: { login: "walter" },
  head: { sha: "head2222abc", repo: { full_name: headRepo } },
  base: { ref: "main", repo: { full_name: "acme/app" } },
});
const RUN = "https://github.com/acme/app/actions/runs/9";

const pictures = join(dir, "pictures");
mkdirSync(pictures, { recursive: true });
for (const h of ["aa", "bb", "cc"]) writeFileSync(join(pictures, `${h}.png`), `png ${h}`);
const input = { manifest, diff, kit: true, pictures: [pictures], coverage: null, catalog: null };
const SITE = { PICTURES_URL: "https://pictures.example.com/", PICTURES_TOKEN: "test-token-not-real" };
const GH = { GITHUB_TOKEN: "fake-github-token", GITHUB_REPOSITORY: "acme/app" };

describe("statuses, worded as the table says", () => {
  test.each([
    ["none", 0, 0, "success", "No picture changed"],
    ["listed", 4, 0, "success", "4 changed, all listed by the author"],
    ["unlisted", 5, 2, "success", "2 changed that the author did not list"],
    ["needs_person", 12, 0, "success", "12 changed in the shared components"],
    ["waiting", 12, 0, "pending", "12 changed. Waiting for a person."],
    ["accepted", 12, 0, "success", "12 changed. Accepted by a maintainer."],
    ["sent_back", 12, 0, "failure", "12 changed. Sent back with a note."],
    ["accepted", null, 0, "success", "Accepted by a maintainer."],
    ["not_compared", 0, 0, "error", "Not compared with main: it has no pictures for this commit"],
    ["not_taken", 12, 0, "pending", "12 changed. The review site did not take this run: run Catalog again (all jobs)."],
  ] as const)("%s", (state, changed, unlisted, want, description) => {
    expect(statusOf(state, changed, unlisted, "it has no pictures for this commit")).toEqual({
      state: want,
      description,
    });
  });

  test("with stories added or broken, which change no picture", () => {
    expect(statusOf("none", 0, 0, "", { added: 0, broken: 33 }).description).toBe("No picture changed (33 broken)");
    expect(statusOf("listed", 2, 0, "", { added: 1, broken: 3 }).description).toBe(
      "2 changed, all listed by the author (1 added, 3 broken)",
    );
  });

  test("with stories that only show new sample content, which are no change", () => {
    expect(statusOf("none", 0, 0, "", { content: 12 })).toEqual({
      state: "success",
      description: "No picture changed (12 stories only show new sample content)",
    });
    expect(statusOf("waiting", 2, 0, "", { content: 1, added: 3 }).description).toBe(
      "2 changed. Waiting for a person. (1 story only shows new sample content, 3 added)",
    );
  });
});

describe("report", () => {
  test("nothing configured: one line, no call", async () => {
    const { fetch, calls } = fakeFetch({});
    const lines: string[] = [];
    await report(input, { GITHUB_EVENT_PATH: event(null) }, fetch, (l) => lines.push(l));
    await report({ ...input, diff: null }, {}, fetch, (l) => lines.push(l));
    expect(calls).toEqual([]);
    expect(lines).toHaveLength(2);
  });

  test("a pull request with the service: the missing pictures with their before, then the run", async () => {
    const { fetch, calls } = fakeFetch({
      // The before is main's picture, already on the site.
      "POST /api/ci/blobs/missing": (b) => ({ missing: (b as { hashes: string[] }).hashes.filter((h) => h !== "a0") }),
      "PUT /api/ci/blobs/\\w+": () => new Response("", { status: 201 }),
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
    });
    const lines: string[] = [];
    await report(input, { ...SITE, GITHUB_EVENT_PATH: event("Rounder.") }, fetch, (l) => lines.push(l));
    expect(calls[0]?.body).toEqual({ hashes: ["a0", "aa", "cc"] });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual([
      "https://pictures.example.com/api/ci/blobs/aa",
      "https://pictures.example.com/api/ci/blobs/cc",
    ]);
    const run = calls.find((c) => c.url.endsWith("/api/ci/runs"));
    expect(run?.body).toMatchObject({
      repo: "acme/app",
      pr: { number: 7, author: "walter", draft: false },
      commit: "head2222abc",
      kit: true,
      diff: { state: "needs_person" },
    });
    expect(lines[0]).toBe("Pictures: waiting, https://pictures.example.com/pr/7 (2 pictures sent)");
    // Not opted in: GitHub hears nothing.
    expect(calls.some((c) => new URL(c.url).host === "api.github.com")).toBe(false);
  });

  test("opted in by a Pictures line: the status and one comment, with no picture in it", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [{ id: 1, body: "Looks good" }],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    await report(input, { ...GH, GITHUB_EVENT_PATH: event("Pictures: none") }, fetch, () => {});
    const status = calls.find((c) => c.url.includes("/statuses/"));
    expect(status?.body).toEqual({
      context: "Pictures",
      state: "success",
      description: "1 changed in the shared components (1 added)",
    });
    // The result from main's code words the same diff the same way, or the summary says they disagree.
    expect(statusOfDiff(diff)).toEqual({
      state: "success",
      description: "1 changed in the shared components (1 added)",
    });
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toStartWith(MARKER);
    expect(posted.body).toContain("**Pictures:** 1 changed in the shared components (1 added)");
    expect(posted.body).toContain("- `Kit/Actions/Button/Primary`");
    expect(posted.body).toContain("- `Kit/Chip/New (dark-1280)`");
    expect(posted.body).not.toMatch(/<img|\.png|!\[/);
  });

  test("the phone suite: its own status, its own comment beside the web's, and its name to the site", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
      // A web story titled with the phone's marker does not make the web's comment the phone's.
      "GET /repos/acme/app/issues/7/comments": () => [
        { id: 42, body: `${MARKER}\n- \`<!-- phone-pictures -->\``, user: { login: BOT } },
      ],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const phone = { ...input, suite: suiteOf("phone") };
    await report(phone, { ...SITE, ...GH, GITHUB_EVENT_PATH: event("Pictures: none") }, fetch, () => {});
    expect(calls.find((c) => c.url.endsWith("/api/ci/runs"))?.body).toMatchObject({ suite: "phone" });
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({ context: "Phone pictures" });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toStartWith("<!-- phone-pictures -->");
    expect(posted.body).toContain("**Phone pictures:**");
    await report(input, { ...SITE, GITHUB_EVENT_PATH: event(null) }, fetch, () => {});
    expect(calls.filter((c) => c.url.endsWith("/api/ci/runs")).at(-1)?.body).not.toHaveProperty("suite");
  });

  test("nothing changed but every shot broken: the status counts them and the comment is written", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const broken: Diff = {
      ...diff,
      changed: [],
      added: [],
      unstable: [],
      unlisted: [],
      errors: manifest.stories.map((s) => ({ story: s.id, mode: "light-1280", message: "the app closed" })),
      state: "none",
    };
    await report(
      { ...input, diff: broken, suite: suiteOf("phone") },
      { ...GH, GITHUB_EVENT_PATH: event("Pictures: none") },
      fetch,
      () => {},
    );
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({
      description: "No picture changed (2 broken)",
    });
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toContain("Broken:");
  });

  test("the comment is edited in place, and the page linked, when the service is set", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/runs": () => ({ state: "accepted", url: "https://pictures.example.com/pr/7", waiting: false }),
      "GET /repos/acme/app/issues/7/comments": () => [{ id: 42, body: `${MARKER}\nold`, user: { login: BOT } }],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "PATCH /repos/acme/app/issues/comments/42": () => ({}),
    });
    await report(input, { ...SITE, ...GH, PICTURES_COMMENTS: "on", GITHUB_EVENT_PATH: event(null) }, fetch, () => {});
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({
      state: "success",
      description: "1 changed. Accepted by a maintainer. (1 added)",
      target_url: "https://pictures.example.com/pr/7",
    });
    const patched = calls.find((c) => c.method === "PATCH")?.body as { body: string };
    expect(patched.body).toContain("[See the pictures](https://pictures.example.com/pr/7)");
  });

  test("a fork: names only, a line that pictures aren't available, and a read-only token is no failure", async () => {
    const { fetch } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => new Response("Resource not accessible", { status: 403 }),
    });
    const lines: string[] = [];
    await report(input, { ...GH, GITHUB_EVENT_PATH: event("Pictures: none", "joao/app") }, fetch, (l) => lines.push(l));
    expect(lines.at(-1)).toContain("403");
    const body = comment(
      diff,
      manifest,
      { commit: "head2222abc", url: null, fork: true },
      "1 changed in the shared components",
    );
    expect(body).toContain("Pictures are not available for pull requests from forks");
    expect(body).not.toContain("See the pictures");
  });

  test.each([
    ["this repository", undefined],
    ["a fork", "joao/app"],
  ])("a rate limit on a pull request from %s fails the job", async (_, from) => {
    const { fetch } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () =>
        new Response("API rate limit exceeded for installation", { status: 403 }),
    });
    await expect(
      report(input, { ...GH, GITHUB_EVENT_PATH: event("Pictures: none", from) }, fetch, () => {}),
    ).rejects.toThrow("rate limit");
  });

  test("main: every picture, and the manifest with the coverage", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: ["bb"] }),
      "PUT /api/ci/blobs/bb": () => new Response("", { status: 201 }),
      "POST /api/ci/main": () => ({}),
    });
    const lines: string[] = [];
    await report({ ...input, diff: null, coverage: { kit: 1 } }, SITE, fetch, (l) => lines.push(l));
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
    const send = { ...input, diff: null, part: "catalog" as const, catalog: built };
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
      "Pictures: the catalog sent (0.0 MB); the review site already has this run's or a newer one.",
    ]);
  });

  test("main's phone run: its pictures, and main's manifest under the suite's name", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/main": () => ({}),
    });
    await report({ ...input, diff: null, suite: suiteOf("phone") }, SITE, fetch, () => {});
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
    const stored = new Set(["a0"]);
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": (b) => ({
        missing: (b as { hashes: string[] }).hashes.filter((h) => !stored.has(h)),
      }),
      "PUT /api/ci/blobs/\\w+": (b) => {
        stored.add(new TextDecoder().decode(b as Uint8Array).slice("png ".length));
        return new Response("", { status: 201 });
      },
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
      "POST /api/ci/main": () => ({}),
    });
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const env = { ...SITE, GITHUB_EVENT_PATH: event("Rounder.") };

    await report({ ...input, part: "blobs" }, env, fetch, log);
    await report({ ...input, diff: null, part: "blobs" }, SITE, fetch, log);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/blobs/missing",
      "PUT /api/ci/blobs/aa",
      "PUT /api/ci/blobs/cc",
      "POST /api/ci/blobs/missing",
      "PUT /api/ci/blobs/bb",
    ]);
    expect(lines).toEqual(["Pictures: 2 new pictures sent.", "Pictures: 1 new pictures sent."]);

    calls.length = 0;
    lines.length = 0;
    await report({ ...input, part: "run" }, env, fetch, log);
    await report({ ...input, diff: null, coverage: { kit: 1 }, part: "run" }, SITE, fetch, log);
    // One question each, so a post never names a picture the site lacks.
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/blobs/missing",
      "POST /api/ci/runs",
      "POST /api/ci/blobs/missing",
      "POST /api/ci/main",
    ]);
    expect(lines).toEqual([
      "Pictures: waiting, https://pictures.example.com/pr/7",
      "Pictures: no status or comment on this pull request (its author didn't opt in); see the job summary.",
      "Pictures: main at merge00 sent.",
    ]);
  });

  test("a pull request not compared: no run for the site, an error status and a comment that say so", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const none: Diff = {
      ...diff,
      base_commit: null,
      changed: [],
      unlisted: [],
      state: "not_compared",
      not_compared: "it has no pictures for this commit",
    };
    await report(
      { ...input, diff: none },
      { ...SITE, ...GH, GITHUB_EVENT_PATH: event("Pictures: none") },
      fetch,
      () => {},
    );
    expect(calls.some((c) => c.url.endsWith("/api/ci/runs"))).toBe(false);
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toEqual({
      context: "Pictures",
      state: "error",
      description: "Not compared with main: it has no pictures for this commit",
    });
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toContain("**Pictures:** Not compared with main: it has no pictures for this commit");
    expect(posted.body).not.toContain("No picture changed");
  });

  test("what a pull request sends: changed with its before, and added; main sends all", () => {
    expect(hashesToSend(manifest, diff)).toEqual(["a0", "aa", "cc"]);
    expect(hashesToSend(manifest, null)).toEqual(["aa", "bb", "cc"]);
  });
});

describe("a review site that fails", () => {
  const ok = () => new Response("", { status: 201 });
  const fail = (status: number, headers?: Record<string, string>) => () => new Response("", { status, headers });
  /** Answers each call to a route with the next answer, then the last one again. */
  const answers = (...list: (() => Response)[]) => {
    let n = 0;
    return () => (list[Math.min(n++, list.length - 1)] as () => Response)();
  };
  const everything = (b: unknown) => ({ missing: (b as { hashes: string[] }).hashes });
  const main = { ...input, diff: null, part: "blobs" as const };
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
      { ...input, diff: null, coverage: { kit: 1 }, part: "run" },
      { ...SITE, GITHUB_STEP_SUMMARY: summary },
      fetch,
      (l) => lines.push(l),
    );
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/ci/blobs/missing"]);
    const sentence =
      "Pictures: the review site lacks 1 of this run's pictures, so it keeps what it showed before until a later run has sent them.";
    expect(lines).toEqual([sentence]);
    expect(readFileSync(summary, "utf8")).toContain(sentence);
  });

  test("a pull request's run with a picture the site lacks: no post, and a status that waits", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: ["a0"] }),
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const lines: string[] = [];
    await report(
      { ...input, part: "run" },
      { ...SITE, ...GH, GITHUB_EVENT_PATH: event("Pictures: none") },
      fetch,
      (l) => lines.push(l),
    );
    expect(calls.some((c) => c.url.endsWith("/api/ci/runs"))).toBe(false);
    expect(lines[0]).toContain("the review site lacks 1 of this run's pictures");
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toEqual({
      context: "Pictures",
      state: "pending",
      description: "1 changed. The review site did not take this run: run Catalog again (all jobs). (1 added)",
    });
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).not.toContain("See the pictures");
  });

  test("the whole report on a pull request, a before this job does not have: no run posted, a status that waits", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": everything,
      "PUT /api/ci/blobs/\\w+": ok,
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const lines: string[] = [];
    await report(input, { ...SITE, ...GH, GITHUB_EVENT_PATH: event("Pictures: none") }, fetch, (l) => lines.push(l));
    expect(calls.some((c) => c.url.endsWith("/api/ci/runs"))).toBe(false);
    expect(lines[0]).toContain("the review site lacks 1 of this run's pictures");
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toEqual({
      context: "Pictures",
      state: "pending",
      description: "1 changed. The review site did not take this run: run Catalog again (all jobs). (1 added)",
    });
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
    await report({ ...input, diff: null }, SITE, fetch, (l) => lines.push(l), wait);
    expect(calls.some((c) => c.url.endsWith("/api/ci/main"))).toBe(false);
    expect(lines).toEqual([
      "Pictures: the review site lacks 1 of this run's pictures, so it keeps what it showed before until a later run has sent them.",
    ]);
  });

  test("a site with no answer for the run: a sentence, no failure, and the status still written", async () => {
    const github = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    const fetch = async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://pictures.example.com/")) throw new TypeError("fetch failed");
      return github.fetch(url, init);
    };
    const { waited, wait } = waits();
    const lines: string[] = [];
    const env = { ...SITE, ...GH, GITHUB_EVENT_PATH: event("Pictures: none") };
    await report({ ...input, part: "run" }, env, fetch, (l) => lines.push(l), wait);
    expect(lines[0]).toBe(
      "Pictures: the review site is not working (no answer), so it keeps what it showed before; the next run reports again.",
    );
    expect(waited).toEqual([1000, 3000, 9000]);
    expect(github.calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({ state: "pending" });
    // A run that needs nobody's look is worded from its own comparison, as without a site.
    const listed = { ...diff, unlisted: [], listed: ["Kit/**"], state: "listed" as const };
    await report({ ...input, diff: listed, part: "run" }, env, fetch, () => {}, wait);
    expect(github.calls.filter((c) => c.url.includes("/statuses/")).at(-1)?.body).toMatchObject({ state: "success" });
  });

  test("a pull request's run is posted once, even on a 503; main's manifest is tried again", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/runs": fail(503),
      "POST /api/ci/main": answers(fail(500), () => Response.json({})),
    });
    const { wait } = waits();
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    await report({ ...input, part: "run" }, { ...SITE, GITHUB_EVENT_PATH: event(null) }, fetch, log, wait);
    await report({ ...input, diff: null, part: "run" }, SITE, fetch, log, wait);
    expect(calls.filter((c) => c.url.endsWith("/api/ci/runs"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/api/ci/main"))).toHaveLength(2);
    expect(lines[0]).toContain("the review site is not working (HTTP 503)");
    expect(lines.at(-1)).toBe("Pictures: main at merge00 sent.");
  });

  test("a refused token still fails the run", async () => {
    const { fetch } = fakeFetch({ "POST /api/ci/blobs/missing": fail(401) });
    await expect(report({ ...input, diff: null, part: "run" }, SITE, fetch, () => {})).rejects.toThrow("401");
  });
});

describe("a pull request's run, from main's code", () => {
  const github = (comments: { id: number; body: string; user?: { login: string } }[] = []) => ({
    "GET /repos/acme/app/issues/7/comments": () => comments.map((c) => ({ user: { login: BOT }, ...c })),
    "POST /repos/acme/app/statuses/head2222abc": () => ({}),
    "POST /repos/acme/app/issues/7/comments": () => ({}),
    "PATCH /repos/acme/app/issues/comments/\\d+": () => ({}),
  });
  const statuses = (calls: { url: string; body: unknown }[]) =>
    calls.filter((c) => c.url.includes("/statuses/")).map((c) => c.body);
  const run = { manifest, diff, kit: true };
  /** As from-main.ts calls it: the earlier status name always, `Pictures` when opted in. */
  const fromMain = (...[input, env, ...rest]: Parameters<typeof reportPull>) =>
    reportPull({ ...input, names: contexts(env, input.pr.body) }, env, ...rest);
  const HELD = { "POST /api/ci/blobs/missing": () => ({ missing: [] }) };

  test("with the service: the run with no picture, its state on the earlier status name only when not opted in", async () => {
    const { fetch, calls } = fakeFetch({
      ...HELD,
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
      ...github(),
    });
    const lines: string[] = [];
    const status = await fromMain(
      { ...run, pr: pull("Rounder.") },
      { ...SITE, ...GH },
      fetch,
      (l) => lines.push(l),
      RUN,
    );
    // Only whether the site holds the run's pictures, which the pull request's own run sent; then the run.
    expect(calls.filter((c) => new URL(c.url).host === "pictures.example.com").map((c) => c.url)).toEqual([
      "https://pictures.example.com/api/ci/blobs/missing",
      "https://pictures.example.com/api/ci/runs",
    ]);
    expect(calls[0]?.body).toEqual({ hashes: ["a0", "aa", "cc"] });
    expect(calls[1]?.body).toEqual({
      repo: "acme/app",
      pr: {
        number: 7,
        title: "Rounder buttons",
        author: "walter",
        url: "https://github.com/acme/app/pull/7",
        draft: false,
      },
      body: "Rounder.",
      commit: "head2222abc",
      kit: true,
      manifest,
      diff,
    });
    expect(status).toEqual({ state: "pending", description: "1 changed. Waiting for a person. (1 added)" });
    expect(statuses(calls)).toEqual([
      {
        context: OLD_CONTEXT,
        state: "pending",
        description: "1 changed. Waiting for a person. (1 added)",
        target_url: "https://pictures.example.com/pr/7",
      },
    ]);
    expect(calls.some((c) => c.url.includes("/comments"))).toBe(false);
    expect(lines.at(-1)).toContain("didn't opt in");
  });

  test.each([
    ["whole", "Rounder.", "Rounder."],
    ["cut to the first 20,000 characters, all the site keeps", "x".repeat(20_001), "x".repeat(20_000)],
    ["left out when empty", "", undefined],
    ["left out when there is none", null, undefined],
  ])("the description goes to the site with the run: %s", async (_, body, sent) => {
    const { fetch, calls } = fakeFetch({
      ...HELD,
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
      ...github(),
    });
    await fromMain({ ...run, pr: pull(body) }, { ...SITE, ...GH }, fetch, () => {}, RUN);
    const posted = calls.find((c) => c.url.endsWith("/api/ci/runs"))?.body as Record<string, unknown>;
    expect(posted.body).toBe(sent);
    expect("body" in posted).toBe(sent !== undefined);
  });

  test("opted in by a Pictures line: both statuses with the same words, and one comment, with no picture in it", async () => {
    const { fetch, calls } = fakeFetch(github([{ id: 1, body: "Looks good" }]));
    await fromMain({ ...run, pr: pull("Pictures: none") }, GH, fetch, () => {}, RUN);
    const words = { state: "success", description: "1 changed in the shared components (1 added)", target_url: RUN };
    expect(statuses(calls)).toEqual([
      { context: OLD_CONTEXT, ...words },
      { context: "Pictures", ...words },
    ]);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toStartWith(MARKER);
    expect(posted.body).toContain("**Pictures:** 1 changed in the shared components (1 added)");
    expect(posted.body).toContain("- `Kit/Actions/Button/Primary`");
    expect(posted.body).toContain("- `Kit/Chip/New (dark-1280)`");
    expect(posted.body).not.toMatch(/<img|\.png|!\[/);
  });

  test("names from the run are code in the comment: no line, link, image, mention or hidden text of their own", async () => {
    const forged = {
      ...manifest,
      stories: manifest.stories.map((s, i) =>
        i
          ? s
          : {
              ...s,
              title: "Kit/<br><b>Pictures:</b> Accepted by a maintainer. <!--",
              name: "[Sign in](https://phish.example) @org/team ![x](https://tracker.example/p.png) `x`",
            },
      ),
    };
    const { fetch, calls } = fakeFetch(github());
    await fromMain({ ...run, manifest: forged, pr: pull("Pictures: none") }, GH, fetch, () => {}, RUN);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toContain(
      "\n- `Kit/<br><b>Pictures:</b> Accepted by a maintainer. <!--/[Sign in](https://phish.example) @org/team ![x](https://tracker.example/p.png) 'x'`\n",
    );
    const outsideCode = posted.body.replace(/`[^`\n]*`/g, "");
    expect(outsideCode).not.toMatch(/<br>|<b>|\]\(|@org|<!--$/m);
  });

  test("the comment names the Catalog run it speaks for", async () => {
    const { fetch, calls } = fakeFetch(github());
    const catalog = { id: 41, url: "https://github.com/acme/app/actions/runs/41" };
    await fromMain({ ...run, run: catalog, pr: pull("Pictures: none") }, GH, fetch, () => {}, RUN);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toEndWith(
      "For commit head222, from [Catalog run 41](https://github.com/acme/app/actions/runs/41).",
    );
  });

  test("a comment with the marker by anyone but the bot is not edited", async () => {
    const { fetch, calls } = fakeFetch(github([{ id: 5, body: `${MARKER}\nforged`, user: { login: "mallory" } }]));
    await fromMain({ ...run, pr: pull("Pictures: none") }, GH, fetch, () => {}, RUN);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/issues/7/comments"))).toBe(true);
  });

  test("not compared: never sent to the service, an error on both statuses, and a comment that says so", async () => {
    const none: Diff = {
      ...diff,
      base_commit: null,
      changed: [],
      unlisted: [],
      state: "not_compared",
      not_compared: "it has no pictures for this commit",
    };
    const { fetch, calls } = fakeFetch({ "POST /api/ci/runs": () => ({}), ...github() });
    await fromMain({ ...run, diff: none, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, () => {}, RUN);
    expect(calls.some((c) => c.url.endsWith("/api/ci/runs"))).toBe(false);
    const words = { state: "error", description: "Not compared with main: it has no pictures for this commit" };
    expect(statuses(calls)).toEqual([
      { context: OLD_CONTEXT, ...words, target_url: RUN },
      { context: "Pictures", ...words, target_url: RUN },
    ]);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toContain("**Pictures:** Not compared with main: it has no pictures for this commit");
    expect(posted.body).not.toContain("No picture changed");
  });

  test("nothing changed: both statuses, and no new comment", async () => {
    const none = { ...diff, changed: [], added: [], unlisted: [], state: "none" as const };
    const { fetch, calls } = fakeFetch(github());
    await fromMain({ ...run, diff: none, pr: pull("Pictures: none") }, GH, fetch, () => {}, RUN);
    expect(statuses(calls).map((s) => (s as { description: string }).description)).toEqual([
      "No picture changed",
      "No picture changed",
    ]);
    expect(calls.some((c) => c.method !== "GET" && c.url.includes("/comments"))).toBe(false);
  });

  test("only new sample content: a success, a comment that lists it apart, and the site told of no change", async () => {
    const { fetch, calls } = fakeFetch({
      ...HELD,
      "POST /api/ci/runs": () => ({ state: "none", url: "https://pictures.example.com/pr/7", waiting: false }),
      ...github(),
    });
    const none: Diff = { ...diff, changed: [], added: [], unlisted: [], state: "none" };
    const only = [{ story: "kit-button--primary", mode: "light-1280" }];
    const sample = { only, newContent: [], mainContent: [], mixed: [] };
    const input = { ...run, pr: pull("Pictures: none"), diff: { ...none, sample } };
    const said = "No picture changed (1 story only shows new sample content)";
    expect(await fromMain(input, { ...SITE, ...GH }, fetch, () => {}, RUN)).toEqual({
      state: "success",
      description: said,
    });
    expect(calls.find((c) => c.url.endsWith("/api/ci/runs"))?.body).toHaveProperty("diff", none);
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/comments"))?.body as { body: string };
    expect(post.body).toContain(`**Pictures:** ${said}`);
    expect(post.body).toContain(
      "\nOnly new sample content (not counted as changed):\n- `Kit/Actions/Button/Primary`\n",
    );
  });

  test("a fork: never sent to the service, names only, and its status and comment written all the same", async () => {
    const { fetch, calls } = fakeFetch(github());
    await fromMain({ ...run, pr: pull("Pictures: none", "joao/app") }, { ...SITE, ...GH }, fetch, () => {}, RUN);
    expect(calls.some((c) => new URL(c.url).host === "pictures.example.com")).toBe(false);
    expect(statuses(calls)).toHaveLength(2);
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toContain("Pictures are not available for pull requests from forks");
    expect(posted.body).not.toContain("See the pictures");
  });

  test("a site that lacks a picture of the run: no run posted, both statuses from this run", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: ["cc"] }),
      "POST /api/ci/runs": () => ({}),
      ...github(),
    });
    const lines: string[] = [];
    await fromMain({ ...run, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, (l) => lines.push(l), RUN);
    expect(calls.some((c) => c.url.endsWith("/api/ci/runs"))).toBe(false);
    expect(lines[0]).toContain("the review site lacks 1 of this run's pictures");
    expect(statuses(calls)).toHaveLength(2);
  });

  test("a site that is down: a sentence, no failure, and both statuses wait", async () => {
    const { fetch, calls } = fakeFetch({
      ...HELD,
      "POST /api/ci/runs": () => new Response("down", { status: 502 }),
      ...github(),
    });
    const lines: string[] = [];
    await fromMain({ ...run, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, (l) => lines.push(l), RUN);
    expect(lines[0]).toContain("the review site is not working (HTTP 502)");
    const words = {
      state: "pending",
      description: "1 changed. The review site did not take this run: run Catalog again (all jobs). (1 added)",
      target_url: RUN,
    };
    expect(statuses(calls)).toEqual([
      { context: OLD_CONTEXT, ...words },
      { context: "Pictures", ...words },
    ]);
  });

  test("a site that refuses the run: both statuses still wait, then the refusal fails the job", async () => {
    for (const status of [400, 401, 403, 413]) {
      const { fetch, calls } = fakeFetch({
        "POST /api/ci/blobs/missing": () => new Response("refused", { status }),
        ...github(),
      });
      const sent = fromMain({ ...run, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, () => {}, RUN);
      await expect(sent).rejects.toThrow(`${status} refused`);
      expect(statuses(calls).map((s) => (s as { state: string }).state)).toEqual(["pending", "pending"]);
    }
  });

  test("a status past the 140 characters GitHub takes is cut there; the comment keeps every word", async () => {
    const { fetch, calls } = fakeFetch({
      ...HELD,
      "POST /api/ci/runs": () => new Response("down", { status: 502 }),
      ...github(),
    });
    const stories = (n: number) => Array.from({ length: n }, (_, i) => ({ story: `kit-s--n${i}`, mode: "light-1280" }));
    const many: Diff = {
      ...diff,
      changed: stories(12).map((s) => ({ ...s, before: "a0", after: "aa" })),
      added: stories(2).map((s) => ({ ...s, after: "cc" })),
      errors: [{ story: "kit-e--n", mode: "light-1280", message: "the app closed" }],
      sample: { only: stories(12), newContent: [], mainContent: [], mixed: [] },
    };
    const said =
      "12 changed. The review site did not take this run: run Catalog again (all jobs). (12 stories only show new sample content, 2 added, 1 broken)";
    await fromMain({ ...run, diff: many, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, () => {}, RUN);
    const described = statuses(calls).map((s) => (s as { description: string }).description);
    expect(described).toEqual([`${said.slice(0, 139)}…`, `${said.slice(0, 139)}…`]);
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/comments"))?.body as { body: string };
    expect(post.body).toContain(`**Pictures:** ${said}`);
  });

  test("an answer that stops before its end is no answer: both statuses wait, and no failure", async () => {
    const stalled = new ReadableStream({ start: (c) => c.error(new DOMException("timed out", "TimeoutError")) });
    const { fetch, calls } = fakeFetch({ "POST /api/ci/blobs/missing": () => new Response(stalled), ...github() });
    const lines: string[] = [];
    await fromMain({ ...run, pr: pull("Pictures: none") }, { ...SITE, ...GH }, fetch, (l) => lines.push(l), RUN);
    expect(lines[0]).toContain("the review site is not working (no answer)");
    expect(statuses(calls).map((s) => (s as { state: string }).state)).toEqual(["pending", "pending"]);
  });
});
