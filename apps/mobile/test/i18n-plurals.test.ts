import { expect, test } from "bun:test";
import { LOCALES } from "@agenteschat/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@agenteschat/i18n/plurals";
import { FEATURES } from "../src/features/i18n/locales";
import { MOBILE } from "../src/i18n/merge";
import { withPluralGaps } from "../src/i18n/plurals";

const shared = async (code: string): Promise<LocaleStrings> =>
  code === "en"
    ? (await import("@agenteschat/i18n/en")).en
    : code === "pt-BR"
      ? (await import("@agenteschat/i18n/pt-BR")).ptBR
      : (await import(`@agenteschat/i18n/locales/${code}.json`)).default;

test("the plural forms come out as fillPluralGaps fills them, for every language and every set of strings", async () => {
  for (const { code } of LOCALES) {
    for (const strings of [await shared(code), MOBILE[code] ?? {}, FEATURES[code] ?? {}]) {
      expect({ code, strings: withPluralGaps(code, strings) }).toEqual({
        code,
        strings: fillPluralGaps(code, strings),
      });
    }
  }
});

test("only the branches that get a form are new: the rest are the strings given", () => {
  const strings = {
    people: { count_one: "{{count}} pessoa", count_other: "{{count}} pessoas" },
    plain: { title: "Título", nested: { deep: "Fundo" } },
  };
  const filled = withPluralGaps("pt-BR", strings);
  expect(filled).not.toBe(strings);
  expect(filled.people).toEqual({
    ...strings.people,
    count_many: "{{count}} pessoas",
    count_zero: "{{count}} pessoas",
  });
  expect(filled.plain).toBe(strings.plain);
  // The strings given are left as they were.
  expect(Object.keys(strings.people)).toEqual(["count_one", "count_other"]);
  // A language that fills nothing gets its strings back as they are.
  expect(withPluralGaps("de", strings)).toBe(strings);
});
