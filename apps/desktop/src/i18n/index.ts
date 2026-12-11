import { resources as shared } from "@agenteschat/i18n";
import { brandStrings } from "@agenteschat/i18n/brand";
import { brandLocale } from "@agenteschat/i18n/brand-locale";
import { loadStrings } from "@agenteschat/i18n/load";
import {
  type AppLocale,
  activeLocaleCodes,
  appLocale,
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  isAppLocale,
  localeEntry,
  readyLocales,
  resolveLocale,
} from "@agenteschat/i18n/locale";
import { deepMerge } from "@agenteschat/i18n/tree";
import i18next, { type i18n as I18n, type InitOptions } from "i18next";
import { initReactI18next } from "react-i18next";
import type { Platform } from "../control/platform";
import { type DesktopTranslations, desktopEn } from "./keys.en";
import { DESKTOP_STRINGS } from "./strings";

export { DESKTOP_STRINGS } from "./strings";

export type { AppLocale };
export { DEFAULT_LOCALE };

/** A language's desktop strings with English under every key it lacks (the cover page reads them without i18next). */
export const desktopStrings = (lng: AppLocale): DesktopTranslations =>
  brandStrings(deepMerge(desktopEn, localeEntry(DESKTOP_STRINGS, resolveLocale(lng))));

/**
 * The shared resources (locale → namespace → strings) with the app's own strings under `desktop`
 * in every namespace, so `t("desktop.tray.now")` works next to the shared keys.
 */
export function withDesktopKeys(resources: Record<string, Record<string, object>>) {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [locale, namespaces] of Object.entries(resources)) {
    const desktop = isAppLocale(locale)
      ? brandLocale(resolveLocale(locale), localeEntry(DESKTOP_STRINGS, resolveLocale(locale)))
      : {};
    const merged: Record<string, Record<string, unknown>> = {};
    for (const [ns, strings] of Object.entries(namespaces)) merged[ns] = { ...(strings as object), desktop };
    out[locale] = merged;
  }
  return out;
}

/** This computer's choice in Preferences (`agentes.desktop.locale`, shared by every window): a code or "auto". */
export const LOCALE_PREF = "locale";

/** The languages people can pick, each by its own name. */
export const locales = readyLocales().map((l) => ({ code: l.code, label: l.native }));

/** The system's first supported language, or the fork default. */
export function pickLocale(tags: readonly (string | null | undefined)[]): AppLocale {
  return appLocale(tags) ?? DEFAULT_LOCALE;
}

export function detectedLocale(): AppLocale {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  return pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

/** The language picked in Preferences, else the system's. */
export function systemLocale(): AppLocale {
  try {
    const raw = localStorage.getItem(`agentes.desktop.${LOCALE_PREF}`);
    const choice = raw ? JSON.parse(raw) : null;
    if (typeof choice === "string" && choice !== "auto") return resolveLocale(choice);
  } catch {
    // No storage: the system's language.
  }
  return detectedLocale();
}

/** This computer's name in `lng` ("Mac", "PC", "computador"). */
export const deviceName = (lng: AppLocale, platform: Platform) => desktopStrings(lng).device[platform];

/** `{{device}}` is filled in for every string, so callers never pass it. */
const options = (lng: AppLocale, platform: Platform): InitOptions => ({
  lng,
  fallbackLng: FALLBACK_LOCALE,
  supportedLngs: activeLocaleCodes,
  load: "currentOnly",
  interpolation: { escapeValue: false, defaultVariables: { device: deviceName(lng, platform) } },
  initAsync: false,
  returnNull: false,
});

/** One language's shared strings, downloaded, with the desktop's own under `desktop`. */
const bundleFor = (lng: AppLocale) =>
  localeEntry(loadStrings, lng)().then((strings) => ({
    ...strings,
    desktop: brandLocale(lng, localeEntry(DESKTOP_STRINGS, resolveLocale(lng))),
  }));

/** The app's instance with only `lng` and English (every key's fallback) loaded; English if `lng` can't load. */
export async function loadDesktopI18n(lng: AppLocale, platform: Platform): Promise<I18n> {
  lng = resolveLocale(lng);
  const [en, own] = await Promise.all([
    bundleFor(FALLBACK_LOCALE),
    lng === FALLBACK_LOCALE ? null : bundleFor(lng).catch(() => null),
  ]);
  const use = own ? lng : FALLBACK_LOCALE;
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({
    ...options(use, platform),
    resources: { [FALLBACK_LOCALE]: { translation: en }, ...(own ? { [lng]: { translation: own } } : {}) },
  });
  return instance;
}

/** An instance with every language loaded at once (tests). */
export function createDesktopI18n(lng: AppLocale = systemLocale(), platform: Platform = "mac"): I18n {
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({ ...options(lng, platform), resources: withDesktopKeys(shared) });
  return instance;
}

/** The language picked last (a slower download of an earlier pick must not win). */
let wanted: AppLocale | null = null;

/** Shows `instance` in `lng`, with `{{device}}` in that language's words. */
export function switchDesktopLocale(instance: I18n, lng: AppLocale, platform: Platform) {
  lng = resolveLocale(lng);
  wanted = lng;
  const apply = () => {
    if (wanted !== lng) return;
    const interpolation = instance.options.interpolation;
    if (interpolation) interpolation.defaultVariables = { device: deviceName(lng, platform) };
    void instance.changeLanguage(lng);
    document.documentElement.lang = lng;
  };
  if (instance.hasResourceBundle(lng, "translation")) apply();
  else
    bundleFor(lng)
      .then((strings) => {
        instance.addResourceBundle(lng, "translation", strings);
        apply();
      })
      .catch(() => {});
}
