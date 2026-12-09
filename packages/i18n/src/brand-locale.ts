import { brandStrings } from "./brand";
import type { AppLocale } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";

/** Prepare the same translation tree for eager resources and one-language downloads. */
export const brandLocale = (code: AppLocale, strings: LocaleStrings): LocaleStrings =>
  brandStrings(fillPluralGaps(code, strings));
