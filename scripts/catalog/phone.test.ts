import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHOTS } from "../../apps/mobile/pictures/screens";
import { pageCards } from "../../apps/mobile/pictures/worlds";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "../../apps/web/test/fake-api";
import { linkOf, modeOf, NOT_STARTED, parseLine, revisionOf, shotId, shotsOf, walkShots } from "./phone";
import { suiteOf } from "./suites";

const root = join(import.meta.dir, "../..");

test("a shot's id, mode and link", () => {
  expect(shotId({ area: "AI accounts", screen: "Agent profile", state: "Not found (bad id)" })).toBe(
    "phone-ai-accounts-agent-profile--not-found-bad-id",
  );
  expect(modeOf(780, 320, "dark")).toBe("dark-390");
  expect(modeOf(1080, 420, "light")).toBe("light-411");
  expect(linkOf({ path: "/", world: "team" }, "phone-x--y")).toBe("agenteschat:///?pictures=team/phone-x--y");
  expect(linkOf({ path: "/channel-members?channelId=c1", world: "team" }, "i")).toBe(
    "agenteschat:///channel-members?channelId=c1&pictures=team/i",
  );
});

test("the emulator's version", () => {
  expect(revisionOf("Pkg.Desc = Android Emulator\nPkg.Revision=37.3.10\n")).toBe("37.3.10");
  expect(revisionOf("Pkg.Desc = Android Emulator\n")).toBeNull();
});

test("the app's lines", () => {
  expect(parseLine("12-06 10:00 I ReactNativeJS: '[pictures] settled team/phone-a--b errors=0'")).toEqual({
    kind: "settled",
    key: "team/phone-a--b",
    errors: 0,
  });
  expect(parseLine("[pictures] stuck team/x path /sign-in")).toEqual({
    kind: "stuck",
    key: "team/x",
    text: "path /sign-in",
  });
  expect(parseLine("[pictures] api-missing machines.list")).toEqual({
    kind: "other",
    text: "api-missing machines.list",
  });
  expect(parseLine("anything else")).toBeNull();
});

describe("the list of shots", () => {
  const shots = shotsOf(SHOTS);

  test("ids are unique and every route file exists", () => {
    expect(new Set(shots.map((s) => s.id)).size).toBe(shots.length);
    for (const s of shots) expect(existsSync(join(root, "apps/mobile/app", s.route))).toBe(true);
  });

  test("a glob narrows it by id or by title", () => {
    expect(shotsOf(SHOTS, "Phone/Chat/**").length).toBeGreaterThan(0);
    expect(shotsOf(SHOTS, "phone-nothing-*")).toEqual([]);
  });
});

test("a page of messages hands over its cards' approvals before it returns, as the server's include=cards", async () => {
  const api = createFakeApi(seedState());
  pageCards(api);
  const order: string[] = [];
  const page = await api.chat.messages(ORG_ID, ENG_ID, {
    onCards: (cards) => order.push(`cards ${(cards.approvals ?? []).map((a) => a.id).join(",")}`),
  });
  order.push("page");
  expect(page.some((m) => m.meta?.approvalId === "ap-merge")).toBe(true);
  expect(order).toEqual(["cards ap-merge", "page"]);
  expect(await api.chat.messages(ORG_ID, ENG_ID)).toEqual(page);
});

test("the phone suite", () => {
  expect(suiteOf("phone").manifest).toBe("phone-picture-manifest");
  expect(suiteOf().name).toBe("web");
  expect(() => suiteOf("desktop")).toThrow("--suite desktop");
});

test("no store build names the made-up workspace's flag", () => {
  const workflows = join(root, ".github/workflows");
  const naming = readdirSync(workflows).filter((f) =>
    readFileSync(join(workflows, f), "utf8").includes("EXPO_PUBLIC_PICTURES"),
  );
  // ci.yml sets it only to see it refused.
  expect(naming.filter((f) => f !== "phone.yml" && f !== "ci.yml")).toEqual([]);
  expect(readFileSync(join(root, "apps/mobile/eas.json"), "utf8")).not.toContain("EXPO_PUBLIC_PICTURES");
});

test("the flag is refused in a store build and in any EAS build, where a preview build goes to testers", () => {
  const load = (env: Record<string, string>) =>
    Bun.spawnSync(["node", "-e", "require('./metro.config.js')"], {
      cwd: join(root, "apps/mobile"),
      env: { ...process.env, EAS_BUILD: "", EXPO_PUBLIC_PICTURES: "1", ...env },
      stderr: "pipe",
    });
  for (const env of [{ APP_VARIANT: "production" }, { APP_VARIANT: "preview", EAS_BUILD: "true" }]) {
    const refused = load(env);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("EXPO_PUBLIC_PICTURES=1 is for picture builds");
  }
  expect(load({ APP_VARIANT: "preview" }).exitCode).toBe(0);
});

describe("a walk", () => {
  const list = ["a", "b", "c", "d", "e"].map((id) => ({ id, world: "team" }));
  const picture = { hash: "h", width: 1, height: 1 };

  test("one cold start per world, again after a broken shot and for a sheet", async () => {
    const fresh: string[] = [];
    const sheet = [...list.slice(0, 2), { id: "s", world: "team", sheet: true as const }, ...list.slice(2)];
    await walkShots(sheet, false, { dead: 0 }, async (shot, cold) => {
      if (cold) fresh.push(shot.id);
      return shot.id === "c" ? { error: "the app closed" } : picture;
    });
    expect(fresh).toEqual(["a", "s", "c", "d"]);
  });

  test("an app that does not start: three cold starts, then the rest is not pictured, in the next walk too", async () => {
    const life = { dead: 0 };
    let tried = 0;
    const dead = async () => {
      tried++;
      return { error: "did not settle in 70 s" };
    };
    const first = await walkShots(list, false, life, dead);
    expect(tried).toBe(3);
    expect(first.get("d")).toEqual({ error: NOT_STARTED });
    expect((await walkShots(list, true, life, dead)).get("a")).toEqual({ error: NOT_STARTED });
    expect(tried).toBe(3);
  });

  test("a picture between broken cold starts starts the count again", async () => {
    let n = 0;
    const results = await walkShots(list, true, { dead: 0 }, async () => (n++ % 3 === 2 ? picture : { error: "x" }));
    expect([...results.values()].filter((r) => "error" in r && r.error === NOT_STARTED)).toEqual([]);
  });
});
