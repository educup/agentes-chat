import type { AppLocale } from "@agenteschat/i18n/locale";
import type { LocaleStrings } from "@agenteschat/i18n/plurals";

/**
 * The shared strings, required only when the language is used: Metro bundles every file but runs one only on its
 * first `require`, so the phone starts with its own language parsed (and English only when a key needs it).
 */
export const SHARED = {
  en: () => require("@agenteschat/i18n/en").en,
  es: () => require("@agenteschat/i18n/locales/es.json"),
} as Record<AppLocale, () => LocaleStrings>;
