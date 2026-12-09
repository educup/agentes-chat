import { everyoneWord, isEveryoneWord, LEGACY_EVERYONE_WORDS } from "@agenteschat/i18n/everyone";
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

/** Whether a message is a mention of its reader: their `@handle`, or a mention of everyone. */
export const mentionsReader = (
  message: { body: string; meta?: Record<string, unknown> | null },
  handle?: string | null,
) => message.meta?.mentionsEveryone === true || (!!handle && mentionsHandle(message.body, handle));
