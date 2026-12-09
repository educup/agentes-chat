import { brandStrings } from "@agenteschat/i18n/brand";
import { type AppLocale, type LocaleCatalog, resolveLocale } from "@agenteschat/i18n/locale";
import { en, type PushStrings } from "./en";
import { strings as es } from "./es";

export type { PushStrings };

/** Every language's translation as written (`bun run i18n:status` counts them). */
export const PUSH: LocaleCatalog<Partial<PushStrings>> = {
  en,
  es,
};

/** A language's push words, English where it has none. */
export const pushStrings = (locale: AppLocale): PushStrings => brandStrings({ ...en, ...PUSH[resolveLocale(locale)] });
