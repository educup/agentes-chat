import { describe, expect, test } from "bun:test";
import {
  arrivalSteps,
  asksForAi,
  paidSteps,
  permissionCount,
  permissionPages,
  photosAsked,
  roomFor,
  TOUR_PAGES,
} from "../../src/features/arrival/logic";
import { markKey, parseMarks, withArrival, withoutArrival, withStepDone } from "../../src/features/arrival/marks";

/*
 * The welcome on the phone after arriving in a workspace (ADR 0264's addendum): which sheets open and in what order,
 * which of the system's questions get a page, and the mark that keeps an arrival until its welcome is over.
 */

describe("the welcome's order", () => {
  test("the AI first (when asked), then the photo, the system's questions and the tour", () => {
    expect(arrivalSteps({ ai: true, permissions: ["mic"] })).toEqual(["ai", "photo", "permissions", "tour"]);
    expect(arrivalSteps({ ai: false, permissions: ["mic", "location"] })).toEqual(["photo", "permissions", "tour"]);
    // Every question answered already: no page for them.
    expect(arrivalSteps({ ai: false, permissions: [] })).toEqual(["photo", "tour"]);
  });

  test("an app closed in the middle picks up where it was: the sheets already seen don't open again", () => {
    expect(arrivalSteps({ ai: true, permissions: ["mic"], done: ["ai", "photo"] })).toEqual(["permissions", "tour"]);
    expect(arrivalSteps({ ai: false, permissions: [], done: ["photo", "tour"] })).toEqual([]);
  });

  test("a plan that turns on later opens the same two sheets, the AI only while the team has none", () => {
    expect(paidSteps(true)).toEqual(["ai", "photo"]);
    expect(paidSteps(false)).toEqual(["photo"]);
  });

  test("the AI sheet: never on a billing hold, never while the team thinks, only to who may connect one", () => {
    expect(asksForAi({ held: false, thinks: false, mayConnect: true })).toBe(true);
    expect(asksForAi({ held: true, thinks: false, mayConnect: true })).toBe(false);
    expect(asksForAi({ held: false, thinks: true, mayConnect: true })).toBe(false);
    expect(asksForAi({ held: false, thinks: false, mayConnect: false })).toBe(false);
    // Still reading the AI status: the welcome waits, its first sheet never changes under the person.
    expect(asksForAi({ held: false, thinks: undefined, mayConnect: true })).toBeUndefined();
    // A hold needs no AI status to know.
    expect(asksForAi({ held: true, thinks: undefined, mayConnect: true })).toBe(false);
  });

  test("a sheet waits while the first run, the sign-in, an invitation, an import or Connect an AI is in front", () => {
    for (const busy of [
      "/connect-ai",
      "/connect-ai/plan",
      "/onboarding/name",
      "/sign-in",
      "/invite/abc",
      "/join",
      "/new-agent/import",
    ])
      expect({ busy, room: roomFor(busy) }).toEqual({ busy, room: false });
    for (const free of ["/", "/chat/c1", "/agents", "/connectors", "/invite-people"])
      expect({ free, room: roomFor(free) }).toEqual({ free, room: true });
  });

  test("the tour has seven pages, everything ready the last", () => {
    expect(TOUR_PAGES).toHaveLength(7);
    expect(TOUR_PAGES[0]).toBe("hello");
    expect(TOUR_PAGES.at(-1)).toBe("ready");
  });
});

describe("the system's questions", () => {
  const never = { mic: "undetermined", photos: "undetermined", location: "undetermined" } as const;

  test("only the ones the system has never asked, in order: the microphone, the photos, the location", () => {
    expect(permissionPages({ answers: never, shown: [], os: "ios" })).toEqual(["mic", "photos", "location"]);
    // An answer, yes or no, is the person's: never asked again.
    expect(
      permissionPages({
        answers: { mic: "granted", photos: "denied", location: "undetermined" },
        shown: [],
        os: "ios",
      }),
    ).toEqual(["location"]);
  });

  test("once per phone: a page already shown (answered or put away) never comes back", () => {
    expect(permissionPages({ answers: never, shown: ["mic", "location"], os: "ios" })).toEqual(["photos"]);
  });

  test("only the iPhone reads the photos (its attach panel's library): no photos page on Android, any version", () => {
    expect(photosAsked("ios")).toBe(true);
    expect(photosAsked("android")).toBe(false);
    expect(permissionPages({ answers: never, shown: [], os: "android" })).toEqual(["mic", "location"]);
    expect(permissionPages({ answers: never, shown: [], os: "ios" })).toEqual(["mic", "photos", "location"]);
  });

  test("the page counts only while more than one is asked", () => {
    expect(permissionCount(0, 3)).toEqual({ n: 1, total: 3 });
    expect(permissionCount(2, 3)).toEqual({ n: 3, total: 3 });
    expect(permissionCount(0, 1)).toBeNull();
  });
});

describe("the arrival's mark", () => {
  const key = markKey("u1", "o1");

  test("marked once per person and workspace, from the first run by default", () => {
    const marks = withArrival({}, key, { agentId: "a1", area: "support", plan: "Equipe" });
    expect(marks[key]).toEqual({ from: "created", agentId: "a1", area: "support", plan: "Equipe", done: [] });
    expect(withArrival({}, markKey("u1", "o2"), { from: "invited" })[markKey("u1", "o2")]).toEqual({
      from: "invited",
      done: [],
    });
  });

  test("marked again, it keeps the sheets it saw and takes what is new", () => {
    const seen = withStepDone(withArrival({}, key, {}), key, "photo");
    expect(withArrival(seen, key, { agentId: "a2" })[key]).toEqual({ from: "created", agentId: "a2", done: ["photo"] });
  });

  test("each sheet seen is kept once, in the welcome's order; the end takes the mark away", () => {
    let marks = withArrival({}, key, {});
    marks = withStepDone(marks, key, "tour");
    marks = withStepDone(marks, key, "ai");
    marks = withStepDone(marks, key, "ai");
    expect(marks[key]?.done).toEqual(["ai", "tour"]);
    // Nothing to keep for an arrival that isn't marked.
    expect(withStepDone(marks, markKey("u9", "o9"), "ai")).toBe(marks);
    expect(withoutArrival(marks, key)).toEqual({});
  });

  test("read leniently: anything unknown dropped", () => {
    expect(parseMarks('["u1:o1"]')).toEqual({});
    expect(parseMarks(null)).toEqual({});
    expect(parseMarks("not json")).toEqual({});
    expect(
      parseMarks(JSON.stringify({ "u1:o1": { from: "invited", done: ["photo", "nope"], plan: 3 }, bad: "x" })),
    ).toEqual({ "u1:o1": { from: "invited", done: ["photo"] } });
    // A plan on with no name known stays known: its row says "Plan on".
    expect(parseMarks(JSON.stringify({ k: { plan: "" } }))).toEqual({ k: { from: "created", plan: "", done: [] } });
  });
});
