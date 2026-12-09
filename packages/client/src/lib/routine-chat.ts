import { CHAT_LIMITS, type RegexRefusal, regexRefusal } from "@agenteschat/tokens/routines";
import type { ChatAuthorKind, ChatRoutineFilter, RoutineEvent } from "../api/types";

/**
 * An in-chat trigger's filters in the form (web and phone, ADR 0284): the engine's defaults
 * (packages/engine/src/routine-chat.ts), what typed text holds, and when the editor may ask for last week's count.
 */

export { CHAT_LIMITS, type RegexRefusal, regexRefusal };

export const CHAT_EVENTS: readonly RoutineEvent[] = ["chat.message", "chat.reaction"];
export const isChatEvent = (event: RoutineEvent) => CHAT_EVENTS.includes(event);

export const CHAT_AUTHOR_KINDS: readonly ChatAuthorKind[] = ["person", "agent", "any"];

/** Keep a legacy app-only setting visible until its editor chooses an eligible author. */
export const chatAuthorOptions = (current: ChatAuthorKind) =>
  current === "app" ? [...CHAT_AUTHOR_KINDS, current] : CHAT_AUTHOR_KINDS;

export const DEFAULT_CHAT_FILTER: ChatRoutineFilter = {
  channelIds: [],
  authors: "person",
  people: [],
  contains: [],
  startsWith: "",
  regex: "",
  mentions: { userIds: [], agentIds: [], roleIds: [], ownAgent: false },
  emojis: [],
  onMessagesOf: "anyone",
};

/** A routine's filter, or the defaults. */
export const chatFilterOf = (filter?: Partial<ChatRoutineFilter> | null): ChatRoutineFilter => ({
  ...DEFAULT_CHAT_FILTER,
  ...filter,
  mentions: { ...DEFAULT_CHAT_FILTER.mentions, ...filter?.mentions },
});

export const sameChatFilter = (a: ChatRoutineFilter, b: ChatRoutineFilter) =>
  JSON.stringify(chatFilterOf(a)) === JSON.stringify(chatFilterOf(b));

/** Typed text → words or phrases, one per comma or line, each up to `CHAT_LIMITS.wordChars`. */
export function splitWords(text: string) {
  const all = text
    .split(/[,\n]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    valid: all.filter((p) => p.length <= CHAT_LIMITS.wordChars),
    invalid: all.filter((p) => p.length > CHAT_LIMITS.wordChars),
  };
}

const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;
/** Typed text → emojis (spaces or commas between them). */
export function splitEmojis(text: string) {
  const all = text
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const ok = (p: string) => EMOJI.test(p) && p.length <= 16;
  return { valid: all.filter(ok), invalid: all.filter((p) => !ok(p)) };
}

/** The filter's own problem the form shows before saving, or null: the regular expression's refusal. */
export const chatRegexProblem = (filter: ChatRoutineFilter): RegexRefusal | null =>
  filter.regex ? regexRefusal(filter.regex) : null;

/** Whether the trigger can be saved as it is: a channel, an emoji for a reaction, a regular expression that passes. */
export const chatReady = (event: RoutineEvent, filter: ChatRoutineFilter) =>
  filter.authors !== "app" &&
  filter.channelIds.length > 0 &&
  filter.channelIds.length <= CHAT_LIMITS.channels &&
  (event !== "chat.reaction" || filter.emojis.length > 0) &&
  chatRegexProblem(filter) === null;

/** What the editor asks for "would have fired N times last week" (null: not yet, the trigger isn't ready). */
export const chatPreviewInput = (agentId: string, event: RoutineEvent, filter: ChatRoutineFilter) =>
  agentId && isChatEvent(event) && chatReady(event, filter) ? { agentId, event, chat: filter } : null;
