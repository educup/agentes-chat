/**
 * Pictures of the phone app's screens on an Android emulator, on the made-up workspace (apps/mobile/pictures), with
 * nobody at the screen. Run inside the emulator step of .github/workflows/phone.yml, with `adb` on the PATH.
 *
 *   bun scripts/catalog/phone.ts --apk <file> --out <dir> [--base-dir <dir>] [--only <glob>] [--plain]
 *
 * Each shot of `apps/mobile/pictures/screens.ts` is a link into the app: the first of a world starts the app cold
 * (its storage cleared), the next ones of the same world reach the running app. The app logs
 * `[pictures] settled <world>/<id> errors=<n>` once the screen is still; two screencaps a second apart that are the same
 * bytes are the picture. Light first, then dark (the system's night mode, which the app follows).
 *
 * Writes `<out>/manifest.json` (capture.ts's shape), `<out>/pictures/<sha256>.png`, `<out>/log.txt` (every `[pictures]`
 * line of the app), `<out>/broken.txt` (the hashes of the broken shots' pictures, sealed with the rest) and
 * `<out>/notes.md` (the display, counts, timings). A shot that breaks is recorded, never fatal; after three cold starts
 * in a row that never settle the app is taken not to start, and the rest is not pictured. `--plain` opens the app as a
 * person would, once, with no made-up workspace: a check of the build and the device.
 *
 * `--base-dir` holds main's pictures as base.ts downloads them: every picture that differs from main's is taken a second
 * time, each from a cold start, into `<out>/again/manifest.json` (compare.ts's `--again`), so that a screen which settles
 * in one of two looks is unstable rather than changed.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Shot as Row, SHOTS } from "../../apps/mobile/pictures/screens";
import { type Manifest, pngSize, type Shot } from "./capture";
import { compare } from "./compare";
import { contentBox, decode } from "./png";

/** 390 x 844 points at 2x, as the web's phone pictures. */
export const DISPLAY = { width: 780, height: 1688, density: 320 };
const SETTLE_MS = 20_000;
const FIRST_SETTLE_MS = 60_000;
/** Cold starts in a row with no picture after which the app is taken not to start. */
const DEAD_AFTER = 3;
export const NOT_STARTED = "not pictured: the app did not start";
/** Past this many changed pictures a change sweeps, and a second take (about 25 s each) would cost more than it tells. */
const AGAIN_MAX = 16;

/** Storybook's style: lower case, runs of anything else as one dash. */
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export const shotId = (shot: Pick<Row, "area" | "screen" | "state">) =>
  `phone-${slug(shot.area)}-${slug(shot.screen)}--${slug(shot.state)}`;

/** A mode named by the theme and the width in points. */
export const modeOf = (width: number, density: number, theme: "light" | "dark") =>
  `${theme}-${Math.round(width / (density / 160))}`;

/** The link that opens a shot: its path, and the world and shot it is for. */
export const linkOf = (shot: Pick<Row, "path" | "world">, id: string) => {
  const path = shot.path.replace(/^\//, "");
  return `agenteschat:///${path}${path.includes("?") ? "&" : "?"}pictures=${shot.world}/${id}`;
};

export type Line =
  | { kind: "settled"; key: string; errors: number }
  | { kind: "stuck" | "error"; key: string; text: string }
  | { kind: "other"; text: string };

/** One `[pictures]` line of the app's log, or null for any other line. */
export function parseLine(line: string): Line | null {
  const at = line.indexOf("[pictures] ");
  if (at < 0) return null;
  const text = line.slice(at + "[pictures] ".length).trim();
  const settled = /^settled (\S+) errors=(\d+)/.exec(text);
  if (settled) return { kind: "settled", key: settled[1] as string, errors: Number(settled[2]) };
  const other = /^(stuck|error) (\S+) ?(.*)$/.exec(text);
  if (other) return { kind: other[1] as "stuck" | "error", key: other[2] as string, text: other[3] as string };
  return { kind: "other", text };
}

/** The shots a glob over ids or `title/name` names, all without one. */
export function shotsOf(rows: Row[], only?: string) {
  const glob = only ? new Bun.Glob(only) : null;
  return rows
    .map((row) => ({ ...row, id: shotId(row) }))
    .filter((s) => !glob || glob.match(s.id) || glob.match(`Phone/${s.area}/${s.screen}/${s.state}`));
}

/**
 * The shots in order, each from a cold start (`fresh`) when `cold`, for a sheet, after a broken shot, or in another
 * world. After `DEAD_AFTER` cold starts in a row with no picture (`life.dead`, kept from one walk to the next), the rest
 * is not pictured: an app that does not start would wait out the limit on every shot.
 */
export async function walkShots<S extends { id: string; world: string; sheet?: true }>(
  list: S[],
  cold: boolean,
  life: { dead: number },
  shoot: (shot: S, fresh: boolean) => Promise<Shot>,
) {
  const results = new Map<string, Shot>();
  let running: string | null = null;
  for (const shot of list) {
    if (life.dead >= DEAD_AFTER) {
      results.set(shot.id, { error: NOT_STARTED });
      continue;
    }
    const fresh = cold || shot.sheet === true || running !== shot.world;
    const result = await shoot(shot, fresh);
    results.set(shot.id, result);
    const ok = !("error" in result);
    if (ok) life.dead = 0;
    else if (fresh) life.dead++;
    // A sheet opens over the app's first screen, never over the previous shot.
    running = ok && !shot.sheet ? shot.world : null;
  }
  return results;
}

const adbBytes = (...args: string[]) => {
  const r = Bun.spawnSync(["adb", ...args], { stdout: "pipe", stderr: "pipe" });
  return r.stdout;
};
const adb = (...args: string[]) =>
  adbBytes(...args)
    .toString()
    .trim();
const shell = (command: string) => adb("shell", command);
const sleep = (ms: number) => Bun.sleep(ms);

function picture() {
  shell("am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS");
  return new Uint8Array(adbBytes("exec-out", "screencap", "-p"));
}
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const same = (a: Uint8Array, b: Uint8Array) => a.length > 0 && Buffer.compare(a, b) === 0;

async function prepareDevice(notes: string[]) {
  adb("wait-for-device");
  while (shell("getprop sys.boot_completed") !== "1") await sleep(2000);
  // A cold emulator is slow for a while after it boots and asks whether to close what does not answer, over
  // whatever is on the screen.
  await sleep(25_000);
  for (const command of [
    "settings put global hide_error_dialogs 1",
    "settings put secure show_ime_with_hard_keyboard 0",
    "settings put global sysui_demo_allowed 1",
    "am broadcast -a com.android.systemui.demo -e command enter",
    "am broadcast -a com.android.systemui.demo -e command clock -e hhmm 1344",
    "am broadcast -a com.android.systemui.demo -e command battery -e level 100 -e plugged false",
    "am broadcast -a com.android.systemui.demo -e command network -e wifi show -e level 4 -e mobile hide",
    "am broadcast -a com.android.systemui.demo -e command notifications -e visible false",
  ])
    shell(command);
  const display = () => `${shell("wm size")} / ${shell("wm density")}`;
  const want = `${DISPLAY.width}x${DISPLAY.height}`;
  let seen = display();
  if (seen.includes(want) && seen.includes(String(DISPLAY.density))) notes.push(`Display set by the AVD: ${seen}.`);
  else {
    shell(`wm size ${want}`);
    shell(`wm density ${DISPLAY.density}`);
    const before = seen;
    seen = display();
    notes.push(`Display was ${before}; set with wm: ${seen}.`);
  }
  // The override, when there is one, is the last line.
  const size = [...shell("wm size").matchAll(/(\d+)x(\d+)/g)].at(-1);
  const density = [...shell("wm density").matchAll(/: (\d+)/g)].at(-1);
  return {
    width: Number(size?.[1] ?? DISPLAY.width),
    height: Number(size?.[2] ?? DISPLAY.height),
    density: Number(density?.[1] ?? DISPLAY.density),
  };
}

/** `Pkg.Revision` of a `source.properties` file, or null. */
export const revisionOf = (properties: string) => /^Pkg\.Revision\s*=\s*(\S+)/m.exec(properties)?.[1] ?? null;

function environment(display: { width: number; height: number; density: number }) {
  const home = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? "";
  const file = join(home, "emulator", "source.properties");
  const emulator = existsSync(file) ? revisionOf(readFileSync(file, "utf8")) : null;
  const fonts = createHash("sha256").update(shell("ls -l /system/fonts")).digest("hex").slice(0, 16);
  return {
    chrome: `android-emulator ${emulator ?? "unknown"}`,
    os: `${shell("getprop ro.build.fingerprint")} ${shell("getprop persist.sys.timezone")} ${display.width}x${display.height}@${display.density}`,
    fonts,
  };
}

/** The app's `[pictures]` lines since the log was last cleared. */
const appLines = () =>
  adb("logcat", "-d", "-s", "ReactNativeJS:V")
    .split("\n")
    .flatMap((l) => (l.includes("[pictures] ") ? [l.slice(l.indexOf("[pictures] "))] : []));

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      apk: { type: "string" },
      out: { type: "string" },
      only: { type: "string" },
      "base-dir": { type: "string" },
      plain: { type: "boolean", default: false },
    },
  });
  if (!values.apk || !values.out)
    throw new Error("Usage: phone.ts --apk <file> --out <dir> [--base-dir <dir>] [--only <glob>] [--plain]");
  process.env.APP_VARIANT ??= "preview";
  const { androidPackage } = await import("../android-package");
  const packageName = androidPackage();
  const out = values.out;
  const started = Date.now();
  mkdirSync(join(out, "pictures"), { recursive: true });
  const notes: string[] = [];
  const log = (line: string) => appendFileSync(join(out, "log.txt"), `${line}\n`);
  writeFileSync(join(out, "log.txt"), "");
  const broken: string[] = [];

  const display = await prepareDevice(notes);
  const install = Bun.spawnSync(["adb", "install", "-r", "-g", values.apk]);
  if (install.exitCode !== 0) throw new Error(`adb install failed: ${install.stderr.toString()}`);
  const env = environment(display);
  const scale = display.density / 160;
  const themes = ["light", "dark"] as const;
  const modes = themes.map((theme) => ({
    id: modeOf(display.width, display.density, theme),
    theme,
    width: Math.round(display.width / scale),
    scale,
    locale: "en",
  }));

  /** Two takes a second apart; again once if they differ. */
  const take = async (): Promise<{ png: Uint8Array } | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const a = picture();
      await sleep(1000);
      const b = picture();
      if (same(a, b)) return { png: a };
      await sleep(1000);
    }
    return null;
  };
  const keep = (png: Uint8Array): Extract<Shot, { hash: string }> => {
    const hash = sha(png);
    writeFileSync(join(out, "pictures", `${hash}.png`), png);
    let flat = false;
    try {
      flat = contentBox(decode(png)) === "flat";
    } catch {}
    return { hash, ...pngSize(png), ...(flat ? { flat: true as const } : {}) };
  };

  const stories: Manifest["stories"] = [];
  const timings = { cold: [] as number[], warm: [] as number[] };
  /** What the screens asked for that the made-up workspace lacks, by shot; and requests blocked, by how many shots. */
  const missing = new Map<string, Set<string>>();
  const blocked = new Map<string, Set<string>>();
  const later: string[] = [];

  if (values.plain) {
    shell(`am force-stop ${packageName}`);
    shell(`pm clear ${packageName}`);
    shell(`pm grant ${packageName} android.permission.POST_NOTIFICATIONS`);
    const shots: Record<string, Shot> = {};
    for (const mode of modes) {
      shell(`cmd uimode night ${mode.theme === "dark" ? "yes" : "no"}`);
      shell(`am force-stop ${packageName}`);
      shell(`am start -W -n ${packageName}/.MainActivity`);
      await sleep(20_000);
      const taken = await take();
      shots[mode.id] = taken ? keep(taken.png) : { unstable: true };
    }
    stories.push({
      id: "phone-shell-launch--plain",
      title: "Phone/Shell/Launch",
      name: "Plain",
      file: "apps/mobile/app/_layout.tsx",
      tags: ["phone"],
      shots,
    });
  } else {
    const shots = shotsOf(SHOTS, values.only);
    type Listed = (typeof shots)[number];
    const title = (s: Listed) => `Phone/${s.area}/${s.screen}/${s.state}`;

    /** One shot: the picture when its screen settles, else what broke (with a picture of the screen, sealed). */
    const shoot = async (shot: Listed, mode: (typeof modes)[number], cold: boolean): Promise<Shot> => {
      const key = `${shot.world}/${shot.id}`;
      const at = Date.now();
      shell("logcat -c");
      if (cold) {
        shell(`am force-stop ${packageName}`);
        shell(`pm clear ${packageName}`);
        shell(`pm grant ${packageName} android.permission.POST_NOTIFICATIONS`);
      }
      shell(`am start -W -a android.intent.action.VIEW -d '${linkOf(shot, shot.id)}' ${packageName}`);
      const limit = (cold ? FIRST_SETTLE_MS : SETTLE_MS) + 10_000;
      let ended: Line | null = null;
      let firstError: string | null = null;
      while (!ended && Date.now() - at < limit) {
        await sleep(200);
        for (const line of appLines()) {
          const parsed = parseLine(line);
          if (!parsed) continue;
          if (parsed.kind === "error" && parsed.key === key) firstError ??= parsed.text;
          if ((parsed.kind === "settled" || parsed.kind === "stuck") && parsed.key === key) ended = parsed;
        }
        if (!ended && !shell(`pidof ${packageName}`)) {
          await sleep(500);
          if (!shell(`pidof ${packageName}`)) break;
        }
      }
      for (const line of appLines()) {
        log(`${mode.id} ${line}`);
        const parsed = parseLine(line);
        if (parsed?.kind !== "other") continue;
        const into = /^(api|auth)-missing /.test(parsed.text)
          ? missing
          : parsed.text.startsWith("fetch-blocked ")
            ? blocked
            : null;
        const what = parsed.text.split(" ").slice(0, 2).join(" ");
        const by = into === missing ? what : parsed.text;
        if (into) into.set(by, (into.get(by) ?? new Set()).add(into === missing ? title(shot) : shot.id));
      }
      if (ended?.kind === "settled" && ended.errors === 0) {
        const taken = await take();
        (cold ? timings.cold : timings.warm).push(Date.now() - at);
        return taken ? keep(taken.png) : { unstable: true };
      }
      const why =
        ended?.kind === "settled"
          ? `${ended.errors} errors: ${firstError ?? "see log.txt"}`
          : ended?.kind === "stuck"
            ? `stuck: ${ended.text}`
            : shell(`pidof ${packageName}`)
              ? `did not settle in ${Math.round(limit / 1000)} s`
              : "the app closed";
      const shotPng = keep(picture());
      broken.push(shotPng.hash);
      log(`${mode.id} BROKEN ${key} ${why}`);
      log(adb("logcat", "-d", "-t", "200", "-v", "brief", "*:W", "ReactNativeJS:V"));
      return { error: `${why}; picture ${shotPng.hash}` };
    };

    const life = { dead: 0 };
    /** The shots of one mode into `slots`, the app started again for each when `cold`. */
    const walk = async (
      list: Listed[],
      mode: (typeof modes)[number],
      slots: Map<string, Record<string, Shot>>,
      cold: boolean,
    ) => {
      shell(`cmd uimode night ${mode.theme === "dark" ? "yes" : "no"}`);
      // The system bars are the system's, not the app's: the status bar's layout moves between two boots of the same
      // emulator and the home handle's shade follows what is under it, so the clock, the icons and the handle are
      // hidden and the app draws under empty bars.
      shell("cmd statusbar send-disable-flag clock system-icons notification-icons home recents");
      await sleep(2000);
      for (const [id, result] of await walkShots(list, cold, life, (shot, fresh) => shoot(shot, mode, fresh))) {
        slots.set(id, { ...slots.get(id), [mode.id]: result });
      }
    };

    const byId = new Map(shots.map((s) => [s.id, {} as Record<string, Shot>]));
    // The first launch after the install kept the splash up longer and laid the app out without the navigation
    // bar's inset: it is opened once, unpictured.
    const warmUp = shots[0];
    if (warmUp) {
      shell(`am start -W -a android.intent.action.VIEW -d '${linkOf(warmUp, warmUp.id)}' ${packageName}`);
      await sleep(15_000);
      shell(`am force-stop ${packageName}`);
    }
    for (const mode of modes) await walk(shots, mode, byId, false);
    if (life.dead >= DEAD_AFTER)
      later.push(`The app did not start ${DEAD_AFTER} times in a row: the rest was not pictured.`);
    const storiesOf = (slots: Map<string, Record<string, Shot>>) =>
      shots
        .filter((s) => slots.has(s.id))
        .map((s) => ({
          id: s.id,
          title: `Phone/${s.area}/${s.screen}`,
          name: s.state,
          file: `apps/mobile/app/${s.route}`,
          tags: ["phone", `world:${s.world}`],
          shots: slots.get(s.id) ?? {},
        }));
    stories.push(...storiesOf(byId));

    const baseDir = values["base-dir"];
    if (baseDir) {
      const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Manifest;
      const baseFile = join(baseDir, "manifest.json");
      const base = existsSync(baseFile) ? read(baseFile) : null;
      const seen = [...new Bun.Glob("seen/*/manifest.json").scanSync(baseDir)].map((f) => read(join(baseDir, f)));
      const head: Manifest = { version: 1, commit: "", environment: env, modes, stories };
      const changed = compare(head, base, null, false, undefined, seen).changed;
      const again = new Map<string, Record<string, Shot>>();
      if (changed.length > AGAIN_MAX) {
        later.push(
          `${changed.length} pictures differ from main's: a sweeping change, so they were not taken a second time.`,
        );
        for (const s of stories) again.set(s.id, s.shots);
      } else if (changed.length) {
        const started2 = Date.now();
        for (const mode of modes) {
          const ids = new Set(changed.filter((c) => c.mode === mode.id).map((c) => c.story));
          if (ids.size)
            await walk(
              shots.filter((s) => ids.has(s.id)),
              mode,
              again,
              true,
            );
        }
        later.push(
          `${changed.length} pictures differ from main's and were taken a second time, each from a cold start, in ${((Date.now() - started2) / 60_000).toFixed(1)} min.`,
        );
      }
      mkdirSync(join(out, "again"), { recursive: true });
      const second: Manifest = {
        version: 1,
        commit: process.env.GITHUB_SHA ?? "local",
        environment: env,
        modes,
        stories: storiesOf(again),
      };
      writeFileSync(join(out, "again", "manifest.json"), `${JSON.stringify(second, null, 2)}\n`);
    }
  }

  const manifest: Manifest = {
    version: 1,
    commit: process.env.GITHUB_SHA ?? "local",
    environment: env,
    modes,
    stories: stories.sort((a, b) => a.id.localeCompare(b.id)),
  };
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(out, "broken.txt"), broken.map((h) => `${h}\n`).join(""));
  const all = stories.flatMap((s) => Object.values(s.shots));
  const count = {
    pictures: all.filter((s) => "hash" in s).length,
    unstable: all.filter((s) => "unstable" in s).length,
    broken: all.filter((s) => "error" in s).length,
  };
  const mean = (list: number[]) =>
    list.length ? (list.reduce((a, b) => a + b, 0) / list.length / 1000).toFixed(1) : "-";
  const minutes = ((Date.now() - started) / 60_000).toFixed(1);
  notes.push(
    `${stories.length} shots, ${count.pictures} pictures, ${count.unstable} unstable, ${count.broken} broken, in ${minutes} min on the device.`,
    `Seconds to a picture: ${mean(timings.cold)} from a cold start (${timings.cold.length}), ${mean(timings.warm)} from a link into the running app (${timings.warm.length}).`,
    // The emulator draws in software: a shader's pixels can differ on another processor.
    `Runner processor: ${cpus()[0]?.model ?? "unknown"}.`,
    ...later,
    ...(missing.size
      ? [
          "",
          "Not in the made-up workspace, asked for by these shots:",
          ...[...missing]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([m, by]) => `- ${m}: ${[...by].sort().join(", ")}`),
        ]
      : []),
    ...(blocked.size
      ? [
          "",
          "Requests that bypass the api, blocked (with how many shots made them):",
          ...[...blocked]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([m, by]) => `- ${m.slice("fetch-blocked ".length)}: ${by.size}`),
        ]
      : []),
  );
  writeFileSync(join(out, "notes.md"), `${notes.join("\n")}\n`);
  console.log(notes.join("\n"));
}
