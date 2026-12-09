import { everyoneWord, isEveryoneWord, LEGACY_EVERYONE_WORDS } from "@agenteschat/i18n/everyone";
import { type MentionFind, mentionAt } from "./directory";
import { mentionsHandle } from "./markdown";
import { can } from "./permissions";

export { everyoneWord, isEveryoneWord };

/**
 * Whether the "@" list offers the mention of everyone (`@todos`), the server's rule (`insertMessageWithRuns`): the
 * person may `mention_everyone`, anywhere but a DM. The server checks it.
 */
export const offersEveryone = (org: { permissions?: readonly string[] } | null | undefined, dm: boolean) =>
  !dm && can(org, "mention_everyone");

/** The reader's word when typing its prefix or the exact alias, for the list's first entry. */
export function everyoneSuggestion(
  query: string,
  locale: string,
  isHeld: (handle: string) => boolean = () => false,
): string | null {
  const word = everyoneWord(locale);
  const typed = query.toLowerCase();
  if (isEveryoneWord(typed) && isHeld(typed)) return null;
  if (typed === "all") return isHeld(word) ? typed : word;
  return !isHeld(word) && word.startsWith(typed) ? word : null;
}

/** Whether `@handle` in a message is its mention of everyone (a word of any language, with `meta.mentionsEveryone`). */
export const isEveryoneMention = (meta: Record<string, unknown> | null | undefined, handle: string) =>
  meta?.mentionsEveryone === true &&
  (Array.isArray(meta.everyoneWords)
    ? meta.everyoneWords.includes(handle.toLowerCase())
    : LEGACY_EVERYONE_WORDS.includes(handle.toLowerCase()));

/**
 * Whether a message is a mention of its reader (its row's highlight, unread): a mention of everyone, or, whenever it
 * stored people (whom the server told), the reader among them, whatever its words say now. An older server's message
 * stored nobody: its `@handle` of the reader's as the one resolver reads it (`mentionAt` with `find`): an agent it stored
 * that had that handle, or a handle a personal agent gave up, is never the reader's, as on its chip.
 */
export const mentionsReader = (
  message: {
    body: string;
    meta?: Record<string, unknown> | null;
    mentionedAgentIds?: readonly string[];
    mentionedUserIds?: readonly string[];
    createdAt?: string;
  },
  handle?: string | null,
  find?: MentionFind<MentionedAgent, { userId: string; joinedAt?: string }>,
  readerId?: string | null,
) => {
  if (message.meta?.mentionsEveryone === true) return true;
  if (readerId && Array.isArray(message.mentionedUserIds)) return message.mentionedUserIds.includes(readerId);
  if (!handle || !mentionsHandle(message.body, handle)) return false;
  if (!find) return true;
  // The chip's own answer (`mentionAt`): the agent it stored, a ceded handle or a person who joined later is never the
  // reader, so the row, unread and the chip agree.
  const hit = mentionAt(message, handle, find);
  return !!readerId && hit?.person?.userId === readerId;
};

type MentionedAgent = {
  id: string;
  handle: string;
  previousHandles?: string[];
  cededHandles?: string[];
  scope?: string;
  former?: unknown;
};
