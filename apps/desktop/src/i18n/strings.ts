import type { AppLocale } from "@agenteschat/i18n/locale";
import type { LocaleStrings } from "@agenteschat/i18n/plurals";
import { desktopEn } from "./keys.en";
import es from "./locales/es.json";

// ponytail: the desktop's own strings (about 25 KB a language) are all in the bundle, for the cover page to read
// synchronously; the shared ones (about 500 KB a language) load one language at a time (`loadDesktopI18n`).
export const DESKTOP_STRINGS = {
  en: desktopEn,
  es,
} as Record<AppLocale, LocaleStrings>;
