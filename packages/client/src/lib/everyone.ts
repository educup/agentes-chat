import { everyoneWord, isEveryoneWord, LEGACY_EVERYONE_WORDS } from "@agenteschat/i18n/everyone";
import { mentionTarget, plainMentionsOf, storedPersonMentions } from "./directory";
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
 * Whether a message is a mention of its reader: their `@handle`, or a mention of everyone. `agentById`: an `@handle`
 * the message stored as an agent (`mentionTarget`, a personal agent's handle a person took since, ADR 0283 §3) is that
 * agent's, never the reader's.
 */
export const mentionsReader = (
  message: {
    body: string;
    meta?: Record<string, unknown> | null;
    mentionedAgentIds?: readonly string[];
    mentionedUserIds?: readonly string[];
    plainMentions?: readonly string[];
  },
  handle?: string | null,
  agentById?: (id: string) => MentionedAgent | undefined,
  /** The reader: where the message's stored people decide (`storedPersonMentions`), they must be among them. */
  readerId?: string | null,
) => {
  if (message.meta?.mentionsEveryone === true) return true;
  // Whenever the message stored people (whom the server told), they decide, whatever its words say now: a handle the
  // reader changed since never takes the mention away, and one of theirs another person held then never gives it.
  if (readerId && Array.isArray(message.mentionedUserIds)) return message.mentionedUserIds.includes(readerId);
  if (!handle || !mentionsHandle(message.body, handle)) return false;
  // A handle of the reader's a personal agent held when this was written named that agent, never the reader.
  if (plainMentionsOf(message).has(handle.replace(/^@/, "").toLowerCase())) return false;
  if (agentById && message.mentionedAgentIds?.length && mentionTarget(message, handle, agentById)) return false;
  const stored = agentById ? storedPersonMentions(message, agentById) : null;
  return !stored || (!!readerId && stored.includes(readerId));
};

type MentionedAgent = {
  id: string;
  handle: string;
  previousHandles?: string[];
  cededHandles?: string[];
  scope?: string;
  former?: unknown;
};
