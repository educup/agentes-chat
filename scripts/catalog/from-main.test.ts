import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CATALOG,
  type CatalogRun,
  checkedManifest,
  dryFetch,
  filesOf,
  type MainPictures,
  mergeParent,
  notCompared,
  pullsOfRun,
  readManifest,
  reportOne,
  runsOfPull,
  targetOf,
  touchesKit,
  whatToReport,
} from "./from-main";
import { github, HttpError, type PullRequest } from "./report";

const dir = mkdtempSync(join(tmpdir(), "catalog-from-main-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HEAD = "a".repeat(40);
const run: CatalogRun = {
  id: 1,
  run_attempt: 1,
  conclusion: "success",
  event: "pull_request",
  path: CATALOG,
  head_sha: HEAD,
  head_branch: "feat/rounder",
  head_repository: { full_name: "walter/app", owner: { login: "walter" } },
};
const pull = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({
  number,
  state: "open",
  title: "Rounder buttons",
  body: null,
  html_url: `https://github.com/acme/app/pull/${number}`,
  user: { login: "walter" },
  head: { sha: HEAD, repo: { full_name: "walter/app" } },
  base: { ref: "main", repo: { full_name: "acme/app" } },
  ...over,
});

describe("which pull requests a run belongs to", () => {
  test("open, same head commit, from the run's repository, into this one's main", () => {
    const pulls = [
      pull(1),
      pull(2, { state: "closed" }),
      pull(3, { head: { sha: "b".repeat(40), repo: { full_name: "walter/app" } } }),
      pull(4, { head: { sha: HEAD, repo: { full_name: "joao/app" } } }),
      pull(5, { base: { ref: "main", repo: { full_name: "other/app" } } }),
      pull(6, { head: { sha: HEAD, repo: null } }),
      pull(7),
      pull(8, { base: { ref: "release", repo: { full_name: "acme/app" } } }),
    ];
    expect(pullsOfRun(run, pulls, "acme/app", "main").map((p) => p.number)).toEqual([1, 7]);
  });

  test("a run whose repository is gone belongs to none", () => {
    expect(pullsOfRun({ ...run, head_repository: null }, [pull(1)], "acme/app", "main")).toEqual([]);
  });

  test("a run of another workflow named Catalog belongs to none", () => {
    expect(pullsOfRun({ ...run, path: ".github/workflows/x.yml" }, [pull(1)], "acme/app", "main")).toEqual([]);
  });
});

describe("the runs a result may come from", () => {
  test("catalog.yml's, of this head commit, from this pull request's repository, not cancelled, newest first", () => {
    const runs = [
      { ...run, id: 1, head_repository: { full_name: "joao/app", owner: { login: "joao" } } },
      { ...run, id: 2, path: ".github/workflows/x.yml" },
      { ...run, id: 3, head_sha: "b".repeat(40) },
      { ...run, id: 4 },
      { ...run, id: 5, head_repository: null },
      { ...run, id: 6 },
      { ...run, id: 7, conclusion: "cancelled" },
    ];
    expect(runsOfPull(runs, pull(1)).map((r) => r.id)).toEqual([6, 4]);
    expect(runsOfPull(runs, pull(1, { head: { sha: HEAD, repo: null } }))).toEqual([]);
  });
});

/** A fake API: answers the paths it knows, throws for any other, and remembers what was asked. */
function api(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const get = async (path: string) => {
    asked.push(path);
    if (!(path in answers)) throw new Error(`404 ${path}`);
    return answers[path];
  };
  return { get, asked };
}

describe("the kit flag", () => {
  test.each([
    [["apps/web/src/App.tsx"], false],
    [["packages/ui/stories/Button.stories.tsx", "packages/ui/package.json"], false],
    [["apps/web/a.ts", "packages/ui/src/Button.tsx"], true],
    [["packages/tokens/colors.json"], true],
    [["xpackages/ui/src/a.ts"], false],
    [[], false],
  ])("%p", (paths, want) => {
    expect(touchesKit(paths)).toBe(want);
  });
});

describe("the pull request's files", () => {
  const files = (n: number, at = "apps/web/src") =>
    Array.from({ length: n }, (_, i) => ({ filename: `${at}/${i}.ts` }));
  const page = (n: number) => `/repos/acme/app/pulls/7/files?per_page=100&page=${n}`;

  test("a full page asks for the next, where a rename out of the kit is found", async () => {
    const { get, asked } = api({
      [page(1)]: files(100),
      [page(2)]: [{ filename: "apps/web/src/Moved.tsx", previous_filename: "packages/ui/src/Moved.tsx" }],
    });
    const paths = await filesOf(get, "acme/app", 7);
    expect(paths).toHaveLength(102);
    expect(touchesKit(paths ?? [])).toBe(true);
    expect(asked).toEqual([page(1), page(2)]);
  });

  test("a short page is the last", async () => {
    const { get, asked } = api({ [page(1)]: files(3) });
    expect(await filesOf(get, "acme/app", 7)).toEqual(files(3).map((f) => f.filename));
    expect(asked).toEqual([page(1)]);
  });

  test("none when there are more than the API lists", async () => {
    const { get, asked } = api(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [page(i + 1), files(100)])));
    expect(await filesOf(get, "acme/app", 7)).toBeNull();
    expect(asked).toHaveLength(30);
  });
});

describe("the commit main's pictures are compared with", () => {
  const parents = (...shas: string[]) => ({ parents: shas.map((sha) => ({ sha })) });
  test("the first parent of the test merge of this head", () => {
    expect(mergeParent(parents("m".repeat(40), HEAD), HEAD)).toBe("m".repeat(40));
  });
  test.each([
    ["no commit", null],
    ["not a merge", parents(HEAD)],
    ["a merge of another head", parents("m".repeat(40), "b".repeat(40))],
    ["three parents", parents("m".repeat(40), HEAD, "c".repeat(40))],
  ])("none for %s", (_, commit) => {
    expect(mergeParent(commit, HEAD)).toBeNull();
  });

  const MERGE = "e".repeat(40);
  const PARENT = "m".repeat(40);
  const START = "s".repeat(40);
  const atStart = {
    [`/repos/acme/app/compare/main...${HEAD}`]: { status: "diverged", merge_base_commit: { sha: START } },
  };

  test("the test merge's first parent when main is at it or past it", async () => {
    for (const status of ["ahead", "identical"]) {
      const { get } = api({
        [`/repos/acme/app/commits/${MERGE}`]: parents(PARENT, HEAD),
        [`/repos/acme/app/compare/${PARENT}...main`]: { status },
        ...atStart,
      });
      expect(await targetOf(get, "acme/app", MERGE, pull(1))).toBe(PARENT);
    }
  });

  test("none when the test merge's parent is not on main: pictured against another base", async () => {
    for (const status of ["behind", "diverged"]) {
      const { get } = api({
        [`/repos/acme/app/commits/${MERGE}`]: parents(PARENT, HEAD),
        [`/repos/acme/app/compare/${PARENT}...main`]: { status },
        ...atStart,
      });
      expect(await targetOf(get, "acme/app", MERGE, pull(1))).toBeNull();
    }
  });

  test("the merge base when the manifest names no test merge of this head", async () => {
    const { get } = api({ [`/repos/acme/app/commits/${MERGE}`]: parents(HEAD), ...atStart });
    expect(await targetOf(get, "acme/app", MERGE, pull(1))).toBe(START);
  });

  const failing = (status: number) => async (path: string) => {
    if (path in atStart) return atStart[path];
    throw new HttpError(status, `GET ${path}: ${status}`);
  };
  test.each([404, 422])("none for a commit GitHub doesn't know (%d)", async (status) => {
    expect(await targetOf(failing(status), "acme/app", MERGE, pull(1))).toBeNull();
  });
  test.each([403, 500])("any other failure to read the commit fails (%d)", async (status) => {
    await expect(targetOf(failing(status), "acme/app", MERGE, pull(1))).rejects.toThrow(`: ${status}`);
  });
});

describe("what an event asks to report", () => {
  const repository = { default_branch: "main" };
  const pulls = `/repos/acme/app/pulls?state=open&head=${encodeURIComponent("walter:feat/rounder")}&per_page=100`;
  const artifacts = (id: number) => `/repos/acme/app/actions/runs/${id}/artifacts?name=picture-manifest`;
  const runs = `/repos/acme/app/actions/workflows/catalog.yml/runs?head_sha=${HEAD}&event=pull_request&status=completed&per_page=20`;
  const none = async () => {
    throw new Error("not asked for");
  };

  test("a Catalog run: its pull requests and its manifest, the last attempt's", async () => {
    const { get, asked } = api({
      [pulls]: [pull(7), pull(8, { state: "closed" })],
      [runs]: { workflow_runs: [run] },
      [artifacts(1)]: {
        artifacts: [
          { id: 52, expired: true },
          { id: 50, expired: false },
          { id: 51, expired: false },
        ],
      },
    });
    const found = await whatToReport("workflow_run", { repository, workflow_run: run }, get, none, "acme/app");
    expect(found).toEqual({ pulls: [pull(7)], run: 1, artifact: 51 });
    expect(asked).toEqual([pulls, runs, artifacts(1)]);
  });

  test("an older run re-run late reports the newer run of its commit", async () => {
    const older = { ...run, id: 1, run_attempt: 2 };
    const newer = { ...run, id: 2, run_attempt: 1 };
    const { get, asked } = api({
      [pulls]: [pull(7)],
      [runs]: { workflow_runs: [older, newer] },
      [artifacts(2)]: { artifacts: [{ id: 60, expired: false }] },
    });
    const found = await whatToReport("workflow_run", { repository, workflow_run: older }, get, none, "acme/app");
    expect(found).toEqual({ pulls: [pull(7)], run: 2, artifact: 60 });
    expect(asked).toEqual([pulls, runs, artifacts(2)]);
  });

  test("the run that started it counts even when GitHub does not list it as finished yet", async () => {
    const { get } = api({
      [pulls]: [pull(7)],
      [runs]: { workflow_runs: [] },
      [artifacts(1)]: { artifacts: [{ id: 50, expired: false }] },
    });
    const found = await whatToReport("workflow_run", { repository, workflow_run: run }, get, none, "acme/app");
    expect(found).toEqual({ pulls: [pull(7)], run: 1, artifact: 50 });
  });

  test("a newer run that left no list of pictures does not stand in for this one", async () => {
    const newer = { ...run, id: 2, conclusion: "failure" };
    const { get } = api({
      [pulls]: [pull(7)],
      [runs]: { workflow_runs: [run, newer] },
      [artifacts(2)]: { artifacts: [] },
      [artifacts(1)]: { artifacts: [{ id: 50, expired: false }] },
    });
    const found = await whatToReport("workflow_run", { repository, workflow_run: run }, get, none, "acme/app");
    expect(found).toEqual({ pulls: [pull(7)], run: 1, artifact: 50 });
  });

  test.each([
    ["a push's run", { ...run, event: "push" }, "not a run of"],
    ["another workflow named Catalog", { ...run, path: ".github/workflows/x.yml" }, "not a run of"],
  ])("nothing for %s, with no call", async (_, workflow_run, said) => {
    const { get, asked } = api({});
    expect(await whatToReport("workflow_run", { repository, workflow_run }, get, none, "acme/app")).toContain(said);
    expect(asked).toEqual([]);
  });

  test("nothing for a run whose head is no open pull request's, or that left no manifest", async () => {
    const empty = api({ [pulls]: [pull(7, { state: "closed" })] });
    const event = { repository, workflow_run: run };
    expect(await whatToReport("workflow_run", event, empty.get, none, "acme/app")).toContain("No open pull request");
    expect(empty.asked).toEqual([pulls]);
    const bare = api({ [pulls]: [pull(7)], [runs]: { workflow_runs: [run] }, [artifacts(1)]: { artifacts: [] } });
    expect(await whatToReport("workflow_run", event, bare.get, none, "acme/app")).toContain("No finished Catalog run");
  });

  const edit = (from: string, to: string, number = 7) => ({
    repository,
    changes: { body: { from } },
    pull_request: { number, body: to },
  });

  test("an edit of the Pictures line: the pull request read again, and its newest run that kept its manifest", async () => {
    const { get, asked } = api({
      [runs]: {
        workflow_runs: [
          { ...run, id: 3 },
          { ...run, id: 2 },
        ],
      },
      [artifacts(3)]: { artifacts: [] },
      [artifacts(2)]: { artifacts: [{ id: 60, expired: false }] },
    });
    const now = pull(7, { body: "Pictures: Kit/*" });
    const found = await whatToReport(
      "pull_request_target",
      edit("", "Pictures: Kit/*"),
      get,
      async () => now,
      "acme/app",
    );
    expect(found).toEqual({ pulls: [now], run: 2, artifact: 60 });
    expect(asked).toEqual([runs, artifacts(3), artifacts(2)]);
  });

  test("any edit is redone from the pull request as it is now, not from what the event says changed", async () => {
    const { get } = api({
      [runs]: { workflow_runs: [{ ...run, id: 3 }] },
      [artifacts(3)]: { artifacts: [{ id: 61, expired: false }] },
    });
    const now = pull(7, { body: "Typo fixed\nPictures: Kit/*" });
    const found = await whatToReport(
      "pull_request_target",
      edit("Typo", "Typo fixed"),
      get,
      async () => now,
      "acme/app",
    );
    expect(found).toEqual({ pulls: [now], run: 3, artifact: 61 });
  });

  test.each([
    ["closed since", { state: "closed" }],
    ["moved to another base since", { base: { ref: "release", repo: { full_name: "acme/app" } } }],
  ])("nothing for an edit of a pull request %s", async (_, over) => {
    const { get } = api({});
    const said = await whatToReport(
      "pull_request_target",
      edit("", "Pictures: none"),
      get,
      async () => pull(7, over),
      "acme/app",
    );
    expect(said).toContain("Nothing to redo");
  });

  test("nothing for an edit when no finished run kept its manifest", async () => {
    const { get } = api({ [runs]: { workflow_runs: [] } });
    const said = await whatToReport(
      "pull_request_target",
      edit("", "Pictures: none"),
      get,
      async () => pull(7),
      "acme/app",
    );
    expect(said).toContain("No finished Catalog run");
  });

  test("any other event is refused", async () => {
    await expect(whatToReport("pull_request", { repository }, api({}).get, none, "acme/app")).rejects.toThrow(
      "not pull_request",
    );
  });
});

describe("not compared, when main's pictures could not be fetched", () => {
  test.each([
    [
      "Could not ask GitHub for main's pictures: it did not answer (HTTP 502). Re-run this job.",
      "Not compared with main: it did not answer (HTTP 502). Re-run this job",
    ],
    ["", "Not compared with main: main's pictures could not be fetched"],
  ])("%p", (line, description) => {
    expect(notCompared(line)).toEqual({ state: "error", description });
  });
  test("within the 140 characters a status holds", () => {
    const { description } = notCompared(`Could not ask GitHub for main's pictures: ${"x".repeat(300)}`);
    expect(description).toHaveLength(140);
    expect(description).toEndWith("…");
  });
});

describe("a dry run", () => {
  test("reads, and prints what it would write instead of writing it", async () => {
    const sent: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${url}`);
      return new Response('[{"id":1}]');
    };
    const lines: string[] = [];
    const dry = dryFetch(fetch, (l) => lines.push(l));
    expect(await (await dry("https://api.github.com/repos/acme/app/pulls/7")).json()).toEqual([{ id: 1 }]);
    const status = { context: "Pictures", state: "success", description: "No picture changed" };
    await dry("https://api.github.com/repos/acme/app/statuses/abc", { method: "POST", body: JSON.stringify(status) });
    await dry("https://api.github.com/repos/acme/app/issues/comments/4", {
      method: "PATCH",
      body: JSON.stringify({ body: "<!-- pictures -->\n**Pictures:** No picture changed" }),
    });
    expect(sent).toEqual(["GET https://api.github.com/repos/acme/app/pulls/7"]);
    expect(lines).toEqual([
      "Would POST /repos/acme/app/statuses/abc",
      JSON.stringify(status),
      "Would PATCH /repos/acme/app/issues/comments/4",
      "<!-- pictures -->\n**Pictures:** No picture changed",
    ]);
  });
});

const hash = "f".repeat(64);
const good = {
  version: 1,
  commit: "c".repeat(40),
  environment: { chrome: "Chrome/158", os: "linux-x64", fonts: "f1" },
  modes: [{ id: "light-1280", theme: "light", width: 1280, scale: 1, locale: "en" }],
  stories: [
    {
      id: "kit-button--primary",
      title: "Kit/Actions/Button",
      name: "Primary",
      file: "./Button.stories.tsx",
      tags: ["long-text"],
      shots: {
        "light-1280": { hash, width: 10, height: 20 },
        "dark-1280": { hash, width: 10, height: 20, flat: true },
        "light-390": { unstable: true },
        "de-390": { unstable: true, flat: true },
        "dark-390": { error: "Boom\n\tat story" },
      },
    },
  ],
};

describe("the manifest's shape", () => {
  test("a good one reads back as it is", () => {
    expect(checkedManifest(structuredClone(good))).toEqual(good as never);
  });

  test("fields compare.ts does not know are dropped", () => {
    const m = structuredClone(good) as Record<string, unknown> & typeof good;
    m.extra = "x";
    (m.stories[0] as Record<string, unknown>).run = "rm -rf /";
    (m.stories[0]?.shots["light-1280"] as Record<string, unknown>).note = "x";
    expect(checkedManifest(m)).toEqual(good as never);
  });

  const [story] = good.stories;
  const withStory = (over: Record<string, unknown>) => ({ ...good, stories: [{ ...story, ...over }] });
  const withShot = (over: Record<string, unknown>) =>
    withStory({ shots: { "light-1280": { hash, width: 10, height: 20, ...over } } });
  test.each([
    ["not an object", []],
    ["another version", { ...good, version: 2 }],
    ["a commit that is no sha", { ...good, commit: "HEAD" }],
    ["a hash that is no sha-256", withShot({ hash: "aa" })],
    ["a size that is no integer", withShot({ width: 1.5 })],
    ["a theme of its own", { ...good, modes: [{ ...good.modes[0], theme: "sepia" }] }],
    ["a title too long", withStory({ title: "x".repeat(501) })],
    ["a title of two lines", withStory({ title: "X\n::error::forged" })],
    ["a name with a carriage return", withStory({ name: "X\rAgrees" })],
    ["a mode with a line break", withStory({ shots: { "m\n## Pictures": { hash, width: 1, height: 1 } } })],
    ["an error with a carriage return", withStory({ shots: { m: { error: "boom\r## Pictures" } } })],
    ["an environment with a line break", { ...good, environment: { ...good.environment, os: "linux\nx" } }],
    ["tags that are no list", withStory({ tags: "a" })],
    ["too many stories", { ...good, stories: Array(50_001).fill(story) }],
    ["a shot that is nothing", withStory({ shots: { "de-390": 3 } })],
  ])("throws for %s", (_, manifest) => {
    expect(() => checkedManifest(manifest)).toThrow("The run's manifest");
  });
});

describe("reading the manifest from the artifact's zip", () => {
  const zipOf = (name: string, files: Record<string, string>) => {
    const from = join(dir, `${name}-files`);
    mkdirSync(from);
    for (const [file, body] of Object.entries(files)) writeFileSync(join(from, file), body);
    const zip = join(dir, `${name}.zip`);
    expect(spawnSync("zip", ["-q", zip, ...Object.keys(files)], { cwd: from }).status).toBe(0);
    return zip;
  };
  test("only manifest.json, or the one entry asked for, within the limit", () => {
    const zip = zipOf("good", { "manifest.json": '{"a":1}', "main-app.json": '{"b":2}', "summary.md": "x" });
    expect(readManifest(zip)).toEqual({ a: 1 });
    expect(readManifest(zip, 50, "main-app.json")).toEqual({ b: 2 });
    expect(() => readManifest(zip, 50, "main-data.json")).toThrow("main-data.json is not in the zip");
  });
  test("refuses an entry over the limit", () => {
    expect(() => readManifest(zipOf("big", { "manifest.json": `"${"x".repeat(100)}"` }), 50)).toThrow("more than 50");
  });
  test("refuses a zip with no manifest", () => {
    expect(() => readManifest(zipOf("none", { "diff.json": "{}" }))).toThrow("not in the zip");
  });
});

describe("one pull request's result", () => {
  const MERGE = "e".repeat(40);
  const PARENT = "d".repeat(40);
  const own = { sha: HEAD, repo: { full_name: "acme/app" } };
  const head = { ...checkedManifest(structuredClone(good)), commit: MERGE };
  const answers = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    "GET /repos/acme/app/pulls/7/files?per_page=100&page=1": [],
    [`GET /repos/acme/app/commits/${MERGE}`]: { parents: [{ sha: PARENT }, { sha: HEAD }] },
    [`GET /repos/acme/app/compare/${PARENT}...main`]: { status: "ahead" },
    "GET /repos/acme/app/pulls/7": pull(7, { head: own }),
    "GET /repos/acme/app/issues/7/comments?per_page=100&page=1": [],
    "POST /repos/acme/app/issues/7/comments": {},
    [`POST /repos/acme/app/statuses/${HEAD}`]: {},
    ...over,
  });
  /** GitHub faked through report.ts's own client: what was sent, by method and path, with its body. */
  function setup(known: Record<string, unknown>, main: MainPictures | string) {
    const sent: { call: string; body: Record<string, string> | null }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      const { pathname, search } = new URL(url);
      const call = `${init?.method ?? "GET"} ${pathname}${search}`;
      sent.push({ call, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      if (!(call in known)) return new Response(`no ${call}`, { status: 404 });
      return Response.json(known[call]);
    };
    const env = { GITHUB_TOKEN: "test-token-not-real" };
    const asked: string[] = [];
    const mainAt = async (target: string) => {
      asked.push(target);
      return main;
    };
    const io = {
      gh: github(fetch, env),
      mainAt,
      env,
      fetch,
      run: { id: 9, url: "https://example.com/runs/9" },
      link: "",
    };
    const statuses = () =>
      sent.filter((s) => s.call.startsWith("POST /repos/acme/app/statuses/")).map((s) => s.body ?? {});
    return { io, sent, asked, statuses };
  }
  const steady: MainPictures = { base: { ...head, commit: PARENT }, seen: [], runs: "5" };

  test("main's pictures that could not be fetched: an error on both statuses, and the job fails", async () => {
    const { io, statuses } = setup(answers(), "Could not ask GitHub for main's pictures: API rate limit exceeded.");
    await expect(reportOne(pull(7, { head: own, body: "Pictures: none" }), head, io)).rejects.toThrow(
      "Not compared with main: API rate limit exceeded",
    );
    expect(statuses().map((s) => [s.context, s.state])).toEqual([
      ["Pictures (from main)", "error"],
      ["Pictures", "error"],
    ]);
  });

  test("no pictures of main for its commit: not compared on both statuses, never No picture changed", async () => {
    const { io, statuses, asked } = setup(answers(), { base: null, seen: [], runs: "none" });
    const done = await reportOne(pull(7, { head: own, body: "Pictures: none" }), head, io);
    expect(asked).toEqual([PARENT]);
    expect(done?.diff.state).toBe("not_compared");
    expect(statuses().map((s) => [s.context, s.state, s.description])).toEqual([
      ["Pictures (from main)", "error", "Not compared with main: it has no pictures for this commit"],
      ["Pictures", "error", "Not compared with main: it has no pictures for this commit"],
    ]);
  });

  test("an author who did not opt in: only Pictures (from main), and no comment", async () => {
    const { io, sent, statuses } = setup(answers(), steady);
    await reportOne(pull(7, { head: own }), head, io);
    expect(statuses().map((s) => [s.context, s.state, s.description])).toEqual([
      ["Pictures (from main)", "success", "No picture changed (1 broken)"],
    ]);
    expect(sent.some((s) => s.call.includes("/comments"))).toBe(false);
  });

  const look = (light: string) => ({
    ...head,
    stories: head.stories.map((s) => ({
      ...s,
      shots: { "light-1280": { hash: light.repeat(64), width: 10, height: 20 } },
    })),
  });
  const drawn: MainPictures = { base: { ...look("1"), commit: PARENT }, seen: [], runs: "5" };
  const DATA = "packages/ui/stories/Button.stories.tsx";
  const KIT = "packages/ui/src/components/Button.tsx";
  const ONLY = "No picture changed (1 story only shows new sample content)";
  test.each([
    ["sample data", [DATA], ONLY],
    ["sample data and the kit", [DATA, KIT], ONLY],
    ["no sample data", [KIT], "1 changed in the shared components"],
    ["the list of sample data", [DATA, "scripts/catalog/sample-data.ts"], "1 changed that the author did not list"],
    ["more files than the API lists", Array(100).fill(DATA), "1 changed in the shared components"],
  ])(
    "a run that says both apps draw both contents alike, of a pull request that changes %s",
    async (_, paths, said) => {
      const files = paths.map((filename) => ({ filename }));
      const pages = Array.from(
        { length: 30 },
        (_, i) => `GET /repos/acme/app/pulls/7/files?per_page=100&page=${i + 1}`,
      );
      const { io, statuses } = setup(answers(Object.fromEntries(pages.map((page) => [page, files]))), drawn);
      await reportOne(pull(7, { head: own }), look("2"), {
        ...io,
        swapped: { mainApp: look("2"), mainData: look("1") },
      });
      expect(statuses().map((s) => s.description)).toEqual([said]);
    },
  );

  test("a run whose pull request's app draws main's sample content otherwise: that take is the after, main's content on both sides", async () => {
    const { io, statuses } = setup(
      answers({ "GET /repos/acme/app/pulls/7/files?per_page=100&page=1": [{ filename: DATA }] }),
      drawn,
    );
    const done = await reportOne(pull(7, { head: own }), look("2"), {
      ...io,
      swapped: { mainApp: look("2"), mainData: look("3") },
    });
    expect(done?.diff.changed.map((c) => [c.before, c.after])).toEqual([["1".repeat(64), "3".repeat(64)]]);
    expect(statuses().map((s) => s.description)).toEqual(["1 changed that the author did not list"]);
    expect(done?.text).toContain(
      "In 1 of these, the picture after is this pull request's app with main's sample content, because the new content does not show what the app changed.",
    );
  });

  test("a run pictured against another base: not compared, and main's pictures are not fetched", async () => {
    const { io, statuses, asked } = setup(
      answers({ [`GET /repos/acme/app/compare/${PARENT}...main`]: { status: "diverged" } }),
      steady,
    );
    const done = await reportOne(pull(7, { head: own, body: "Pictures: none" }), head, io);
    expect(asked).toEqual([]);
    expect(done?.text).toContain("another base");
    expect(statuses().map((s) => [s.context, s.state, s.description])).toEqual([
      ["Pictures (from main)", "error", "Not compared with main: pictured against another base. Push a commit"],
      ["Pictures", "error", "Not compared with main: pictured against another base. Push a commit"],
    ]);
  });

  test("the run's titles and environment are inline code in the job summary, where no link renders", async () => {
    const link = "[a](https://example.com)";
    const forged = structuredClone(head);
    forged.stories[0].title = `x\`${link}`;
    forged.environment.chrome = link;
    const { io } = setup(answers(), steady);
    const done = await reportOne(pull(7, { head: own, body: "Pictures: none" }), forged, io);
    expect(done?.text).toContain(`\`x'${link}`);
    expect(done?.text).toContain(`\`${link}\``);
    expect(done?.text.replace(/`[^`\n]*`/g, "")).not.toContain("](");
  });

  test("a head that moved meanwhile: nothing written over the newer head's result", async () => {
    const moved = pull(7, { head: { sha: "b".repeat(40), repo: own.repo } });
    const { io, sent } = setup(answers({ "GET /repos/acme/app/pulls/7": moved }), steady);
    expect(await reportOne(pull(7, { head: own, body: "Pictures: none" }), head, io)).toBeNull();
    expect(sent.filter((s) => !s.call.startsWith("GET"))).toEqual([]);
  });

  test("the run goes to the review site with the description as the pull request was read, an edit's own", async () => {
    const { io, sent } = setup(
      answers({
        "POST /api/ci/blobs/missing": { missing: [] },
        "POST /api/ci/runs": { state: "none", url: "https://pictures.example.com/pr/7", waiting: false },
      }),
      steady,
    );
    const env = { ...io.env, PICTURES_URL: "https://pictures.example.com", PICTURES_TOKEN: "test-token-not-real" };
    const body = "- **Button.** Square corners. Round ones now. Pictures: Kit/Actions/Button";
    await reportOne(pull(7, { head: own, body }), head, { ...io, env });
    expect(sent.find((s) => s.call === "POST /api/ci/runs")?.body).toMatchObject({ body });
  });
});

describe("catalog-report.yml", () => {
  test("redoes an edit for the same paths Catalog pictures", async () => {
    const on = async (file: string) =>
      Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../../.github/workflows", file)).text()).on;
    expect((await on("catalog-report.yml")).pull_request_target.paths).toEqual(
      (await on("catalog.yml")).pull_request.paths,
    );
  });
});
