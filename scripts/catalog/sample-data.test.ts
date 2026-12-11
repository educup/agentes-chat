import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { isSampleData, SAMPLE_DATA, swap, swapsCount } from "./sample-data";

const ROOT = realpathSync(join(import.meta.dir, "../.."));
const scan = (pattern: string, root = ROOT) =>
  [...new Bun.Glob(pattern).scanSync({ cwd: root })].filter((f) => !f.includes("node_modules"));
const SOURCES = "*.{ts,tsx,js,css,html}";

/** The paths a source names of its own (an import, a stylesheet's, a URL, a glob), from the repository's root. */
const named = (file: string, source: string) =>
  [...source.matchAll(/["'`(]((?:\.{1,2}|@)\/[^"'`()\s?]+)/g)].map(([, path = ""]) =>
    path.startsWith("@/") ? join("apps/web/src", path.slice(2)) : join(dirname(file), path),
  );

/**
 * The file a named path is in `root` (a real path), as TypeScript and Vite find it (`./a.js` names `a.ts` too), and
 * through any link; null for none, as for a glob.
 */
function fileOf(root: string, path: string) {
  for (const name of [path, path.replace(/\.js$/, "")]) {
    for (const end of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      const at = join(root, name + end);
      if (existsSync(at) && statSync(at).isFile()) return relative(root, realpathSync(at));
    }
  }
  return null;
}

/**
 * What the app in `at` reads of the sample data, itself or through any file it reads, as "<app file> reads <path>". The
 * app: every source file in a package's src, app or runner folder, and at an app's top, but tests.
 */
function appReads(at: string) {
  const root = realpathSync(at);
  const app = [
    ...scan(`{apps,packages}/*/{src,app,runner}/**/${SOURCES}`, root),
    ...scan(`apps/*/${SOURCES}`, root),
  ].filter((f) => !/\.test\.tsx?$/.test(f));
  const queue = app.map((f): [string, string] => [fileOf(root, f) ?? f, f]);
  const seen = new Set<string>();
  const found: string[] = [];
  for (const [file, by] of queue) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (isSampleData(file)) {
      found.push(`${by} reads ${file}`);
      continue;
    }
    if (!/\.(ts|tsx|js|css|html)$/.test(file) || file.includes("node_modules")) continue;
    for (const path of named(file, readFileSync(join(root, file), "utf8"))) {
      const next = fileOf(root, path);
      if (next) queue.push([next, by]);
      else if (["", "/", ".ts", ".tsx"].some((end) => isSampleData(path.replace(/\.js$/, "") + end))) {
        found.push(`${by} reads ${path}`);
      }
    }
  }
  return { app: app.length, found };
}

describe("the list of sample data", () => {
  test.each([
    ["apps/web/stories/files/page.ts", true],
    ["packages/ui/stories/Button.stories.tsx", true],
    ["apps/web/test/fakes/artifacts.ts", true],
    ["apps/web/test/fake-api.ts", true],
    ["apps/web/test/fake-api.tsx", false],
    ["apps/web/test/drive.test.tsx", false],
    ["apps/web/src/stories/x.ts", false],
    ["packages/ui/src/components/Button.tsx", false],
    ["apps/desktop/src/host/fake.ts", false],
    ["scripts/catalog/capture.ts", false],
    ["", false],
  ])("%p: %p", (path, want) => {
    expect(isSampleData(path)).toBe(want);
  });

  test.each([
    ["with a story's data changed", ["apps/web/src/App.tsx", "apps/web/stories/files/page.ts"], true],
    ["never with the app's files alone", ["apps/web/src/App.tsx", "apps/web/test/app.test.tsx"], false],
    ["never with the list changed too", ["apps/web/stories/app.tsx", "scripts/catalog/sample-data.ts"], false],
  ])("the takes with the sample data swapped count %s", (_, paths, want) => {
    expect(swapsCount(paths)).toBe(want);
  });

  describe("a file of the app that reads sample data is found", () => {
    const root = mkdtempSync(join(tmpdir(), "catalog-reads-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const put = (file: string, text: string) => {
      mkdirSync(join(root, dirname(file)), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    put("apps/web/test/fake-api.ts", "export const seedState = {};");
    put("apps/web/src/components/Drive.tsx", "export const Drive = 1;");
    const reads = (files: Record<string, string>) => {
      for (const [file, text] of Object.entries(files)) put(file, text);
      const { found } = appReads(root);
      for (const file of Object.keys(files)) rmSync(join(root, file));
      return found;
    };
    const page = "apps/web/src/pages/DrivePage.tsx";

    test.each([
      'import { files } from "../../stories/files/page";',
      "const { seedState } = await import('@/../test/fake-api');",
      "const art = new URL(`../../stories/art.png?url`, import.meta.url);",
      'const all = import.meta.glob("../../stories/*.ts");',
      // TypeScript and Vite take `.js` for the `.ts` file.
      'import { seedState } from "../../test/fake-api.js";',
    ])("however it names it: %s", (source) => {
      expect(reads({ [page]: source })).toHaveLength(1);
    });

    test("a stylesheet", () => {
      expect(reads({ "apps/web/src/a.css": "@import url(../stories/look.css);" })).toHaveLength(1);
    });

    test("through a file that is neither the app's nor on the list", () => {
      const found = reads({
        "apps/web/test/demo-workspace.ts": 'export { seedState } from "./fake-api";',
        [page]: 'import { seedState } from "../../test/demo-workspace";',
      });
      expect(found).toEqual([`${page} reads apps/web/test/fake-api.ts`]);
    });

    test("through a link", () => {
      symlinkSync("../test/fake-api.ts", join(root, "apps/web/src/seed.ts"));
      const found = reads({ [page]: 'import { seedState } from "../seed";' });
      rmSync(join(root, "apps/web/src/seed.ts"));
      expect(found.map((line) => line.split(" reads ")[1])).toEqual(["apps/web/test/fake-api.ts"]);
    });

    test("and none when it reads the app's own files", () => {
      expect(reads({ [page]: 'import { Drive } from "@/components/Drive"; import x from "./stories";' })).toEqual([]);
    });
  });

  test("no file of the app reads sample data, nor a file that does: what both read is the app's", () => {
    const { app, found } = appReads(ROOT);
    expect(app).toBeGreaterThan(1000);
    expect(found).toEqual([]);
  });

  test("each path is there, and what sample data reads of the stories', tests' and scripts' folders is on the list too", () => {
    expect(SAMPLE_DATA.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    const files = SAMPLE_DATA.flatMap((p) => (p.endsWith("/") ? scan(`${p}**/*.{ts,tsx}`) : [p]));
    expect(files.length).toBeGreaterThan(200);
    const missing = files.flatMap((f) =>
      named(f, readFileSync(join(ROOT, f), "utf8"))
        .flatMap((path) => fileOf(ROOT, path) ?? [])
        .filter((path) => /(^|\/)(stories|test|scripts)\//.test(path) && !isSampleData(path))
        .map((path) => `${f} reads ${path}`),
    );
    expect(missing).toEqual([]);
  });
});

describe("a checkout with the sample data swapped", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-swap-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  const commit = (files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(repo, dirname(file)), { recursive: true });
      if (text === null) rmSync(join(repo, file));
      else writeFileSync(join(repo, file), text);
    }
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const main = commit({
    "apps/web/src/Card.tsx": "main's card",
    "apps/web/stories/page.ts": "main's files",
    "apps/web/stories/Drive.stories.tsx": "main's Drive",
    "apps/web/stories/Old.stories.tsx": "a part the pull request removed",
    "apps/web/test/card.test.tsx": "main's test",
  });
  const pull = commit({
    "apps/web/src/Card.tsx": "the pull request's card",
    "apps/web/src/New.tsx": "a part main lacks",
    "apps/web/stories/page.ts": "the pull request's files",
    "apps/web/stories/Drive.stories.tsx": "the pull request's Drive",
    "apps/web/stories/Old.stories.tsx": null,
    "apps/web/stories/New.stories.tsx": "shows the part main lacks",
    "apps/web/stories/more.ts": "data the pull request adds",
    "apps/web/test/card.test.tsx": "the pull request's test",
  });
  const tree = (name: string, app: string, data: string) => {
    const web = join(dir, name, "apps/web");
    if (!swap(repo, app, data, join(dir, name))) return existsSync(web);
    const files = [...new Bun.Glob("**/*").scanSync({ cwd: web })];
    return Object.fromEntries(files.map((f) => [f, readFileSync(join(web, f), "utf8")]));
  };

  test("main's app with the pull request's sample data: nothing else of the pull request, and no story of a part main lacks", () => {
    expect(tree("main-app", main, pull)).toEqual({
      "src/Card.tsx": "main's card",
      "stories/Drive.stories.tsx": "the pull request's Drive",
      "stories/more.ts": "data the pull request adds",
      "stories/page.ts": "the pull request's files",
      "test/card.test.tsx": "main's test",
    });
  });

  test("the pull request's app with main's sample data: main's own stories, but for a part that is gone", () => {
    expect(tree("main-data", pull, main)).toEqual({
      "src/Card.tsx": "the pull request's card",
      "src/New.tsx": "a part main lacks",
      "stories/Drive.stories.tsx": "main's Drive",
      "stories/page.ts": "main's files",
      "test/card.test.tsx": "the pull request's test",
    });
  });

  test("none is made when no sample data changed", () => {
    expect(tree("same", pull, commit({ "apps/web/src/Card.tsx": "another card" }))).toBe(false);
  });
});
