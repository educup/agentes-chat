import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { inPhase, phaseTeller } from "../src/brains/phase";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

const told = () => {
  const out: (string | null)[] = [];
  return { out, tell: phaseTeller((p) => out.push(p), { afterMs: 30, minMs: 40 }) };
};

test("a quick step says nothing: the bar keeps its line", async () => {
  const { out, tell } = told();
  await inPhase({ phase: tell }, "code", Promise.resolve());
  jest.advanceTimersByTime(80);
  expect(out).toEqual([]);
});

test("a long step goes out once it ran a while, and its end stays off until the line showed long enough", async () => {
  const { out, tell } = told();
  const work = Promise.withResolvers<void>();
  const done = inPhase({ phase: tell }, "code", work.promise);
  jest.advanceTimersByTime(29);
  expect(out).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(out).toEqual(["code"]);
  jest.advanceTimersByTime(15);
  work.resolve();
  await done;
  jest.advanceTimersByTime(24);
  expect(out).toEqual(["code"]);
  jest.advanceTimersByTime(1);
  expect(out).toEqual(["code", null]);
});

test("a step's end goes out even when its work failed, and the failure stays the caller's", async () => {
  const { out, tell } = told();
  const work = Promise.withResolvers<void>();
  const done = inPhase({ phase: tell }, "code", work.promise);
  jest.advanceTimersByTime(40);
  work.reject(new Error("offline"));
  await expect(done).rejects.toThrow("offline");
  jest.advanceTimersByTime(60);
  expect(out).toEqual(["code", null]);
});

test("no way to tell (an older engine's io): the work runs the same", async () => {
  expect(await inPhase({}, "code", Promise.resolve(7))).toBe(7);
});

test("the same step again while its end is held keeps the line, and its own end still goes out", async () => {
  const { out, tell } = told();
  const work = Promise.withResolvers<void>();
  const done = inPhase({ phase: tell }, "code", work.promise);
  jest.advanceTimersByTime(35);
  work.resolve();
  await done;
  await inPhase({ phase: tell }, "code", Promise.resolve());
  jest.advanceTimersByTime(80);
  expect(out).toEqual(["code", null]);
});
