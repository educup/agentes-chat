import { brandStrings } from "@agenteschat/i18n/brand";
import { type AppLocale, appLocale, DEFAULT_LOCALE, isAppLocale } from "@agenteschat/i18n/locale";
import type { LocaleStrings } from "@agenteschat/i18n/plurals";
import { deepMerge } from "@agenteschat/i18n/tree";
import { withPluralGaps } from "./plurals";

export type { AppLocale };
export { DEFAULT_LOCALE, deepMerge };

/**
 * The app's own strings per language (English is the source; a missing key falls back to it). Every language is a
 * getter, run on first use: the phone reads only the one it shows (`FEATURES` does the same), English included.
 */
export const MOBILE: Record<AppLocale, LocaleStrings> = {
  get en() {
    return (require("./keys.en") as typeof import("./keys.en")).mobileEn;
  },
  get "pt-BR"() {
    return (require("./keys.pt-BR") as typeof import("./keys.pt-BR")).mobilePtBR;
  },
  get es() {
    return require("./locales/es.json");
  },
  get fr() {
    return require("./locales/fr.json");
  },
  get de() {
    return require("./locales/de.json");
  },
  get it() {
    return require("./locales/it.json");
  },
  get nl() {
    return require("./locales/nl.json");
  },
  get ja() {
    return require("./locales/ja.json");
  },
  get ko() {
    return require("./locales/ko.json");
  },
  get "zh-Hans"() {
    return require("./locales/zh-Hans.json");
  },
  get id() {
    return require("./locales/id.json");
  },
  get tr() {
    return require("./locales/tr.json");
  },
  get pl() {
    return require("./locales/pl.json");
  },
  get ru() {
    return require("./locales/ru.json");
  },
};

type Strings = Record<string, unknown>;
type Resources = Record<string, Record<string, Strings>>;

/**
 * The shared resources (`@agenteschat/i18n`, i18next shape: locale -> namespace -> strings) with the app's
 * own strings added under `mobile` in every namespace, so `t("mobile.auth.social.failed")` works with
 * whatever namespace the shared package uses. `extra` adds more `mobile.*` strings per locale (the
 * screens' keys); a key a language lacks falls back to English through i18next's `fallbackLng`.
 */
export function withMobileKeys(
  resources: Record<string, Record<string, object>>,
  extra: Partial<Record<AppLocale, object>> = {},
): Resources {
  const out: Resources = {};
  for (const [locale, namespaces] of Object.entries(resources)) {
    const code = isAppLocale(locale) ? locale : DEFAULT_LOCALE;
    const more = extra[code];
    // Merged without copying what only one side has (`deepMerge` copies only where both have a branch), and the plural
    // forms filled in without copying the branches that need none (`withPluralGaps`).
    const mobile = withPluralGaps(code, more ? deepMerge(MOBILE[code], more) : MOBILE[code]);
    const merged: Record<string, Strings> = {};
    for (const [ns, strings] of Object.entries(namespaces))
      merged[ns] = brandStrings({ ...(strings as Strings), mobile });
    out[locale] = merged;
  }
  return out;
}

/** The phone's languages (most preferred first) mapped to ours: "pt-PT" → pt-BR, "en-GB" → en, else English. */
export function pickLocale(tags: readonly (string | null | undefined)[]): AppLocale {
  return appLocale(tags) ?? DEFAULT_LOCALE;
}
