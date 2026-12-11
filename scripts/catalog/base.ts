/**
 * Which of main's runs a run compares its pictures with: the newest run of a commit the target is or descends from.
 * A pull request is then never blamed for what a commit before it changed while main's own run was still picturing,
 * nor for what main changed after it.
 *
 *   bun scripts/catalog/base.ts --target <revision> --out <dir> [--cache <dir>] [--wait <seconds>] [--suite web|phone]
 *
 * Downloads that run's manifest artifact (`picture-manifest`, or the suite's) into <dir>, after waiting (`--wait`, 10 minutes by default) while that run is
 * still going, and those of up to ten main runs before it into <dir>/seen/<run id>: looks main drew before, which a
 * story that draws one of a few looks at random may repeat. It writes the runs it brought to <dir>/runs.txt: main's run,
 * then the earlier ones, or `none`. `--cache` keeps every manifest it brings in <cache>/<run id> and takes it from there
 * next time: a finished run's never changes. It keeps those of main's newest runs, which the next targets need.
 *
 * A target main has moved on from (a pull request's run started again hours or days after it was pictured) is
 * compared with main's runs as they were then, found in a few calls whatever its age: one call a run would use up the
 * hourly limit this repository's workflows share.
 *
 * `none` (every picture then counts as added) only when GitHub answered: main has no run that worked for a commit the
 * target descends from, or that run's list has expired. A call to GitHub that fails is asked again after a pause (the
 * hourly limit's reset when it is a few minutes away); when it still fails, it says so in one sentence and exits 1.
 * GitHub's compare API tells which commits the target descends from: a shallow checkout doesn't reach them, and a
 * filtered fetch to deepen it crashes some git versions.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Suite, suiteOf, WEB } from "./suites";

export type MainRun = {
  databaseId: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  created?: string;
};

/**
 * The run to compare with, from main's runs newest first: "wait" while the nearest ancestor's run is still going,
 * null when no ancestor has a successful run. A failed run is passed over for an older one, and the run `self` (the
 * one asking) is never its own base.
 */
export function pickBase(
  runs: MainRun[],
  isAncestor: (sha: string) => boolean,
  self?: number,
): MainRun | "wait" | null {
  for (const run of runs) {
    if (run.databaseId === self || !isAncestor(run.headSha)) continue;
    if (run.status !== "completed") return "wait";
    if (run.conclusion === "success") return run;
  }
  return null;
}

/** Up to `max` of main's successful runs before `base`, newest first, of commits the target descends from. */
export function earlier(runs: MainRun[], isAncestor: (sha: string) => boolean, base: MainRun, max = 10) {
  const found: MainRun[] = [];
  for (const run of runs.slice(runs.indexOf(base) + 1)) {
    if (found.length === max) break;
    if (run.conclusion === "success" && isAncestor(run.headSha)) found.push(run);
  }
  return found;
}

/** What `gh` did: its exit status, its output as bytes (an artifact's zip is binary), its error text. */
export type GhResult = { status: number | null; stdout: Buffer; stderr: string };
export type Io = {
  gh: (args: string[]) => GhResult;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
};

/** GitHub could not be asked: the sentence says why and what to do. */
export class Unanswered extends Error {}

/**
 * The longest a run waits, in all, for GitHub to answer again. A limit that resets later is cheaper re-run than waited
 * for on a runner, and this keeps a job well inside its timeout.
 */
export const PATIENCE = 10 * 60_000;
/** Pauses before asking again after a 5xx or a network error. */
const PAUSES = [10_000, 30_000, 90_000];
/** A secondary limit (too many calls at once) gives no reset time: GitHub asks for at least a minute. */
const SECONDARY = 60_000;
/** Runs one compare call answers for: the base, ten earlier ones, and room for newer runs and failed ones. */
const ANCHOR = 16;
const LISTED = 40;
/**
 * A run is created when its commit is pushed, which may be a while after the commit was made: main's runs as of a
 * commit are those created up to this long after it. The few of later commits it lets in are passed over as any run
 * of a commit the target does not descend from. A run GitHub made later than this is not seen, and the one before it
 * is compared with instead, unless it is the run of the very commit the target left main at and is still among main's
 * newest: that one's own time is then the limit.
 */
const PUSH_DELAY = 30 * 60_000;
/** Pages of 100 commits read from that one compare before asking run by run instead. */
const PAGES = 5;
/** Between two looks at main's run still picturing. */
const POLL = 60_000;

const hhmm = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString().slice(11, 16);

/** The codes that are GitHub's answer, not a refusal: a run or commit it doesn't know, an artifact gone. */
const ANSWERS = [404, 410, 422];

/**
 * `ask` runs `gh` and returns its output, or `{ code }` for one of ANSWERS. Another 4xx (a token without the right, a
 * call out of shape) throws Unanswered at once: asking again would get the same. A limit, a 5xx, a network error or a
 * `gh` that fails another way is asked again after a pause, within `patience` in all; then it throws Unanswered.
 * `calls()` counts the API requests made.
 */
export function asker(io: Io, patience = PATIENCE) {
  let waited = 0;
  let calls = 0;
  const limitReset = () => {
    // Not counted by GitHub against the limit.
    const got = io.gh(["api", "rate_limit", "--jq", '.resources.core | "\\(.remaining) \\(.reset)"']);
    const [remaining, reset] = got.status === 0 ? got.stdout.toString().trim().split(" ").map(Number) : [];
    return remaining === 0 && reset ? reset : null;
  };
  const ask = async (args: string[]): Promise<{ out: Buffer } | { code: number }> => {
    for (let attempt = 0; ; attempt++) {
      calls++;
      const got = io.gh(args);
      if (got.status === 0) return { out: got.stdout };
      const error = got.stderr.trim();
      const code = Number(/HTTP (\d{3})/.exec(error)?.[1] ?? 0);
      const limited = code === 429 || /rate limit/i.test(error);
      if (!limited && ANSWERS.includes(code)) return { code };
      if (!limited && code >= 400 && code < 500) {
        throw new Unanswered(
          `Could not ask GitHub for main's pictures: it refused (${error.split("\n")[0]}). Re-run this job.`,
        );
      }
      let pause: number;
      let why: string;
      if (limited) {
        const reset = limitReset();
        if (reset !== null) {
          pause = Math.max(reset * 1000 - io.now(), 0) + 5_000;
          why = `its hourly limit for this repository's workflows is used up until ${hhmm(reset)} UTC. Re-run this job after that.`;
        } else {
          pause = SECONDARY;
          why = "it kept refusing calls that came too fast. Re-run this job in a few minutes.";
        }
      } else {
        pause = PAUSES[attempt] ?? Number.POSITIVE_INFINITY;
        why = `it did not answer (${code ? `HTTP ${code}` : error.split("\n")[0] || `gh exited with ${got.status}`}). Re-run this job.`;
      }
      if (waited + pause > patience) throw new Unanswered(`Could not ask GitHub for main's pictures: ${why}`);
      io.log(
        `GitHub did not answer (${code ? `HTTP ${code}` : "no answer"}${limited ? ", a limit" : ""}): asking again in ${Math.round(pause / 1000)} s.`,
      );
      await io.sleep(pause);
      waited += pause;
    }
  };
  return { ask, calls: () => calls };
}

export type Options = {
  repo: string;
  target: string;
  out: string;
  wait: number;
  cache?: string;
  self?: number;
  suite?: Suite;
};

/** Main's runs to compare with, base first, brought into `out`; [] when there are none. Throws Unanswered. */
export async function resolve(
  { repo, target, out, wait, cache, self, suite = WEB }: Options,
  io: Io,
): Promise<number[]> {
  const { ask, calls } = asker(io);
  const text = async (args: string[], what: string) => {
    const got = await ask(args);
    if ("code" in got) {
      throw new Unanswered(
        `Could not ask GitHub for main's pictures: it refused ${what} (HTTP ${got.code}). Re-run this job.`,
      );
    }
    return got.out.toString();
  };
  try {
    const listed = async (until?: number) =>
      JSON.parse(
        await text(
          [
            "api",
            `repos/${repo}/actions/workflows/${suite.workflow}/runs?branch=main&event=push&per_page=${LISTED}${until ? `&created=${encodeURIComponent(`<=${new Date(until).toISOString().slice(0, 19)}Z`)}` : ""}`,
            "--jq",
            "[.workflow_runs[] | {databaseId: .id, headSha: .head_sha, status, conclusion, created: .created_at}]",
          ],
          "the list of main's runs",
        ),
      ) as MainRun[];
    const newest = await listed();
    let runs = newest;

    const known = new Map<string, boolean>([[target, true]]);
    const compared = async (from: string, page = 1) => {
      const got = await ask([
        "api",
        `repos/${repo}/compare/${from}...${target}?per_page=100&page=${page}`,
        "--jq",
        "{status, ahead_by, commits: [.commits[].sha], shared: .merge_base_commit.sha, left: .merge_base_commit.commit.committer.date}",
      ]);
      return "code" in got
        ? null
        : (JSON.parse(got.out.toString()) as {
            status: string;
            ahead_by: number;
            commits: string[];
            shared: string | null;
            left: string | null;
          });
    };
    /**
     * One compare from an older run's commit answers for every run up to it: main moves forward only, so a run's
     * commit is the target's ancestor when it is among the commits the target adds to that one. When the target does
     * not descend from that commit, main has moved on from it: returns the commit the two share and when it was made,
     * and nothing is learned about these runs.
     */
    const answered = async () => {
      const anchor = runs[Math.min(runs.length, ANCHOR) - 1];
      if (!anchor || known.has(anchor.headSha)) return null;
      const first = await compared(anchor.headSha);
      if (first?.status === "ahead" && first.ahead_by <= PAGES * 100) {
        const commits = new Set(first.commits);
        let whole = true;
        for (let page = 2; whole && (page - 1) * 100 < first.ahead_by; page++) {
          const more = await compared(anchor.headSha, page);
          if (more) for (const sha of more.commits) commits.add(sha);
          else whole = false;
        }
        for (const run of whole ? runs.slice(0, runs.indexOf(anchor) + 1) : []) {
          if (!known.has(run.headSha)) known.set(run.headSha, run === anchor || commits.has(run.headSha));
        }
        return null;
      }
      const left = first && first.status !== "ahead" ? Date.parse(first.left ?? "") : Number.NaN;
      return Number.isNaN(left) ? null : { left, shared: first?.shared ?? null };
    };
    // Main's newest runs are all of later commits than a target it has moved on from: asking about each would be a
    // call a run. Its runs as they were when the target left it hold the one to compare with among their first.
    const behind = await answered();
    if (behind) {
      const own = Date.parse(newest.find((r) => r.headSha === behind.shared)?.created ?? "");
      runs = await listed(Math.max(behind.left + PUSH_DELAY, Number.isNaN(own) ? 0 : own));
      await answered();
    }
    // Any other run is compared on its own, only when the choice reaches it. A commit GitHub doesn't know is no ancestor.
    const unknown = new Set<string>();
    const isAncestor = (sha: string) => {
      const is = known.get(sha);
      if (is === undefined) unknown.add(sha);
      return is === true;
    };
    const settled = async <T>(choose: () => T) => {
      for (;;) {
        unknown.clear();
        const chosen = choose();
        if (!unknown.size) return chosen;
        for (const sha of unknown) {
          known.set(sha, ["ahead", "identical"].includes((await compared(sha))?.status ?? ""));
        }
      }
    };

    const deadline = io.now() + wait * 1000;
    let pick = await settled(() => pickBase(runs, isAncestor, self));
    while (pick === "wait" && io.now() < deadline) {
      const going = runs.find((r) => r.databaseId !== self && isAncestor(r.headSha) && r.status !== "completed");
      if (!going) break;
      io.log(`Main's run ${going.databaseId} is still picturing: waiting for it.`);
      await io.sleep(POLL);
      const now = JSON.parse(
        await text(
          ["api", `repos/${repo}/actions/runs/${going.databaseId}`, "--jq", "{status, conclusion}"],
          `main's run ${going.databaseId}`,
        ),
      ) as Pick<MainRun, "status" | "conclusion">;
      runs = runs.map((r) => (r === going ? { ...r, ...now } : r));
      pick = await settled(() => pickBase(runs, isAncestor, self));
    }
    if (pick === "wait") {
      io.log("Main's run did not finish in time: comparing with the one before it.");
      const completed = runs.filter((r) => r.status === "completed");
      pick = await settled(() => pickBase(completed, isAncestor, self));
    }
    if (!pick || pick === "wait") {
      io.log("No pictures from main to compare with yet: every picture counts as added.");
      return [];
    }

    /** Brings run `id`'s list into `dest`; false when GitHub says the run has none any more. */
    const bring = async (id: number, dest: string) => {
      const kept = cache && join(cache, String(id));
      if (kept && existsSync(join(kept, "manifest.json"))) {
        cpSync(kept, dest, { recursive: true });
        return true;
      }
      const listed = await ask([
        "api",
        `repos/${repo}/actions/runs/${id}/artifacts?name=${suite.manifest}`,
        "--jq",
        "[.artifacts[] | select(.expired | not) | .id][0] // empty",
      ]);
      const artifact = "code" in listed ? "" : listed.out.toString().trim();
      if (!artifact) return false;
      const zip = await ask(["api", `repos/${repo}/actions/artifacts/${artifact}/zip`]);
      if ("code" in zip) return false;
      const dir = kept || dest;
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${suite.manifest}.zip`);
      writeFileSync(file, zip.out);
      const unzipped = spawnSync("unzip", ["-o", "-q", file, "-d", dir]);
      rmSync(file);
      if (unzipped.status !== 0 || !existsSync(join(dir, "manifest.json"))) {
        if (kept) rmSync(kept, { recursive: true, force: true });
        throw new Unanswered(
          `Could not ask GitHub for main's pictures: the list of main's run ${id} came broken. Re-run this job.`,
        );
      }
      if (kept) cpSync(kept, dest, { recursive: true });
      return true;
    };

    if (!(await bring(pick.databaseId, out))) {
      io.log(`Main's run ${pick.databaseId} no longer has its pictures' list: every picture counts as added.`);
      return [];
    }
    io.log(`Comparing with main's run ${pick.databaseId} (${pick.headSha.slice(0, 7)})`);
    const base = pick;
    const before = await settled(() => earlier(runs, isAncestor, base));
    const seen: number[] = [];
    for (const r of before) {
      if (await bring(r.databaseId, join(out, "seen", String(r.databaseId)))) seen.push(r.databaseId);
    }
    const gone = before.length - seen.length;
    io.log(
      `Looks main drew before, from ${seen.length} earlier runs${gone ? `; ${gone} more no longer have their list` : ""}`,
    );
    const used = [base.databaseId, ...seen].map(String);
    if (cache && existsSync(cache)) {
      // Those of main's newest runs stay: a target a few runs behind needs them, and each is two calls to bring.
      const kept = new Set([...used, ...newest.map((r) => String(r.databaseId))]);
      for (const id of readdirSync(cache)) {
        if (!kept.has(id)) rmSync(join(cache, id), { recursive: true, force: true });
      }
    }
    return used.map(Number);
  } finally {
    io.log(`Asked GitHub's API ${calls()} times.`);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      out: { type: "string" },
      cache: { type: "string" },
      wait: { type: "string", default: "600" },
      suite: { type: "string" },
    },
  });
  const repo = process.env.GITHUB_REPOSITORY;
  if (!values.target || !values.out || !repo) {
    throw new Error(
      "Usage: base.ts --target <revision> --out <dir> [--cache <dir>] [--wait <seconds>] [--suite web|phone], with GITHUB_REPOSITORY set",
    );
  }
  const out = values.out;
  mkdirSync(out, { recursive: true });
  if (values.cache) mkdirSync(values.cache, { recursive: true });
  const done = (runs: number[]) => writeFileSync(join(out, "runs.txt"), `${runs.length ? runs.join(" ") : "none"}\n`);
  const resolved = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${values.target}^{commit}`], {
    encoding: "utf8",
  });
  // A full sha the shallow checkout lacks (a push of several commits) is still known to GitHub.
  const target =
    resolved.status === 0 ? resolved.stdout.trim() : /^[0-9a-f]{40}$/.test(values.target) ? values.target : "";
  if (!target || /^0+$/.test(target)) {
    console.log(`The commit to compare with (${values.target}) is not known here: every picture counts as added.`);
    done([]);
    process.exit(0);
  }
  const io: Io = {
    gh: (args) => {
      const got = spawnSync("gh", args, { maxBuffer: 256 * 1024 * 1024 });
      return { status: got.status, stdout: got.stdout ?? Buffer.alloc(0), stderr: `${got.stderr ?? got.error ?? ""}` };
    },
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
    log: console.log,
  };
  try {
    done(
      await resolve(
        {
          repo,
          target,
          out,
          wait: Number(values.wait),
          cache: values.cache,
          self: Number(process.env.GITHUB_RUN_ID) || undefined,
          suite: suiteOf(values.suite),
        },
        io,
      ),
    );
  } catch (e) {
    // The last line, whatever failed: the workflow puts it in the job's summary and as its error.
    if (!(e instanceof Unanswered)) console.error(e);
    console.log(
      e instanceof Unanswered
        ? e.message
        : `Could not find main's pictures: ${`${(e as Error).message ?? e}`.split("\n")[0]}. Re-run this job.`,
    );
    process.exit(1);
  }
}
