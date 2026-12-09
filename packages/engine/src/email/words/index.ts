import { type AppLocale, type LocaleCatalog, localeEntry, resolveLocale } from "@agenteschat/i18n/locale";
import { deepMerge } from "@agenteschat/i18n/tree";
import { en, type Words } from "./en";
import { words as es } from "./es";

export type { Words };

type DeepPartial<T> = { [K in keyof T]?: T[K] extends (...args: never[]) => unknown ? T[K] : DeepPartial<T[K]> };
/** A translation of the emails: any word group or word English has, in the same shape. */
export type EmailWords = DeepPartial<Words>;

/** Every language's translation as written (`bun run i18n:status` counts them). */
export const WORDS: LocaleCatalog<EmailWords> = {
  en,
  es,
};

/** The emails' words in `locale`, English where it has none. */
export const wordsFor = (locale: AppLocale): Words =>
  locale === "en" ? en : deepMerge(en, localeEntry(WORDS, resolveLocale(locale)));
