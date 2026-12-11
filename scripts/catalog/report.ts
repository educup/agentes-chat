/**
 * Reports a run's pictures: to the private review service when PICTURES_URL and PICTURES_TOKEN are set (the pictures
 * it lacks, then the run), and on a pull request to GitHub as the commit status `Pictures` and one comment, edited in
 * place, when the author opted in (a `Pictures:` line in the description) or PICTURES_COMMENTS is `on`. Text only on
 * GitHub: no picture ever goes there. A pull request's catalog run is reported by `from-main.ts` with `reportPull`, from
 * main's code; its own run only sends its pictures (`--diff --part blobs`).
 *
 *   bun scripts/catalog/report.ts --manifest <file> [--diff <file> --kit true|false] [--pictures <dir>]...
 *     [--coverage <file>] [--part blobs|run] [--suite web|phone]
 *   bun scripts/catalog/report.ts --part catalog --manifest <file> --catalog <built catalog's folder>
 *
 * With `--diff` it reports a pull request (from GITHUB_EVENT_PATH); without, main's run with every picture and the
 * coverage. Changed pictures never fail it, nor does a service that is down: it keeps what it showed before. `--part`
 * does one half where the run is reported from several jobs: `blobs` sends the pictures the service lacks and nothing
 * else, and fails when one could not be sent; `run` all the rest, no picture. `--part catalog` sends main's built
 * catalog (`packCatalog`) alone: it needs GITHUB_RUN_ID, which tells the service which of two catalogs is newer.
 * `--suite phone` reports the phone app's pictures under their own status (`Phone pictures`) and comment.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Manifest } from "./capture";
import { type Diff, details, hint, inlineCode, onlyContent, storyCount } from "./compare";
import { parseIntent } from "./intent";
import { packCatalog } from "./pack";
import { type Suite, suiteOf, WEB } from "./suites";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export type ServerState = "none" | "listed" | "unlisted" | "waiting" | "accepted" | "sent_back";
export type PullRequest = {
  number: number;
  state: string;
  title: string;
  body: string | null;
  html_url: string;
  draft?: boolean;
  user: { login: string };
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};

const markerOf = (suite: Suite) => `<!-- ${suite.marker} -->`;
export const MARKER = markerOf(WEB);
/** Who writes the comment: every workflow here posts with its own GITHUB_TOKEN. */
export const BOT = "github-actions[bot]";
/** The status for a comparison; the pull request's run and the one from main's code both word it here, so they agree. */
export const statusOfDiff = (diff: Diff, state: Parameters<typeof statusOf>[0] = diff.state) =>
  statusOf(state, storyCount(diff.changed), storyCount(diff.unlisted), diff.not_compared, moreOf(diff));

/**
 * Stories no state counts: added, broken (an app that breaks every screen changes no picture), and those that only show
 * new sample content.
 */
type More = { added?: number; broken?: number; content?: number };
const moreOf = (diff: Diff): More => ({
  added: storyCount(diff.added),
  broken: storyCount(diff.errors),
  ...(diff.sample?.only.length ? { content: storyCount(diff.sample.only) } : {}),
});

/**
 * The commit status for a state, worded as people read it in the pull request's checks. `why` says why a run was not
 * compared.
 */
export function statusOf(
  state: Diff["state"] | ServerState | "not_taken",
  changed: number | null,
  unlisted = 0,
  why = "",
  more: More = {},
): { state: "success" | "pending" | "failure" | "error"; description: string } {
  const n = changed === null ? "" : `${changed} changed. `;
  const extra = [
    onlyContent(more.content ?? 0),
    more.added ? `${more.added} added` : "",
    more.broken ? `${more.broken} broken` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const tail = extra ? ` (${extra})` : "";
  switch (state) {
    case "none":
      return { state: "success", description: `No picture changed${tail}` };
    case "listed":
      return { state: "success", description: `${changed} changed, all listed by the author${tail}` };
    case "unlisted":
      // Advisory: an unlisted change doesn't fail anything yet.
      return { state: "success", description: `${unlisted} changed that the author did not list${tail}` };
    case "needs_person":
      return { state: "success", description: `${changed} changed in the shared components${tail}` };
    case "not_compared":
      return { state: "error", description: `Not compared with main: ${why}` };
    case "waiting":
      return { state: "pending", description: `${n}Waiting for a person.${tail}` };
    // Nobody can look at a run the review site does not have: a success would let it merge unseen.
    case "not_taken":
      return {
        state: "pending",
        description: `${n}The review site did not take this run: run Catalog again (all jobs).${tail}`,
      };
    case "accepted":
      return { state: "success", description: `${n}Accepted by a maintainer.${tail}` };
    case "sent_back":
      return { state: "failure", description: `${n}Sent back with a note.${tail}` };
  }
}

/**
 * A listed name as inline code: titles, modes and errors come from the pull request's run, and as Markdown they could
 * write a line, a link, an image or a mention under the bot's name. No list item but "- and N more" lacks a slash.
 */
export const asCode = (line: string) =>
  line.startsWith("- ") && !/^- and \d+ more$/.test(line) ? `- ${inlineCode(line.slice(2))}` : line;

/** `url` is the pictures' page on the review site; `run` the Catalog run the comment speaks for, with its page. */
export function comment(
  diff: Diff,
  manifest: Manifest,
  { commit, url, fork }: { commit: string; url: string | null; fork: boolean },
  description: string,
  suite: Suite = WEB,
  run?: { id: number; url: string },
) {
  return [
    markerOf(suite),
    `**${suite.heading}:** ${description}`,
    ...(fork
      ? ["", "Pictures are not available for pull requests from forks: names only."]
      : url
        ? ["", `[See the pictures](${url})`]
        : []),
    ...details(diff, manifest).map(asCode),
    ...(diff.changed.length && !diff.listed ? ["", hint(suite.example)] : []),
    "",
    `For commit ${commit.slice(0, 7)}${run ? `, from [Catalog run ${run.id}](${run.url})` : ""}.`,
  ].join("\n");
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call(fetch: Fetch, url: string, init: RequestInit) {
  const r = await fetch(url, init);
  // An answer that stops before its end is no answer, as from a site that never answers.
  const text = await r.text().catch((e) => {
    throw new HttpError(0, `${init.method ?? "GET"} ${url}: no answer (${e})`);
  });
  if (!r.ok) throw new HttpError(r.status, `${init.method ?? "GET"} ${url}: ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export function github(fetch: Fetch, env: Env, suite: Suite = WEB) {
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };
  const req = (method: string, path: string, body?: unknown) =>
    call(fetch, `${api}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  /** The bot's comment: anyone can post the marker, and a comment of theirs must never be edited. */
  const findComment = async (repo: string, pr: number) => {
    for (let page = 1; ; page++) {
      const list = (await req("GET", `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`)) as {
        id: number;
        body: string;
        user: { login: string } | null;
      }[];
      const found = list.find((c) => c.user?.login === BOT && c.body.startsWith(markerOf(suite)));
      if (found || list.length < 100) return found ?? null;
    }
  };
  return {
    get: (path: string) => req("GET", path),
    pull: (repo: string, pr: number) => req("GET", `/repos/${repo}/pulls/${pr}`) as Promise<PullRequest>,
    status: (
      repo: string,
      sha: string,
      s: { state: string; description: string },
      url: string | null,
      context: string = suite.context,
    ) =>
      req("POST", `/repos/${repo}/statuses/${sha}`, {
        context,
        state: s.state,
        // GitHub refuses the whole status when its description passes 140 characters.
        description: s.description.length > 140 ? `${s.description.slice(0, 139)}…` : s.description,
        ...(url ? { target_url: url } : {}),
      }),
    /** Edits the comment, or writes it when `create`. */
    putComment: async (repo: string, pr: number, body: string, create: boolean) => {
      const found = await findComment(repo, pr);
      if (found) return req("PATCH", `/repos/${repo}/issues/comments/${found.id}`, { body });
      if (create) return req("POST", `/repos/${repo}/issues/${pr}/comments`, { body });
      return null;
    },
  };
}

type Wait = (ms: number) => Promise<unknown>;
/** How long before each retry of a call to the review site: four tries in all. */
export const WAITS = [1000, 3000, 9000];

/**
 * Tries again on no answer, 429 and 5xx. A try longer than `limit` ms is no answer, so a site that takes the connection
 * and never answers cannot outlast the job. No answer at the last try is an HttpError with status 0.
 */
function retrying(fetch: Fetch, wait: Wait, waits: number[], limit: number): Fetch {
  return async (url, init) => {
    for (let i = 0; ; i++) {
      const pause = waits[i];
      let r: Response;
      try {
        r = await fetch(url, { ...init, signal: AbortSignal.timeout(limit) });
      } catch (e) {
        if (pause === undefined) throw new HttpError(0, `${init?.method ?? "GET"} ${url}: no answer (${e})`);
        await wait(pause);
        continue;
      }
      if (pause === undefined || (r.status !== 429 && r.status < 500)) return r;
      const after = Number(r.headers.get("retry-after") ?? Number.NaN);
      await wait(after > 0 && after <= 30 ? after * 1000 : pause);
    }
  };
}

export function site(fetch: Fetch, env: Env, wait: Wait = sleep) {
  const base = (env.PICTURES_URL ?? "").replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${env.PICTURES_TOKEN}` };
  const again = retrying(fetch, wait, WAITS, 30_000);
  // The catalog is one body of many megabytes.
  const slow = retrying(fetch, wait, WAITS, 120_000);
  // Every call but a pull request's run is safe to repeat: the site stores a repeated run twice.
  const once = retrying(fetch, wait, [], 30_000);
  const via = (path: string) => (path === "/api/ci/runs" ? once : path.startsWith("/api/ci/catalog/") ? slow : again);
  const json = (method: string, path: string, body?: unknown) =>
    call(via(path), `${base}${path}`, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const bytes = (path: string, body: Uint8Array, type: string) =>
    call(via(path), `${base}${path}`, {
      method: "PUT",
      headers: { ...headers, "content-type": type },
      body: body as BodyInit,
    });
  return { json, bytes };
}

/** Whether the pull request asked for its status and comment. */
const optedIn = (env: Env, body: string | null) => env.PICTURES_COMMENTS === "on" || parseIntent(body) !== null;

/**
 * The status main's code first wrote beside the pull request's own `Pictures`. Some still read it, so it keeps being
 * written with the same words as `Pictures` until they read `Pictures`.
 */
export const OLD_CONTEXT = "Pictures (from main)";

/** The statuses main's code writes a pull request's result to: always the earlier name, and `Pictures` when opted in. */
export const contexts = (env: Env, body: string | null) => [OLD_CONTEXT, ...(optedIn(env, body) ? ["Pictures"] : [])];

const isFork = (pr: PullRequest) => pr.head.repo?.full_name !== pr.base.repo.full_name;

/** The hashes the service should hold: on a pull request what changed and was added, with its before; on main all. */
export function hashesToSend(manifest: Manifest, diff: Diff | null) {
  if (diff)
    return [...new Set([...diff.changed.flatMap((c) => [c.before, c.after]), ...diff.added.map((a) => a.after)])];
  return [
    ...new Set(manifest.stories.flatMap((s) => Object.values(s.shots).flatMap((x) => ("hash" in x ? [x.hash] : [])))),
  ];
}

const missingOf = async (service: ReturnType<typeof site>, hashes: string[]) =>
  ((await service.json("POST", "/api/ci/blobs/missing", { hashes })) as { missing: string[] }).missing;

/** How many of `hashes` the site lacks: a post that relies on one would show a hole on the site. One request. */
export const lacking = async (service: ReturnType<typeof site>, hashes: string[]) =>
  (await missingOf(service, hashes)).length;

/** A site that is down or failing: never a reason to fail a run. A refused token or request still is. */
export const siteDown = (e: unknown): e is HttpError =>
  e instanceof HttpError && (e.status === 0 || e.status === 429 || e.status >= 500);

const why = (e: unknown) => (e instanceof HttpError ? (e.status ? `HTTP ${e.status}` : "no answer") : String(e));

export const lackingLine = (n: number) =>
  `Pictures: the review site lacks ${n} of this run's pictures, so it keeps what it showed before until a later run has sent them.`;
export const downLine = (e: HttpError) =>
  `Pictures: the review site is not working (${why(e)}), so it keeps what it showed before; the next run reports again.`;

/** Pictures that failed all their tries on a site that is down, after which the rest are not tried. */
const GIVE_UP = 3;

/**
 * A picture that cannot be sent is counted in `failed` and the others still go, until GIVE_UP of them found the site
 * down: then the rest count as failed, so a site that refuses every picture costs seconds, not the job's time limit.
 */
async function sendBlobs(service: ReturnType<typeof site>, hashes: string[], dirs: string[]) {
  const queue = await missingOf(service, hashes);
  let sent = 0;
  let absent = 0;
  let failed = 0;
  let downs = 0;
  let reason = "";
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let hash = queue.shift(); hash; hash = queue.shift()) {
        const file = dirs.map((d) => join(d, `${hash}.png`)).find((f) => existsSync(f));
        if (!file) {
          absent++;
          continue;
        }
        try {
          await service.bytes(`/api/ci/blobs/${hash}`, readFileSync(file), "image/png");
          sent++;
        } catch (e) {
          failed++;
          reason ||= why(e);
          if (siteDown(e) && ++downs === GIVE_UP) failed += queue.splice(0).length;
        }
      }
    }),
  );
  return { sent, absent, failed, reason };
}

/** The site requires coverage on main's report; a suite with no catalog (the phone) covers nothing. */
const none = { covered: [], uncovered: [] };
const NO_COVERAGE = { kit: none, routes: none, overlays: none };

export type ReportInput = {
  manifest: Manifest;
  diff: Diff | null;
  kit: boolean;
  pictures: string[];
  coverage: unknown;
  /** The built catalog's folder, for the part `catalog`. */
  catalog: string | null;
  /** One half of the report, or the catalog alone; both halves when absent. */
  part?: "blobs" | "run" | "catalog";
  suite?: Suite;
};

/** The site tells suites apart by this field; the web's runs go without it, as before suites. */
const namedOf = (suite: Suite) => (suite.name === "web" ? {} : { suite: suite.name });

/** A logger whose `say` also writes the job summary, and `down`, which says a site that is down and throws the rest. */
function sayer(env: Env, log: (line: string) => void) {
  const say = (line: string) => {
    log(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `\n${line}\n`);
  };
  const down = (e: unknown) => {
    if (!siteDown(e)) throw e;
    say(downLine(e));
  };
  return { say, down };
}

/**
 * Sends the pictures in `pictures` when given, then whether the site lacks any the post relies on: a post with a
 * picture missing would show a hole on the site.
 */
async function held(
  service: ReturnType<typeof site>,
  hashes: string[],
  pictures: string[] | null,
  say: (line: string) => void,
) {
  const blobs = pictures ? await sendBlobs(service, hashes, pictures) : null;
  const n = blobs ? blobs.failed + blobs.absent : await lacking(service, hashes);
  if (n) say(lackingLine(n));
  return { blobs, held: !n };
}

export async function report(
  input: ReportInput,
  env: Env,
  fetch: Fetch,
  log: (line: string) => void,
  wait: Wait = sleep,
) {
  const suite = input.suite ?? WEB;
  const hasSite = !!(env.PICTURES_URL && env.PICTURES_TOKEN);
  const service = hasSite ? site(fetch, env, wait) : null;
  const { say, down } = sayer(env, log);
  const pictures = input.part === "run" ? null : input.pictures;

  if (input.part === "catalog") {
    if (!input.catalog) throw new Error("--part catalog needs --catalog <built catalog's folder>");
    if (!service) return log("Pictures: PICTURES_URL is not set, so the catalog stays in CI.");
    const { body, list, sha256 } = packCatalog(input.catalog);
    const said = new URLSearchParams({ order: env.GITHUB_RUN_ID ?? "", list: String(list), sha256 });
    const path = `/api/ci/catalog/${input.manifest.commit}?${said}`;
    const { stored } = ((await service.bytes(path, body, "application/octet-stream")) ?? {}) as { stored?: boolean };
    const had = stored === false ? "; the review site already has this run's or a newer one" : "";
    return log(`Pictures: the catalog sent (${(body.length / 1e6).toFixed(1)} MB)${had}.`);
  }

  if (input.part === "blobs") {
    if (!service) return log("Pictures: PICTURES_URL is not set, so the pictures stay in CI.");
    const blobs = await sendBlobs(service, hashesToSend(input.manifest, input.diff), input.pictures);
    const line = `Pictures: ${blobs.sent} new pictures sent${blobs.failed ? `, ${blobs.failed} could not be sent (${blobs.reason})` : ""}${blobs.absent ? `, ${blobs.absent} not found here` : ""}.`;
    if (blobs.failed) throw new Error(line);
    return log(line);
  }

  if (!input.diff) {
    if (!service) return log("Pictures: PICTURES_URL is not set, so main's pictures stay in CI.");
    try {
      const { blobs, held: ok } = await held(service, hashesToSend(input.manifest, null), pictures, say);
      if (!ok) return;
      await service.json("POST", "/api/ci/main", {
        ...namedOf(suite),
        commit: input.manifest.commit,
        manifest: input.manifest,
        coverage: input.coverage ?? NO_COVERAGE,
      });
      return log(
        `Pictures: main at ${input.manifest.commit.slice(0, 7)} sent${blobs ? `, ${blobs.sent} new pictures` : ""}.`,
      );
    } catch (e) {
      return down(e);
    }
  }

  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : null;
  const pr = event?.pull_request as PullRequest | undefined;
  if (!pr) return log("Pictures: not a pull request event, nothing to report.");
  await reportPull(
    { pr, manifest: input.manifest, diff: input.diff, kit: input.kit, suite, pictures },
    env,
    fetch,
    log,
    null,
    wait,
  );
}

/** `run` is the Catalog run reported, named in the comment; `pictures` are sent before the run when given. */
export type PullInput = {
  pr: PullRequest;
  manifest: Manifest;
  diff: Diff;
  kit: boolean;
  run?: { id: number; url: string };
  suite?: Suite;
  pictures?: string[] | null;
  /** The statuses to write; the suite's own when the author opted in, when absent. */
  names?: string[];
};

/**
 * A pull request's run: posted to the review service when it is configured (not a fork's, whose run sent no picture)
 * and holds every picture the post relies on, and the service's state then words the status; then the statuses
 * (`contexts`) on the pull request's head and, when the author opted in, the comment. `link` is where a status points
 * when the service gives no page. Returns the status, or throws the service's refusal once the statuses are written.
 */
export async function reportPull(
  { pr, manifest, diff, kit, run, suite = WEB, pictures = null, names: given }: PullInput,
  env: Env,
  fetch: Fetch,
  log: (line: string) => void,
  link: string | null,
  wait: Wait = sleep,
) {
  const repo = pr.base.repo.full_name;
  const fork = isFork(pr);
  const { say } = sayer(env, log);
  let state: Parameters<typeof statusOf>[0] = diff.state;
  let url: string | null = null;
  let refused: unknown = null;
  // A run that compared nothing is not one to review.
  if (env.PICTURES_URL && env.PICTURES_TOKEN && !fork && diff.state !== "not_compared") {
    const service = site(fetch, env, wait);
    if (diff.state === "needs_person") state = "not_taken";
    try {
      const { blobs, held: ok } = await held(service, hashesToSend(manifest, diff), pictures, say);
      if (ok) {
        const answer = (await service.json("POST", "/api/ci/runs", {
          ...namedOf(suite),
          repo,
          pr: { number: pr.number, title: pr.title, author: pr.user.login, url: pr.html_url, draft: !!pr.draft },
          // The review site shows what the description says of each story, and keeps its first 20,000 characters.
          ...(pr.body ? { body: pr.body.slice(0, 20_000) } : {}),
          commit: pr.head.sha,
          kit,
          manifest,
          // `sample` is worded on GitHub only.
          diff: { ...diff, sample: undefined },
        })) as { state: ServerState; url: string; waiting: boolean };
        state = answer.state;
        url = answer.url;
        log(`Pictures: ${state}, ${url}${blobs ? ` (${blobs.sent} pictures sent)` : ""}`);
      }
    } catch (e) {
      if (siteDown(e)) say(downLine(e));
      else refused = e;
    }
  }

  const status = statusOfDiff(diff, state);
  // A refused request fails the job only once the statuses are written: a run that needs a look keeps its wait.
  const done = () => {
    if (refused) throw refused;
    return status;
  };
  const opted = optedIn(env, pr.body);
  const names = !env.GITHUB_TOKEN ? [] : (given ?? (opted ? [suite.context] : []));
  if (!names.length) {
    log("Pictures: no status or comment on this pull request (its author didn't opt in); see the job summary.");
    return done();
  }
  const gh = github(fetch, env, suite);
  try {
    for (const context of names) await gh.status(repo, pr.head.sha, status, url ?? link, context);
    if (opted)
      await gh.putComment(
        repo,
        pr.number,
        comment(diff, manifest, { commit: pr.head.sha, url, fork }, status.description, suite, run),
        state !== "none" || diff.added.length > 0 || diff.errors.length > 0 || !!diff.sample?.only.length,
      );
  } catch (e) {
    // A token that may only read: the job summary still has it all. A rate limit is a 403 too, and fails the job.
    if (e instanceof HttpError && e.status === 403 && !/rate limit/i.test(e.message)) {
      log("Pictures: GitHub refused the status and comment (403).");
      return done();
    }
    throw e;
  }
  log(
    `Pictures: "${status.description}" (${status.state}) as ${names.join(" and ")} on ${pr.head.sha.slice(0, 7)}${opted ? ", and the comment" : ": the author didn't opt in to the comment"}.`,
  );
  return done();
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      manifest: { type: "string" },
      diff: { type: "string" },
      kit: { type: "string" },
      pictures: { type: "string", multiple: true },
      coverage: { type: "string" },
      catalog: { type: "string" },
      part: { type: "string" },
      suite: { type: "string" },
    },
  });
  if (values.part !== undefined && values.part !== "blobs" && values.part !== "run" && values.part !== "catalog") {
    throw new Error(`--part ${values.part}: write blobs, run or catalog`);
  }
  if (!values.manifest) {
    throw new Error(
      "Usage: report.ts --manifest <file> [--diff <file> --kit true|false] [--pictures <dir>]... [--coverage <file>] [--part blobs|run], or --part catalog --manifest <file> --catalog <dir>",
    );
  }
  const json = (file?: string) => (file ? JSON.parse(readFileSync(file, "utf8")) : null);
  await report(
    {
      manifest: json(values.manifest),
      diff: json(values.diff),
      kit: values.kit === "true",
      pictures: values.pictures ?? [],
      coverage: json(values.coverage),
      catalog: values.catalog ?? null,
      part: values.part,
      suite: suiteOf(values.suite),
    },
    process.env,
    fetch,
    console.log,
  );
}
