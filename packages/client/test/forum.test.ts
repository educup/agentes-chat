import { expect, test } from "bun:test";
import type { Message } from "../src/api/types";
import {
  actionLinks,
  defaults,
  type ForumPost,
  needsConfirmation,
  postOf,
  safeLink,
  tagTone,
  validPost,
  visiblePosts,
} from "../src/lib/forum";

const post: ForumPost = {
  title: "Plan",
  priority: "normal",
  pinned: false,
  status: "open",
  tags: ["Design"],
  fields: {},
  solutionId: null,
  assigneeId: null,
  templateId: null,
};
const root = (id: string, patch: Partial<ForumPost> = {}): Message => ({
  id,
  body: "Draft",
  channelId: "channel",
  threadId: null,
  createdAt: "2026-01-01",
  agentRunId: null,
  author: { type: "person", id: "member" },
  mentionedAgentIds: [],
  meta: { forum: { ...post, ...patch } },
});
test("pins lead across pages and combined filters keep only matching unread roots", () => {
  const a = root("a", { priority: "high", assigneeId: "member" });
  const b = root("b", { pinned: true });
  const messages = [a, b, a, { ...a, id: "reply", threadId: "a" }];
  const unread = new Set(["a"]);
  expect(visiblePosts(messages, defaults, unread).map((x) => x.m.id)).toEqual(["b", "a"]);
  expect(
    visiblePosts(
      messages,
      { ...defaults, search: "dRaFt", priority: "high", tag: "Design", unread: true, assignee: "member" },
      unread,
    ).map((x) => x.m.id),
  ).toEqual(["a"]);
  expect(postOf({ ...a, deletedAt: "today" })).toBeNull();
  expect(tagTone("Design")).toBe(tagTone("Design"));
});
test("a required template field cannot be blank or belong to a different template", () => {
  const settings = {
    layout: "forum" as const,
    tags: [],
    rules: [],
    templates: [{ id: "t", name: "Idea", fields: [{ id: "why", label: "Why", required: true }] }],
  };
  const draft = { title: "Idea", content: "Proposal", templateId: "t" };
  expect(validPost({ ...draft, templateId: undefined }, settings)).toBe(false);
  expect(validPost({ ...draft, fields: { why: "  " } }, settings)).toBe(false);
  expect(validPost({ ...draft, templateId: "removed" }, settings)).toBe(false);
  expect(validPost({ ...draft, fields: { why: "Clearer" } }, settings)).toBe(true);
});
test("resolution and selecting a solution both require external confirmation", () => {
  const linked = { ...post, externalId: "case" };
  expect(needsConfirmation(linked, { status: "resolved" })).toBe(true);
  expect(needsConfirmation(linked, { solutionId: "reply" })).toBe(true);
  expect(needsConfirmation(linked, { status: "in_progress" })).toBe(false);
  expect(needsConfirmation(post, { status: "resolved" })).toBe(false);
});
test("approval links only open HTTPS pages without embedded credentials", () => {
  for (const url of ["javascript:void(0)", "http://example.com", "https://a:b@example.com", "//example.com"])
    expect(safeLink(url)).toBeUndefined();
  const valid = { label: "Review", url: "https://example.com/review" };
  for (const suffix of ["?token=example", "#example"])
    expect(actionLinks({ ...root("r"), meta: { actions: [{ ...valid, url: valid.url + suffix }] } })).toEqual([]);
  expect(
    actionLinks({ ...root("r"), meta: { actions: [null, valid, { url: "javascript:void(0)", label: "Bad" }] } }),
  ).toEqual([valid]);
});
