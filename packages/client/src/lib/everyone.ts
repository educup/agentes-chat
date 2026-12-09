import { everyoneWord, isEveryoneWord } from "@agenteschat/i18n/everyone";
import { mentionTarget, storedPersonMentions } from "./directory";
import { mentionsHandle } from "./markdown";
import { can } from "./permissions";

export { everyoneWord, isEveryoneWord };

/**
 * Whether the "@" list offers the mention of everyone (`@todos`), the server's rule (`insertMessageWithRuns`): the
 * person may `mention_everyone`, anywhere but a DM. The server checks it.
 */
export const offersEveryone = (org: { permissions?: readonly string[] } | null | undefined, dm: boolean) =>
  !dm && can(org, "mention_everyone");

/** The reader's word when what follows "@" starts it ("" too), else null: the list's first entry. */
export function everyoneSuggestion(query: string, locale: string): string | null {
  const word = everyoneWord(locale);
  return word.startsWith(query.toLowerCase()) ? word : null;
}

/** Whether `@handle` in a message is its mention of everyone (a word of any language, with `meta.mentionsEveryone`). */
export const isEveryoneMention = (meta: Record<string, unknown> | null | undefined, handle: string) =>
  meta?.mentionsEveryone === true && isEveryoneWord(handle);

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
  },
  handle?: string | null,
  agentById?: (id: string) => MentionedAgent | undefined,
  /** The reader: where the message's stored people decide (`storedPersonMentions`), they must be among them. */
  readerId?: string | null,
) => {
  if (message.meta?.mentionsEveryone === true) return true;
  if (!handle || !mentionsHandle(message.body, handle)) return false;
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
