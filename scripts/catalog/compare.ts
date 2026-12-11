/**
 * Compares a run's pictures with main's, by hash, and says whether the author listed what changed.
 *
 *   bun scripts/catalog/compare.ts --head <manifest> [--base <manifest>] [--again <manifest>] [--seen <manifest>]
 *     [--files <file> [--main-app <manifest>] [--main-data <manifest>]]
 *     --out <dir> [--body <file>] [--kit true|false] [--suite web|phone]
 *
 * `--head`, `--base`, `--again`, `--main-app` and `--main-data` may each be given once per shard: the shards' manifests
 * are read as one. `--again` is a second take of the stories whose pictures differed from main's: a picture counts as
 * changed only when the second take repeats it. `--seen` (once per manifest) is an earlier run of main: a look main drew
 * there is no change. `--files` lists the paths a pull request changes, one a line. When they change the stories' sample
 * data and not its list (`swapsCount` in sample-data.ts), `--main-app` and `--main-data` are the takes with it swapped
 * (`Swapped`), also written to `<out>/main-app.json` and `<out>/main-data.json`.
 * `--body` is a pull request's description: without it the run is not a pull request's, and a pull request's run with no
 * pictures of main's to compare with is `not_compared`, never `none`. Writes `<out>/diff.json`, `<out>/summary.md` (text only) and `<out>/manifest.json` (the
 * head's shards as one, a picture the second take did not repeat recorded as unstable). Changed pictures never fail it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Manifest, Shot } from "./capture";
import { matches, parseIntent } from "./intent";
import type { Difference } from "./png";
import { swapsCount } from "./sample-data";
import { type Suite, suiteOf, WEB } from "./suites";

export type Diff = {
  base_commit: string | null;
  changed: { story: string; mode: string; before: string; after: string }[];
  added: { story: string; mode: string; after: string }[];
  removed: { story: string; mode: string; before: string }[];
  unstable: { story: string; mode: string }[];
  errors: { story: string; mode: string; message: string }[];
  listed: string[] | null;
  unlisted: { story: string; mode: string }[];
  state: "none" | "listed" | "unlisted" | "needs_person" | "not_compared";
  /** Why a pull request's run was not compared, short enough for a commit status. */
  not_compared?: string;
  /**
   * When a pull request changes the stories' sample data: `only`, the pictures that only show new content, which are no
   * change; then the changed stories by what the two sides of a picture show: both the new content (`before` is main's
   * app with it), both main's (`after` is this pull request's app with it), or one each, as without the swap (`mixed`).
   */
  sample?: { only: { story: string; mode: string }[]; newContent: string[]; mainContent: string[]; mixed: string[] };
};

/**
 * The changed stories once more, with the two sides' sample data swapped: main's app with the pull request's sample
 * data, and the pull request's app with main's. Null when not taken.
 */
export type Swapped = { mainApp: Manifest | null; mainData: Manifest | null };

/** Shards of one run as one manifest. */
export function merge(parts: Manifest[]): Manifest {
  const [first, ...rest] = parts;
  if (!first) throw new Error("No manifest to merge");
  const modes = new Map(parts.flatMap((p) => p.modes).map((m) => [m.id, m]));
  const stories = new Map(parts.flatMap((p) => p.stories).map((s) => [s.id, s]));
  for (const p of rest) {
    if (JSON.stringify(p.environment) !== JSON.stringify(first.environment)) {
      throw new Error(
        `Not compared: the quarters were pictured on different machines (${JSON.stringify(first.environment)} and ${JSON.stringify(p.environment)}), as when the runners' image changes during a run. Run the workflow again.`,
      );
    }
  }
  return {
    ...first,
    modes: [...modes.values()],
    stories: [...stories.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** Text from a pull request's run as inline code, where no link, image or mention renders. */
export const inlineCode = (text: string) => `\`${text.replaceAll("`", "'")}\``;

/** Why the base can't be compared with, or null when it can. */
export function incomparable(head: Manifest, base: Manifest | null) {
  if (!base) return "There are no pictures from main to compare with yet, so every picture counts as added.";
  const a = base.environment;
  const b = head.environment;
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  const what = (["chrome", "os", "fonts"] as const)
    .filter((k) => a[k] !== b[k])
    .map((k) => `${k} ${inlineCode(a[k])} → ${inlineCode(b[k])}`);
  return `Main's pictures were taken in another environment (${what.join(", ")}), so every picture counts as added.`;
}

const shotsOf = (manifest: Manifest | null) =>
  new Map(manifest?.stories.flatMap((s) => Object.entries(s.shots).map(([mode, shot]) => [`${s.id} ${mode}`, shot])));

const hashOf = (shot: Shot | undefined) => (shot && "hash" in shot ? shot.hash : null);

/** Every look main's earlier runs drew of each picture, by `<story> <mode>`. */
function looksOf(seen: Manifest[]) {
  const looks = new Map<string, Set<string>>();
  for (const [key, shot] of seen.flatMap((m) => [...shotsOf(m)])) {
    if ("hash" in shot) looks.set(key, (looks.get(key) ?? new Set()).add(shot.hash));
  }
  return looks;
}

/**
 * By hash. With `again`, a picture that differs from main's is changed only when the second take has the same hash: a
 * picture that does not repeat is unstable, main's look in the second take too, as is one that is unstable on main,
 * which is never compared, and one whose look an earlier run of main (`seen`) drew.
 *
 * With `swapped`, a picture that differs from main's is no change when the two apps draw both contents alike: main's app
 * draws the pull request's as the pull request does, and the pull request's app draws main's as main did. The second is
 * what no edit of the sample data gets around: a story can draw anything, or stop showing what the app changed, and
 * there main's own stories are drawn. Otherwise both sides hold the same content where the takes allow: where main's app
 * draws the new content differently, that picture is the `before`; where it draws it alike and the pull request's app
 * draws main's differently, that one is the `after`.
 */
export function compare(
  head: Manifest,
  base: Manifest | null,
  listed: string[] | null,
  kit: boolean,
  again?: Manifest,
  seen: Manifest[] = [],
  /** A pull request's run: with no base it can compare with, it is `not_compared`; a push's stays `none`. */
  pr = false,
  swapped?: Swapped,
): Diff {
  if (again && JSON.stringify(again.environment) !== JSON.stringify(head.environment)) {
    throw new Error("The second take comes from another environment than the first");
  }
  const comparable = incomparable(head, base) === null;
  const before = new Map<string, Shot>(comparable ? shotsOf(base) : []);
  const second = shotsOf(again ?? null);
  const looks = looksOf(seen);
  const mainApp = shotsOf(swapped?.mainApp ?? null);
  const mainData = shotsOf(swapped?.mainData ?? null);
  const only: { story: string; mode: string }[] = [];
  const newContent = new Set<string>();
  const mainContent = new Set<string>();
  const mixed = new Set<string>();
  const diff: Diff = {
    base_commit: base?.commit ?? null,
    changed: [],
    added: [],
    removed: [],
    unstable: [],
    errors: [],
    listed,
    unlisted: [],
    state: "none",
  };
  const pictured = new Set<string>();
  for (const s of head.stories) {
    for (const [mode, shot] of Object.entries(s.shots)) {
      const key = `${s.id} ${mode}`;
      pictured.add(key);
      if ("unstable" in shot) diff.unstable.push({ story: s.id, mode });
      else if ("error" in shot) diff.errors.push({ story: s.id, mode, message: shot.error });
      else {
        const was = before.get(key);
        if (was && "unstable" in was) diff.unstable.push({ story: s.id, mode });
        else if (!was || !("hash" in was)) diff.added.push({ story: s.id, mode, after: shot.hash });
        else if (was.hash === shot.hash) continue;
        else if (looks.get(key)?.has(shot.hash)) diff.unstable.push({ story: s.id, mode });
        else if (again && hashOf(second.get(key)) !== shot.hash) diff.unstable.push({ story: s.id, mode });
        else {
          const onMain = hashOf(mainApp.get(key));
          const onData = hashOf(mainData.get(key));
          if (onMain === shot.hash && onData === was.hash) {
            only.push({ story: s.id, mode });
            continue;
          }
          const [before, after, sides]: [string, string, Set<string>] =
            onMain && onMain !== shot.hash
              ? [onMain, shot.hash, newContent]
              : onMain && onData
                ? [was.hash, onData, mainContent]
                : [was.hash, shot.hash, mixed];
          sides.add(s.id);
          diff.changed.push({ story: s.id, mode, before, after });
          if (!matches(listed ?? [], s)) diff.unlisted.push({ story: s.id, mode });
        }
      }
    }
  }
  for (const [key, shot] of before) {
    if (pictured.has(key) || !("hash" in shot)) continue;
    const [story, mode] = key.split(" ") as [string, string];
    diff.removed.push({ story, mode, before: shot.hash });
  }
  if (swapped) {
    const changed = new Set(diff.changed.map((x) => x.story));
    diff.sample = {
      only: only.filter((x) => !changed.has(x.story)),
      newContent: [...newContent],
      mainContent: [...mainContent],
      mixed: [...mixed],
    };
  }
  diff.state = !diff.changed.length ? "none" : kit ? "needs_person" : diff.unlisted.length ? "unlisted" : "listed";
  if (pr && !comparable) {
    diff.state = "not_compared";
    diff.not_compared = base ? "its pictures were taken in another environment" : "it has no pictures for this commit";
  }
  return diff;
}

const FIRST = "two pictures in a row differ";
const MAIN = "unstable on main, not compared";
const SEEN = "main drew this look before";

/** Where two takes differ, in words: how many pixels, in which box of the picture (its pixels, from the top left). */
export const whereOf = (d: Difference | undefined) =>
  d ? `: ${d.pixels} pixels differ, in ${d.width}×${d.height} at ${d.x},${d.y}` : "";

/**
 * Why a picture of the diff is unstable, in words, from the first take (`head`), main's pictures, the second take and
 * main's earlier runs, and where its two takes differ when both were kept.
 */
export function unstableReason(head: Manifest, base: Manifest | null, again?: Manifest, seen: Manifest[] = []) {
  const first = shotsOf(head);
  const main = shotsOf(base);
  const second = shotsOf(again ?? null);
  const looks = looksOf(seen);
  return (x: { story: string; mode: string }) => {
    const key = `${x.story} ${x.mode}`;
    const shot = first.get(key);
    const was = main.get(key);
    // Before the first take's own: main's to fix, whatever this run's takes did.
    if (was && "unstable" in was) return MAIN;
    if (!shot || "unstable" in shot) return `${FIRST}${whereOf(shot?.differs)}`;
    if ("hash" in shot && looks.get(key)?.has(shot.hash)) return SEEN;
    const retake = second.get(key);
    if (!retake) return "missing from the second take";
    if ("error" in retake) return `broken in the second take: ${retake.error.split("\n")[0]}`;
    if ("unstable" in retake) return `two pictures in a row differ in the second take${whereOf(retake.differs)}`;
    if (was && "hash" in was && retake.hash === was.hash) {
      return `the second take drew main's picture, the first another${whereOf(retake.differs)}`;
    }
    return `differs from one take to the next${whereOf(retake.differs)}`;
  };
}

/** A picture kept as unstable, with where its takes differed when the second take says. */
const unstableOf = (retake: Shot | undefined): Shot =>
  retake && "differs" in retake && retake.differs ? { unstable: true, differs: retake.differs } : { unstable: true };

/**
 * The head as main keeps it: a picture the second take did not repeat is unstable, with no hash. A blank one keeps its
 * `flat`, so that it stays listed as blank. Comparing this without a second take gives what comparing the head with it
 * gave.
 */
export function kept(
  head: Manifest,
  diff: Diff,
  base: Manifest | null,
  again?: Manifest,
  seen: Manifest[] = [],
): Manifest {
  const reason = unstableReason(head, base, again, seen);
  const second = shotsOf(again ?? null);
  const shaky = new Set(
    diff.unstable.filter((x) => ![MAIN, SEEN].includes(reason(x))).map((x) => `${x.story} ${x.mode}`),
  );
  return {
    ...head,
    stories: head.stories.map((s) => ({
      ...s,
      shots: Object.fromEntries(
        Object.entries(s.shots).map(([mode, shot]) => {
          const key = `${s.id} ${mode}`;
          const retake = second.get(key);
          // One unstable in the first take already says so, and where.
          if (!shaky.has(key) || !("hash" in shot)) return [mode, shot];
          return [mode, { ...unstableOf(retake), ...(shot.flat ? { flat: true as const } : {}) }];
        }),
      ),
    })),
  };
}

/** How many stories a list of pictures is from. */
export const storyCount = (list: { story: string }[]) => new Set(list.map((x) => x.story)).size;

/** "12 stories only show new sample content", or nothing for none. */
export const onlyContent = (stories: number) =>
  stories ? `${stories} ${stories === 1 ? "story only shows" : "stories only show"} new sample content` : "";

/** Up to `max` names, then how many more. */
export function names(list: string[], max = 20) {
  const unique = [...new Set(list)];
  const shown = unique.slice(0, max).map((n) => `- ${n}`);
  return unique.length > max ? [...shown, `- and ${unique.length - max} more`] : shown;
}

/** A story as people know it: `Kit/Actions/Button/Primary`, which a `Pictures:` line can name too. */
export const titlesOf = (manifest: Manifest) =>
  new Map(manifest.stories.map((s) => [s.id, `${s.title}/${s.name}`] as const));

/** The head's pictures of one flat colour, but for stories tagged `renders-nothing`, whose author means it. */
export const blankOf = (head: Manifest) =>
  head.stories
    .filter((s) => !s.tags.includes("renders-nothing"))
    .flatMap((s) => Object.entries(s.shots).flatMap(([mode, shot]) => ("flat" in shot ? [{ story: s.id, mode }] : [])));

/**
 * What changed, in words: the changed stories, then the unstable, the broken and the blank ones. `reason` says why each
 * unstable picture is.
 */
export function details(diff: Diff, head: Manifest, reason?: (x: { story: string; mode: string }) => string) {
  const titles = titlesOf(head);
  const title = (x: { story: string }) => titles.get(x.story) ?? x.story;
  const lines: string[] = [];
  if (diff.changed.length) lines.push("", "Changed:", ...names(diff.changed.map(title)));
  for (const [stories = [], why] of [
    [
      diff.sample?.newContent,
      "the picture before is main's app with this pull request's sample content, so only what the app changed differs",
    ],
    [
      diff.sample?.mainContent,
      "the picture after is this pull request's app with main's sample content, because the new content does not show what the app changed",
    ],
    [
      diff.sample?.mixed,
      "the picture before is main's own with main's sample content: swapping the sample data could not tell new content from a change of the app",
    ],
  ] as const) {
    if (stories.length) lines.push("", `In ${stories.length} of these, ${why}.`);
  }
  if (diff.unlisted.length && diff.listed)
    lines.push("", "Not listed by the author:", ...names(diff.unlisted.map(title)));
  if (diff.sample?.only.length) {
    lines.push("", "Only new sample content (not counted as changed):", ...names(diff.sample.only.map(title)));
  }
  if (diff.unstable.length) {
    lines.push(
      "",
      "Unstable (not counted as changed):",
      ...names(diff.unstable.map((x) => `${title(x)} (${x.mode})${reason ? `: ${reason(x)}` : ""}`)),
    );
  }
  if (diff.errors.length) {
    lines.push("", "Broken:", ...names(diff.errors.map((x) => `${title(x)} (${x.mode}): ${x.message.split("\n")[0]}`)));
  }
  const blank = blankOf(head);
  if (blank.length) {
    lines.push(
      "",
      "Blank (one flat colour, the story draws nothing):",
      ...names(blank.map((x) => `${title(x)} (${x.mode})`)),
    );
  }
  return lines;
}

/**
 * More than this share of a run's pictures unstable in its own takes, and more than `UNSTABLE_FEW` of them, fails the
 * run, which then compared too few. Main runs at about 0.2% (a few kit stories whose art moves); a busy runner with a
 * story that does not hold still went past 2%. A run of a few hundred pictures can meet a handful of renderer flakes.
 */
export const UNSTABLE_SHARE = 0.01;
export const UNSTABLE_FEW = 5;

/**
 * A sentence and the pictures' names when more than `UNSTABLE_SHARE` of the run's pictures are unstable in its own
 * takes, else null. Those unstable on main, or on a look main drew before, are main's to fix: a pull request that
 * steadies a picture main drew in several looks lands on one of them.
 */
export function tooUnstable(diff: Diff, head: Manifest, why: (x: { story: string; mode: string }) => string) {
  const own = diff.unstable.filter((x) => ![MAIN, SEEN].includes(why(x)));
  const total = head.stories.reduce((n, s) => n + Object.keys(s.shots).length, 0);
  if (own.length <= Math.max(total * UNSTABLE_SHARE, UNSTABLE_FEW)) return null;
  const titles = titlesOf(head);
  return [
    `${own.length} of ${total} pictures are unstable, more than ${UNSTABLE_SHARE * 100}% of them: each drew another picture on another take, so none of them was compared. This is no picture change, and it does not block the merge. If your change touches these stories, make them hold still (tools/catalog/README.md, "An unstable picture's two takes"); if it doesn't, tell the catalog's maintainers in an issue.`,
    ...names(
      own.map((x) => `${titles.get(x.story) ?? x.story} (${x.mode})`),
      100,
    ),
  ];
}

/** How an author lists the stories they meant to change, with a title of the suite. */
export const hint = (example: string) =>
  `To list the stories you meant to change, add a line like \`Pictures: ${example}\` to the description.`;
export const HINT = hint(WEB.example);

/**
 * `head` is the first take, as capture.ts wrote it. `pr`: the run is a pull request's, whose author can list what they
 * meant to change; a push has nobody to list anything.
 */
export function summary(
  diff: Diff,
  head: Manifest,
  why: string | null,
  takes: { base?: Manifest | null; again?: Manifest; seen?: Manifest[]; pr?: boolean; suite?: Suite } = {},
) {
  const { base = null, again, seen, pr = true, suite = WEB } = takes;
  const changed = storyCount(diff.changed);
  const headline =
    !pr && diff.changed.length
      ? `${changed} changed since \`${diff.base_commit?.slice(0, 7)}\`.`
      : {
          none: "No picture changed.",
          listed: `${changed} changed, all listed by the author.`,
          unlisted: `${changed} changed, ${storyCount(diff.unlisted)} of them not listed by the author.`,
          needs_person: `${changed} changed in the shared components. A person looks at those.`,
          not_compared: `Not compared with main: ${diff.not_compared}.`,
        }[diff.state];
  const content = onlyContent(storyCount(diff.sample?.only ?? []));
  return [
    `## ${suite.heading}`,
    "",
    content ? `${headline} ${content}.` : headline,
    "",
    `${diff.changed.length} pictures changed, ${diff.added.length} added, ${diff.removed.length} removed, ${diff.unstable.length} unstable, ${diff.errors.length} broken, ${blankOf(head).length} blank.`,
    ...(why ? ["", why] : diff.base_commit ? ["", `Compared with main at \`${diff.base_commit.slice(0, 7)}\`.`] : []),
    ...details(diff, head, unstableReason(head, base, again, seen)),
    ...(pr && diff.changed.length && !diff.listed ? ["", hint(suite.example)] : []),
    "",
  ].join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      head: { type: "string", multiple: true },
      base: { type: "string", multiple: true },
      again: { type: "string", multiple: true },
      seen: { type: "string", multiple: true },
      files: { type: "string" },
      "main-app": { type: "string", multiple: true },
      "main-data": { type: "string", multiple: true },
      out: { type: "string" },
      body: { type: "string" },
      kit: { type: "string" },
      suite: { type: "string" },
    },
  });
  const suite = suiteOf(values.suite);
  if (!values.head?.length || !values.out) {
    throw new Error(
      "Usage: compare.ts --head <manifest> [--base <manifest>] [--again <manifest>] [--seen <manifest>] [--files <file> [--main-app <manifest>] [--main-data <manifest>]] --out <dir> [--body <file>] [--kit true|false]",
    );
  }
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Manifest;
  const merged = (files?: string[]) => (files?.length ? merge(files.map(read)) : null);
  const head = merge(values.head.map(read));
  const base = merged(values.base);
  const listed = parseIntent(values.body ? readFileSync(values.body, "utf8") : null);
  const again = merged(values.again) ?? undefined;
  const seen = (values.seen ?? []).map(read);
  const swapped =
    values.files && swapsCount(readFileSync(values.files, "utf8").split("\n"))
      ? { mainApp: merged(values["main-app"]), mainData: merged(values["main-data"]) }
      : undefined;
  const diff = compare(head, base, listed, values.kit === "true", again, seen, values.body !== undefined, swapped);
  const text = summary(diff, head, incomparable(head, base), {
    base,
    again,
    seen,
    pr: values.body !== undefined,
    suite,
  });
  const shaky = tooUnstable(diff, head, unstableReason(head, base, again, seen));
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, "diff.json"), `${JSON.stringify(diff, null, 2)}\n`);
  writeFileSync(join(values.out, "summary.md"), shaky ? `${text}\n**${shaky[0]}**\n` : text);
  // Read by the workflow, which fails the run on it.
  if (shaky) writeFileSync(join(values.out, "unstable.txt"), `${shaky.join("\n")}\n`);
  writeFileSync(join(values.out, "manifest.json"), `${JSON.stringify(kept(head, diff, base, again, seen), null, 2)}\n`);
  if (swapped?.mainApp) writeFileSync(join(values.out, "main-app.json"), JSON.stringify(swapped.mainApp));
  if (swapped?.mainData) writeFileSync(join(values.out, "main-data.json"), JSON.stringify(swapped.mainData));
  console.log(
    `${suite.heading}: ${diff.state}, ${diff.changed.length} changed, ${diff.added.length} added, ${diff.removed.length} removed, ${diff.unstable.length} unstable`,
  );
}
