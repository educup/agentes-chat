/**
 * The stories' sample data: the files only stories and tests read, never the app. The stories themselves, the made-up
 * workspace on its fake server, the emails' made-up values.
 *
 * A pull request that changes them changes pictures of screens whose app is as it was. CI pictures the stories that
 * changed twice more, each side's app with the other side's sample data, and compare.ts tells new content from a change
 * of the app. This script makes those two checkouts:
 *
 *   bun scripts/catalog/sample-data.ts --app <commit> --data <commit> --out <dir>
 *
 * checks `app` out into <dir> with the sample data of `data` and nothing else of it. When both hold the same sample
 * data it says so and makes no <dir>.
 */
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

/**
 * Folders and files. One the app reads too must never be here (sample-data.test.ts): on both sides of a comparison, it
 * would pass a change of the app for new content.
 */
export const SAMPLE_DATA = [
  "packages/ui/stories/",
  "apps/web/stories/",
  "apps/desktop/stories/",
  "apps/web/test/fake-api.ts",
  "apps/web/test/fake-auth.ts",
  "apps/web/test/fake-socket.ts",
  "apps/web/test/fakes/",
  "apps/web/test/fixtures/devices.ts",
  "apps/web/test/view-fixtures.ts",
  "scripts/catalog/emails.ts",
];

export const isSampleData = (path: string) =>
  SAMPLE_DATA.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));

/**
 * Whether the takes with the sample data swapped count, from the paths a pull request changes: it changes sample data,
 * and not this list, which its run swaps by and could then name the app's files. The run's compare.ts and main's
 * from-main.ts both decide with it, so the run sends every picture main's code then needs.
 */
export const swapsCount = (paths: string[]) =>
  paths.some(isSampleData) && !paths.includes("scripts/catalog/sample-data.ts");

/** A checkout of `app` in `out` with the sample data of `data`; false, and none made, when both hold the same. */
export function swap(repo: string, app: string, data: string, out: string) {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const differing = (...only: string[]) =>
    git(repo, "diff", "--name-only", "--no-renames", ...only, app, data, "--", ...SAMPLE_DATA)
      .split("\n")
      .filter(Boolean);
  const files = differing();
  if (!files.length) return false;
  git(repo, "worktree", "add", "--detach", out, app);
  git(out, "restore", `--source=${data}`, "--", ...files);
  // A story file only `data` has shows none of the stories both have, and may import a part only `data` has: left in,
  // the whole catalog would not build.
  for (const file of differing("--diff-filter=A")) if (file.endsWith(".stories.tsx")) rmSync(join(out, file));
  return true;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { app: { type: "string" }, data: { type: "string" }, out: { type: "string" } },
  });
  if (!values.app || !values.data || !values.out) {
    throw new Error("Usage: sample-data.ts --app <commit> --data <commit> --out <dir>");
  }
  const made = swap(process.cwd(), values.app, values.data, values.out);
  console.log(
    made
      ? `${values.app.slice(0, 7)} with the sample data of ${values.data.slice(0, 7)}: ${values.out}`
      : "Both commits hold the same sample data.",
  );
}
