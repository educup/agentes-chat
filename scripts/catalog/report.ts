/**
 * Sends main's pictures to the picture site when PICTURES_URL and PICTURES_TOKEN are set: the pictures it lacks, then
 * the run. Nothing is written to GitHub.
 *
 *   bun scripts/catalog/report.ts --manifest <file> [--pictures <dir>]... [--coverage <file>] [--part blobs|run]
 *     [--suite web|phone]
 *   bun scripts/catalog/report.ts --part catalog --manifest <file> --catalog <built catalog's folder>
 *
 * It reports main's run with every picture and the coverage. A site that is down never fails it: the site keeps what it
 * showed before. `--part` does one half where the run is reported from several jobs: `blobs` sends the pictures the
 * site lacks and nothing else, and fails when one could not be sent; `run` all the rest, no picture. `--part catalog`
 * sends main's built catalog (`packCatalog`) alone: it needs GITHUB_RUN_ID, which tells the site which of two catalogs
 * is newer. `--suite phone` reports the phone app's pictures under their own name.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Manifest } from "./capture";
import { packCatalog } from "./pack";
import { type Suite, suiteOf, WEB } from "./suites";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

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

type Wait = (ms: number) => Promise<unknown>;
/** How long before each retry of a call to the picture site: four tries in all. */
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
  const via = (path: string) => (path.startsWith("/api/ci/catalog/") ? slow : again);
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

/** The hashes the site should hold: every picture of the run. */
export const hashesToSend = (manifest: Manifest) => [
  ...new Set(manifest.stories.flatMap((s) => Object.values(s.shots).flatMap((x) => ("hash" in x ? [x.hash] : [])))),
];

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
  `Pictures: the picture site lacks ${n} of this run's pictures, so it keeps what it showed before until a later run has sent them.`;
export const downLine = (e: HttpError) =>
  `Pictures: the picture site is not working (${why(e)}), so it keeps what it showed before; the next run reports again.`;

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
    const had = stored === false ? "; the picture site already has this run's or a newer one" : "";
    return log(`Pictures: the catalog sent (${(body.length / 1e6).toFixed(1)} MB)${had}.`);
  }

  if (input.part === "blobs") {
    if (!service) return log("Pictures: PICTURES_URL is not set, so the pictures stay in CI.");
    const blobs = await sendBlobs(service, hashesToSend(input.manifest), input.pictures);
    const line = `Pictures: ${blobs.sent} new pictures sent${blobs.failed ? `, ${blobs.failed} could not be sent (${blobs.reason})` : ""}${blobs.absent ? `, ${blobs.absent} not found here` : ""}.`;
    if (blobs.failed) throw new Error(line);
    return log(line);
  }

  if (!service) return log("Pictures: PICTURES_URL is not set, so main's pictures stay in CI.");
  try {
    const { blobs, held: ok } = await held(service, hashesToSend(input.manifest), pictures, say);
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

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      manifest: { type: "string" },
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
      "Usage: report.ts --manifest <file> [--pictures <dir>]... [--coverage <file>] [--part blobs|run], or --part catalog --manifest <file> --catalog <dir>",
    );
  }
  const json = (file?: string) => (file ? JSON.parse(readFileSync(file, "utf8")) : null);
  await report(
    {
      manifest: json(values.manifest),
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
