import { brandLocale } from "./brand-locale";
import type { AppLocale } from "./locale";
import type { LocaleStrings } from "./plurals";

const json = (code: AppLocale, load: () => Promise<{ default: LocaleStrings }>) => () =>
  load().then((m) => brandLocale(code, m.default));

/** Each language as its own download: an app loads only the one in use (and English, the fallback). */
export const loadStrings = {
  en: () => import("./en").then((m) => brandLocale("en", m.en)),
  es: json("es", () => import("./locales/es.json")),
} as Record<AppLocale, () => Promise<LocaleStrings>>;
