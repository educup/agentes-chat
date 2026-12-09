import brand from "./brand.json" with { type: "json" };
import type { AppLocale } from "./locale";
import { fillPluralGaps, type LocaleStrings } from "./plurals";

export { brand };

/** Applied to the web and desktop entry pages before any JavaScript runs. */
export const brandHtml = (html: string) =>
  html.replaceAll("%EDUCUP_CHAT_NAME%", brand.name).replaceAll("%EDUCUP_CHAT_URL%", brand.siteUrl);

/** Fill brand placeholders before the UI substitutes workspace names, addresses and other user data. */
export function brandText(text: string, key?: string): string {
  if (key === "basedOn" || key === "copyright" || key === "goesCloud" || key === "cloud") return text;
  if (key === "addCloud" || key === "addWorkspaceCreateSub") {
    // These translation keys open upstream's hosted service. Keep their surrounding localized words.
    return text.replace(/agentes\.chat(?! Cloud\b)/g, brand.upstreamCloudName);
  }
  // Keep domain names, links and the upstream service's name. A hyphen can join a name to a localized noun.
  return text
    .replace(/(?<![\w.@/])agentes\.chat(?![\w/]|\.[a-z]| Cloud\b)/gi, "{{brandName}}")
    .replaceAll("{{brandName}}", brand.name);
}

/** Copy only the branches the fork's brand changes. */
export function brandStrings<T extends object>(strings: T): T {
  let branded: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(strings)) {
    const next =
      typeof value === "string"
        ? brandText(value, key)
        : value && typeof value === "object" && !Array.isArray(value)
          ? brandStrings(value)
          : value;
    if (next !== value) {
      branded ??= { ...(strings as Record<string, unknown>) };
      branded[key] = next;
    }
  }
  return (branded ?? strings) as T;
}

/** Prepare the same translation tree for eager resources and one-language downloads. */
export const brandLocale = (code: AppLocale, strings: LocaleStrings): LocaleStrings =>
  brandStrings(fillPluralGaps(code, strings));
