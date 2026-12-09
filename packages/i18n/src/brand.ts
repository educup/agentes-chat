import brand from "./brand.json" with { type: "json" };

export { brand };

/** Applied to the web and desktop entry pages before any JavaScript runs. */
export const brandHtml = (html: string) =>
  html.replaceAll("%EDUCUP_CHAT_NAME%", brand.name).replaceAll("%EDUCUP_CHAT_URL%", brand.siteUrl);

/** Fork copy for existing upstream translations. Run this on the template before filling dynamic values. */
export function brandText(text: string, key?: string): string {
  // Keep the upstream attribution and the names of the relay and support team.
  if (
    key === "basedOn" ||
    key === "copyright" ||
    key === "goesCloud" ||
    key === "cloud" ||
    /\bagentes\.chat Cloud\b/.test(text)
  ) {
    return text;
  }
  // Keep actual hostnames, URLs and email addresses. East Asian text can touch the name without a space.
  return text.replace(/(?<![\w.@/])agentes\.chat(?![\w/-]|\.[a-z])/gi, brand.name);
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
