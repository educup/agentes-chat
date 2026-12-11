import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Bun reads only the bunfig.toml of the directory `bun test` runs in. CI runs from the root, so a run from an app or
// package directory without a bunfig.toml of its own skips the root's preloads: the upstream locale catalogs (the
// fork ships Spanish and English only), the first file's longer timeout and the DOM. Hundreds of tests then fail
// there and pass in CI. Each such directory carries a copy of the root's preloads, and this keeps them equal.

const root = resolve(import.meta.dir, "../../..");

function preloads(dir: string): string[] {
  const config = Bun.TOML.parse(readFileSync(join(dir, "bunfig.toml"), "utf8")) as { test?: { preload?: string[] } };
  return (config.test?.preload ?? []).map((path) => resolve(dir, path));
}

function hasTests(dir: string): boolean {
  return ["test", "src"].some(
    (sub) =>
      existsSync(join(dir, sub)) && new Bun.Glob("**/*.test.{ts,tsx}").scanSync(join(dir, sub)).next().done === false,
  );
}

const testDirs = ["apps", "packages"].flatMap((group) =>
  readdirSync(join(root, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && hasTests(join(root, group, entry.name)))
    .map((entry) => `${group}/${entry.name}`),
);

test("the root bunfig.toml preloads files that exist", () => {
  const files = preloads(root);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(existsSync(file)).toBe(true);
});

test("every app and package with tests preloads what the root preloads, in the same order", () => {
  expect(testDirs).toContain("packages/engine");
  expect(testDirs).toContain("apps/server");
  const expected = preloads(root);
  for (const dir of testDirs) {
    expect({ dir, preloads: existsSync(join(root, dir, "bunfig.toml")) ? preloads(join(root, dir)) : [] }).toEqual({
      dir,
      preloads: expected,
    });
  }
});
