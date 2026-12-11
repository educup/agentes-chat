/**
 * @agenteschat/i18n: the UI strings of the web, phone and desktop apps (ADR 0035, ADR 0122).
 * English is the source; pt-BR keeps its TypeScript file (its comments are notes for translators); every other
 * language is a JSON file in `locales/`, filled by `bun run i18n:apply`, and falls back to English per key.
 * Apps load one language at a time through `@agenteschat/i18n/load`; this module holds them all (tests, tools).
 */
import { brandText } from "./brand";
import { brandLocale } from "./brand-locale";
import { en } from "./en";
import { type AppLocale, type LocaleCatalog, localeEntry, resolveLocale } from "./locale";
import es from "./locales/es.json";
import type { LocaleStrings } from "./plurals";

export { en, type Translations as Strings, type Translations } from "./en";
export { fillPluralGaps, type LocaleStrings } from "./plurals";
export { ptBR } from "./pt-BR";

/** Every language's strings as written. */
export const STRINGS: LocaleCatalog<LocaleStrings> = {
  en,
  es,
};

/** i18next resources for every language at once, one namespace (`translation`), plural gaps filled. */
export function localeResources(strings: Partial<Record<AppLocale, LocaleStrings>>) {
  return Object.fromEntries(
    Object.entries(strings).map(([code, text]) => [code, { translation: brandLocale(code as AppLocale, text) }]),
  ) as Record<AppLocale, { translation: LocaleStrings }>;
}

export const resources = /* @__PURE__ */ localeResources(STRINGS);

const leafAt = (tree: LocaleStrings, key: string): unknown =>
  key
    .split(".")
    .reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as LocaleStrings)[k] : undefined), tree);

/**
 * A string the server writes itself (a computer's default name) in `code`, English where that language has none,
 * with `{{name}}` filled from `vars`. With `vars.count`, its plural form comes first (`key_one`, `key_few`…), as
 * i18next picks it. With `context` (`female`), `key_female` comes first where that language writes one, as i18next's
 * context does.
 */
export function serverText(code: AppLocale, key: string, vars: Record<string, string> = {}, context?: string): string {
  const resolved = resolveLocale(code);
  const forms =
    vars.count === undefined
      ? []
      : [`${key}_${new Intl.PluralRules(resolved).select(Number(vars.count))}`, `${key}_other`];
  for (const k of [...(context ? [`${key}_${context}`] : []), ...forms, key]) {
    const raw = leafAt(localeEntry(STRINGS, resolved), k) ?? leafAt(en, k);
    if (typeof raw === "string")
      return brandText(raw, k.split(".").at(-1)).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => vars[name] ?? m);
  }
  return key;
}

/**
 * `serverText` called the way the apps call their translator, for code of theirs the server runs to say the same
 * words: `(key, { ...values, defaultValue })`. A key no language has answers `defaultValue` when one is given, else the
 * key itself, as the apps' translator does.
 */
export const serverTranslator =
  (code: AppLocale) =>
  (key: string, options: Record<string, unknown> = {}): string => {
    const { defaultValue, ...values } = options;
    const vars = Object.fromEntries(
      Object.entries(values).flatMap(([name, value]) => (value == null ? [] : [[name, String(value)]])),
    );
    const said = serverText(code, key, vars);
    return said === key && typeof defaultValue === "string" ? defaultValue : said;
  };
