import { brandStrings } from "@agenteschat/i18n/brand";
import {
  type AppLocale,
  appLocale,
  DEFAULT_LOCALE,
  type LocaleCatalog,
  localeEntry,
  resolveLocale,
} from "@agenteschat/i18n/locale";
import type { LocaleStrings } from "@agenteschat/i18n/plurals";
import { deepMerge } from "@agenteschat/i18n/tree";
import { withPluralGaps } from "./plurals";

export type { AppLocale };
export { DEFAULT_LOCALE, deepMerge };

/**
 * The app's own strings per language (English is the source; a missing key falls back to it). Every language is a
 * getter, run on first use: the phone reads only the one it shows (`FEATURES` does the same), English included.
 */
export const MOBILE: LocaleCatalog<LocaleStrings> = {
  get en() {
    return (require("./keys.en") as typeof import("./keys.en")).mobileEn;
  },
  get es() {
    return require("./locales/es.json");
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
    const code = resolveLocale(locale);
    const more = extra[code];
    // Merged without copying what only one side has (`deepMerge` copies only where both have a branch), and the plural
    // forms filled in without copying the branches that need none (`withPluralGaps`).
    const base = localeEntry(MOBILE, code);
    const mobile = withPluralGaps(code, more ? deepMerge(base, more) : base);
    const merged: Record<string, Strings> = {};
    for (const [ns, strings] of Object.entries(namespaces))
      merged[ns] = brandStrings({ ...(strings as Strings), mobile });
    out[locale] = merged;
  }
  return out;
}

/** The phone's first supported language, or the fork default. */
export function pickLocale(tags: readonly (string | null | undefined)[]): AppLocale {
  return appLocale(tags) ?? DEFAULT_LOCALE;
}
