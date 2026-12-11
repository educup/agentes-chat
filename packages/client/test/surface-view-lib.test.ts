import { expect, test } from "bun:test";
import { ApiError } from "../src/api/http";
import { viewEnd, viewRefsOf, viewSlug } from "../src/lib/surface-view";

test("meta.views keeps each known view, a task only with its number", () => {
  const meta = {
    views: [
      { kind: "board", id: "org-1" },
      { kind: "task", id: "task-1", number: 12 },
      { kind: "task", id: "task-2" },
      { kind: "screen", id: "agent-1" },
      { kind: "map", id: "x" },
      { kind: "board" },
      null,
    ],
  };
  expect(viewRefsOf(meta)).toEqual([
    { kind: "board", id: "org-1" },
    { kind: "task", id: "task-1", number: 12 },
    { kind: "screen", id: "agent-1" },
  ]);
  expect(viewRefsOf({})).toEqual([]);
  expect(viewRefsOf({ views: "board" })).toEqual([]);
  expect(viewRefsOf(null)).toEqual([]);
});

test("a page's end: a link already used for what it is for is done, one that ran out is gone, a page that ran out closed", () => {
  expect(viewEnd(new ApiError(409, "view.done", ""), false)).toBe("done");
  expect(viewEnd(new ApiError(409, "view.done", ""), true)).toBe("done");
  expect(viewEnd(new ApiError(404, "view.gone", ""), false)).toBe("gone");
  expect(viewEnd(new ApiError(404, "view.gone", ""), true)).toBe("closed");
  expect(viewEnd(new ApiError(409, "view.opened", ""), false)).toBeNull();
  expect(viewEnd(new Error("offline"), false)).toBeNull();
});

test("a view's path names its kind as the server mints it", () => {
  expect(viewSlug("connect_ai")).toBe("connect-ai");
  expect(viewSlug("board")).toBe("board");
});
