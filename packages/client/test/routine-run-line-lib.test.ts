import { describe, expect, test } from "bun:test";
import { resources } from "@agenteschat/i18n";
import i18next, { type TFunction } from "i18next";
import type { RoutineRun } from "../src/api/types";
import { routineRunLine, routineRunsOf } from "../src/lib/routine-run-line";

const NOW = Date.parse("2026-12-09T23:40:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function translator(lng: string): TFunction {
  const i18n = i18next.createInstance();
  void i18n.init({ lng, fallbackLng: "en", resources, initAsync: false, interpolation: { escapeValue: false } });
  return i18n.t.bind(i18n) as TFunction;
}
const en = translator("en");

const run = (over: Partial<RoutineRun> = {}): RoutineRun => ({
  id: "rr-1",
  at: ago(3),
  status: "running",
  code: null,
  summary: "",
  brain: "claude_code",
  link: null,
  finishedAt: null,
  ...over,
});

describe("a routine run started from a conversation, on the reply that started it", () => {
  test("the reply's runs, ignoring anything that isn't one", () => {
    expect(routineRunsOf({ routineRuns: [{ routineId: "r-1", runId: "rr-1" }, { routineId: 3 }, null] })).toEqual([
      { routineId: "r-1", runId: "rr-1" },
    ]);
    expect(routineRunsOf({})).toEqual([]);
    expect(routineRunsOf(undefined)).toEqual([]);
  });

  test("at work: in line, working with its minutes, or waiting on what the badge names; Stop applies", () => {
    expect(routineRunLine(en, run({ status: "queued" }), NOW)).toMatchObject({
      tone: "queued",
      state: "in line",
      facts: [],
      atWork: true,
    });
    expect(routineRunLine(en, run(), NOW)).toMatchObject({
      tone: "working",
      state: "working",
      facts: ["3\u00a0min"],
      result: null,
      atWork: true,
    });
    expect(routineRunLine(en, run({ status: "waiting", approvalId: "a-1" }), NOW)).toMatchObject({
      tone: "waiting",
      state: "Waiting for your approval",
      atWork: true,
    });
  });

  test("once it reported: done in its time, and the way to what it found", () => {
    const link = { channelId: "c-1", threadId: null, messageId: "m-9" };
    const reported = run({ status: "reported", finishedAt: ago(1), link });
    expect(routineRunLine(en, reported, NOW)).toEqual({
      tone: "done",
      state: "done",
      facts: ["2\u00a0min"],
      result: link,
      atWork: false,
    });
    // Nothing new: done too, saying so, and nothing to open.
    const silent = routineRunLine(en, run({ status: "silent", finishedAt: ago(1), link }), NOW);
    expect(silent).toMatchObject({ tone: "done", facts: ["Nothing new, stayed quiet", "2\u00a0min"], result: null });
  });

  test("an end that isn't a report says why only when it says more than the badge", () => {
    const ended = (over: Partial<RoutineRun>) => routineRunLine(en, run({ finishedAt: ago(1), ...over }), NOW);
    expect(ended({ status: "failed", code: "budget_exceeded" })).toMatchObject({
      tone: "failed",
      state: "didn't finish",
      facts: ["This month's budget ran out"],
      atWork: false,
    });
    expect(ended({ status: "failed", code: "error" }).facts).toEqual([]);
    // Stopped by a person: its time; by a change to the routine: why too.
    expect(ended({ status: "canceled", code: "stopped" })).toMatchObject({
      tone: "stopped",
      state: "stopped",
      facts: ["2\u00a0min"],
    });
    const paused = ended({ status: "canceled", code: "paused" });
    expect(paused.facts).toEqual(["Stopped: the routine was paused", "2\u00a0min"]);
    // It never ran: the badge says so, why after it.
    expect(ended({ status: "skipped", code: "previous_running" })).toMatchObject({
      tone: "stopped",
      state: "Didn't run",
      facts: ["Skipped: the previous one was still running"],
    });
  });
});
