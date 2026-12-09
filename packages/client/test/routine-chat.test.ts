import { expect, test } from "bun:test";
import {
  chatAuthorOptions,
  chatFilterOf,
  chatPreviewInput,
  chatReady,
  chatRegexProblem,
  sameChatFilter,
  splitEmojis,
  splitWords,
} from "../src/lib/routine-chat";

const CHANNEL = "00000000-0000-4000-8000-000000000001";

test("typed words go by comma or line, emojis by space; what isn't one is said", () => {
  expect(splitWords("urgente, fora do ar\nincidente")).toEqual({
    valid: ["urgente", "fora do ar", "incidente"],
    invalid: [],
  });
  expect(splitWords("x".repeat(101)).invalid).toHaveLength(1);
  expect(splitEmojis("👍 🚀, ok")).toEqual({ valid: ["👍", "🚀"], invalid: ["ok"] });
});

test("the form saves and previews only a trigger that can fire", () => {
  const empty = chatFilterOf(null);
  expect(chatReady("chat.message", empty)).toBe(false);
  const one = chatFilterOf({ channelIds: [CHANNEL] });
  expect(chatReady("chat.message", one)).toBe(true);
  // A reaction needs an emoji.
  expect(chatReady("chat.reaction", one)).toBe(false);
  expect(chatReady("chat.reaction", { ...one, emojis: ["🚀"] })).toBe(true);
  // A regular expression the server would refuse holds the form back, with its reason.
  expect(chatRegexProblem({ ...one, regex: "(a+)+" })).toBe("unsafe");
  expect(chatReady("chat.message", { ...one, regex: "(a+)+" })).toBe(false);
  expect(chatPreviewInput("", "chat.message", one)).toBeNull();
  expect(chatPreviewInput("agent-1", "chat.message", one)).toEqual({
    agentId: "agent-1",
    event: "chat.message",
    chat: one,
  });
  expect(chatPreviewInput("agent-1", "issue.created", one)).toBeNull();
});

test("a stored filter fills the defaults, and compares as the same", () => {
  const stored = chatFilterOf({ channelIds: [CHANNEL], mentions: { ownAgent: true } as never });
  expect(stored.authors).toBe("person");
  expect(stored.mentions).toEqual({ userIds: [], agentIds: [], roleIds: [], ownAgent: true });
  expect(sameChatFilter(stored, chatFilterOf({ ...stored }))).toBe(true);
  expect(sameChatFilter(stored, { ...stored, contains: ["x"] })).toBe(false);
});

test("a legacy app-only filter stays visible until the editor picks an eligible author", () => {
  const legacy = chatFilterOf({ channelIds: [CHANNEL], authors: "app" });
  expect(chatAuthorOptions(legacy.authors)).toContain("app");
  expect(chatAuthorOptions("person")).not.toContain("app");
  expect(chatReady("chat.message", legacy)).toBe(false);
  expect(chatPreviewInput("agent-1", "chat.message", legacy)).toBeNull();
});
