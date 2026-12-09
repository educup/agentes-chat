import type { AppLocale } from "@agenteschat/i18n/locale";
import type { LocaleStrings } from "@agenteschat/i18n/plurals";

/**
 * The screens' strings per language, every one a getter: Metro bundles every file but runs one only on its first
 * `require`, so the phone builds only the language it shows (as the shared strings, `providers/i18n.ts`), and English
 * only when a key needs it.
 */
export const FEATURES = {
  get en() {
    return (require("./keys.en") as typeof import("./keys.en")).featureKeysEn;
  },
  get es() {
    return require("./locales/es.json");
  },
} as Record<AppLocale, LocaleStrings>;
