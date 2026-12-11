import shippedLocales from "./shipped-locales.json" with { type: "json" };

/**
 * The app's languages (ADR 0122). English is the source and per-key fallback. The fork ships a subset of the upstream registry.
 * `weekStart` (0 Sunday, 1 Monday, CLDR) is stored because Firefox has no `Intl.Locale.getWeekInfo`. `script` drives
 * the font rules and the typography checks.
 */
export const LOCALES = [
  { code: "en", native: "English", english: "English", intl: "en-US", weekStart: 0, script: "latin", ready: true },
  {
    code: "pt-BR",
    native: "Português (Brasil)",
    english: "Portuguese (Brazil)",
    intl: "pt-BR",
    weekStart: 0,
    script: "latin",
    ready: true,
  },
  { code: "es", native: "Español", english: "Spanish", intl: "es", weekStart: 1, script: "latin", ready: true },
  { code: "fr", native: "Français", english: "French", intl: "fr-FR", weekStart: 1, script: "latin", ready: true },
  { code: "de", native: "Deutsch", english: "German", intl: "de-DE", weekStart: 1, script: "latin", ready: true },
  { code: "it", native: "Italiano", english: "Italian", intl: "it-IT", weekStart: 1, script: "latin", ready: true },
  { code: "nl", native: "Nederlands", english: "Dutch", intl: "nl-NL", weekStart: 1, script: "latin", ready: true },
  { code: "ja", native: "日本語", english: "Japanese", intl: "ja-JP", weekStart: 0, script: "cjk", ready: true },
  { code: "ko", native: "한국어", english: "Korean", intl: "ko-KR", weekStart: 0, script: "cjk", ready: true },
  {
    code: "zh-Hans",
    native: "简体中文",
    english: "Chinese (Simplified)",
    intl: "zh-CN",
    weekStart: 0,
    script: "cjk",
    ready: true,
  },
  {
    code: "id",
    native: "Bahasa Indonesia",
    english: "Indonesian",
    intl: "id-ID",
    weekStart: 0,
    script: "latin",
    ready: true,
  },
  { code: "tr", native: "Türkçe", english: "Turkish", intl: "tr-TR", weekStart: 1, script: "latin", ready: true },
  { code: "pl", native: "Polski", english: "Polish", intl: "pl-PL", weekStart: 1, script: "latin", ready: true },
  { code: "ru", native: "Русский", english: "Russian", intl: "ru-RU", weekStart: 1, script: "cyrillic", ready: true },
] as const satisfies readonly {
  code: string;
  native: string;
  english: string;
  intl: string;
  weekStart: 0 | 1;
  script: "latin" | "cjk" | "cyrillic";
  ready: boolean;
}[];

export type LocaleInfo = (typeof LOCALES)[number];
export type AppLocale = LocaleInfo["code"];

/** English is present in each catalog. Other translations are supplied by the build or the test preload. */
export type LocaleCatalog<T> = { en: T } & Partial<Record<AppLocale, T>>;

export const localeEntry = <T>(catalog: LocaleCatalog<T>, code: AppLocale): T => catalog[code] ?? catalog.en;

export const SHIPPED_LOCALES: [AppLocale, ...AppLocale[]] = shippedLocales as [AppLocale, ...AppLocale[]];
export const SHIPPED_DEFAULT_LOCALE: AppLocale = "es";
export const FALLBACK_LOCALE: AppLocale = "en";
export let DEFAULT_LOCALE: AppLocale = SHIPPED_DEFAULT_LOCALE;
export let activeLocaleCodes = SHIPPED_LOCALES;
/** Every code, for `z.enum` and i18next's `supportedLngs`. */
export const LOCALE_CODES = LOCALES.map((l) => l.code) as [AppLocale, ...AppLocale[]];

/** The Bun test preload installs upstream catalogs before opting into their original locale behavior. */
export function enableTestLocales() {
  activeLocaleCodes = LOCALE_CODES;
  DEFAULT_LOCALE = FALLBACK_LOCALE;
}

const BY_CODE = new Map<string, LocaleInfo>(LOCALES.map((l) => [l.code, l]));

export const localeInfo = (code: AppLocale): LocaleInfo => BY_CODE.get(code) ?? LOCALES[0];

export const isAppLocale = (v: unknown): v is AppLocale => typeof v === "string" && BY_CODE.has(v);

/** The languages people can pick, in the registry's order. */
export const readyLocales = (): LocaleInfo[] => LOCALES.filter((l) => l.ready && activeLocaleCodes.includes(l.code));

/**
 * One tag's language: pt-PT → pt-BR, es-MX → es, the old Android `in` → id, every Chinese tag → zh-Hans (Traditional
 * Chinese has no translation of its own, and Simplified reads closer than English).
 */
export function registryLocale(tag: string): AppLocale | null {
  const base = tag.trim().replace(/_/g, "-").toLowerCase().split("-")[0] ?? "";
  if (base === "pt") return "pt-BR";
  if (base === "zh") return "zh-Hans";
  if (base === "in") return "id";
  return isAppLocale(base) ? base : null;
}

/** Prefer the first shipped match. Explicit unmatched tags fall back to English in the fork. */
export function appLocale(tags: readonly (string | null | undefined)[], all = false): AppLocale | null {
  let explicit = false;
  for (const tag of tags) {
    if (!tag?.trim() || tag.trim() === "*") continue;
    explicit = true;
    const code = registryLocale(tag);
    if (code && activeLocaleCodes.includes(code) && (all || localeInfo(code).ready)) return code;
  }
  return explicit && activeLocaleCodes === SHIPPED_LOCALES ? FALLBACK_LOCALE : null;
}

/**
 * The Intl tag to format with: the person's own browser tag when it is the same language (en-GB keeps 24h and
 * day-first dates), else the registry's.
 */
export function intlLocale(code: AppLocale, browserTags: readonly string[] = []): string {
  const own = browserTags.find((tag) => registryLocale(tag) === code);
  if (!own) return localeInfo(code).intl;
  try {
    return Intl.getCanonicalLocales(own.replace(/_/g, "-"))[0] ?? localeInfo(code).intl;
  } catch {
    return localeInfo(code).intl;
  }
}

/** A stored locale, including a legacy tag, resolved before rendering or saving it again. */
export function resolveLocale(value: unknown): AppLocale {
  return (typeof value === "string" ? appLocale([value], true) : null) ?? DEFAULT_LOCALE;
}
