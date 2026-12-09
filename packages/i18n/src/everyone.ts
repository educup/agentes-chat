import type { AppLocale } from "./locale";

/**
 * The mention of everyone in a conversation (Discord's `@everyone`), one word per language: each person types and
 * reads their own, and the message stores which aliases actually mentioned everyone. Any language's
 * word works for anyone. Changing one leaves old messages' word as plain text.
 */
export const EVERYONE_WORD: Record<AppLocale, string> = {
  en: "everyone",
  "pt-BR": "todos",
  es: "todos",
  fr: "tous",
  de: "alle",
  it: "tutti",
  nl: "iedereen",
  ja: "全員",
  ko: "모두",
  "zh-Hans": "所有人",
  id: "semua",
  tr: "herkes",
  pl: "wszyscy",
  ru: "все",
};

export const LEGACY_EVERYONE_WORDS: readonly string[] = [...new Set(Object.values(EVERYONE_WORD))];
export const EVERYONE_WORDS: readonly string[] = [...LEGACY_EVERYONE_WORDS, "all"];

/** The word a reader of `locale` types and sees (English for a language without one). */
export const everyoneWord = (locale: string): string => EVERYONE_WORD[locale as AppLocale] ?? EVERYONE_WORD.en;

export const isEveryoneWord = (word: string): boolean => EVERYONE_WORDS.includes(word.toLowerCase());
