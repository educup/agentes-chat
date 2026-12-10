import type { LocaleState } from "@agenteschat/client/lib/locale-sync";
import { formatList } from "@agenteschat/i18n/format";
import {
  type AppLocale,
  activeLocaleCodes,
  FALLBACK_LOCALE,
  localeEntry,
  resolveLocale,
} from "@agenteschat/i18n/locale";
import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { FEATURES } from "@/features/i18n/locales";
import { DEFAULT_LOCALE, pickLocale, withMobileKeys } from "@/i18n/merge";
import { withPluralGaps } from "@/i18n/plurals";
import { SHARED } from "@/i18n/shared";
import { readValueSync, writeValue } from "@/lib/storage";

/**
 * A language's strings for i18next: the shared ones with their plural forms filled in, and the app's own under
 * `mobile`, built without copying the branches nothing changes (`withPluralGaps`, `withMobileKeys`), since i18next is
 * then given them as they are. The one branch written to later, connectors' tool labels (`useToolLabelSource`), is
 * this bundle's own, so the shared strings are never changed.
 */
function bundle(code: AppLocale) {
  const shared = withPluralGaps(code, localeEntry(SHARED, code)());
  const tools = shared.toolNames;
  const translation =
    tools && typeof tools !== "string"
      ? {
          ...shared,
          toolNames: { ...tools, label: { ...(typeof tools.label === "object" ? tools.label : {}) } },
        }
      : shared;
  return withMobileKeys({ [code]: { translation } }, { [code]: localeEntry(FEATURES, code) })[code] ?? {};
}

/** The phone's language mapped to ours (the fork default when it is none the app speaks). */
export function deviceLocale(): AppLocale {
  try {
    return pickLocale(getLocales().map((l) => l.languageTag));
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** This phone's choice (a code or "auto"), kept through a restart and a sign-out. */
const LOCALE_KEY = "locale";
/** "1" while a choice made signed out waits for the next sign-in to reach the server. */
const PENDING_KEY = "locale-pending";

export function readLocaleState(): LocaleState {
  const stored = readValueSync(LOCALE_KEY);
  return {
    stored: stored === "auto" ? "auto" : stored ? resolveLocale(stored) : null,
    pending: readValueSync(PENDING_KEY) === "1",
  };
}

export function rememberLocale(store: AppLocale | "auto", pending: boolean) {
  void writeValue(LOCALE_KEY, store);
  void writeValue(PENDING_KEY, pending ? "1" : null);
}

function startLocale(): AppLocale {
  const { stored } = readLocaleState();
  return stored && stored !== "auto" ? stored : deviceLocale();
}

/**
 * `code`'s strings in i18next, parsed the first time they are needed. Given as they are (`skipCopy`): i18next would
 * otherwise copy them whole through JSON, and the bundle is already its own (`bundle`).
 */
function ensureStrings(code: AppLocale) {
  if (i18n.hasResourceBundle(code, "translation")) return;
  for (const [ns, strings] of Object.entries(bundle(code)))
    i18n.addResourceBundle(code, ns, strings, false, false, { skipCopy: true });
}

/** Shows the app in `code`, parsing its strings the first time. */
export function setLocale(code: AppLocale) {
  code = resolveLocale(code);
  ensureStrings(code);
  void i18n.changeLanguage(code);
}

/**
 * A key the language shown lacks: English, the fallback, is parsed only then and the key asked again. Every other
 * language is kept complete (ADR 0122), so a launch in one of them never parses English's megabyte. Missing in English
 * too, the key itself, as i18next shows it.
 */
function missingKey(key: string, defaultValue: string | undefined, options: unknown) {
  if (i18n.hasResourceBundle(FALLBACK_LOCALE, "translation")) return defaultValue ?? key;
  ensureStrings(FALLBACK_LOCALE);
  return (i18n.t as (key: string, options?: unknown) => string)(key, options);
}

/** i18next with the shared strings plus the app's `mobile.*` ones; initialized once, synchronously. */
export function setupI18n(): typeof i18n {
  if (i18n.isInitialized) return i18n;
  const lng = startLocale();
  void i18n.use(initReactI18next).init({
    resources: { [lng]: bundle(lng) },
    lng,
    fallbackLng: FALLBACK_LOCALE,
    supportedLngs: activeLocaleCodes,
    load: "currentOnly",
    interpolation: { escapeValue: false },
    initAsync: false,
    parseMissingKeyHandler: missingKey,
    // Words added later (a connector tool's, `useToolLabelSource`) redraw what reads them.
    react: { bindI18nStore: "added" },
  });
  // i18next's own `list` format is Intl.ListFormat, which Hermes lacks.
  if (typeof Intl.ListFormat === "undefined")
    i18n.services.formatter?.add("list", (v: string[], lng?: string) => formatList(lng ?? i18n.language, v));
  return i18n;
}

export { i18n };
