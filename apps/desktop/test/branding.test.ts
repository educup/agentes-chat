import { expect, test } from "bun:test";
import { brand } from "@agenteschat/i18n/brand";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { BRAND_POLICIES, rawBrandSignature, upstreamBrandLeaks } from "../../../packages/i18n/test/brand-words";
import legacy from "../../../packages/i18n/test/legacy-brand-templates.json";
import { DESKTOP_STRINGS, desktopStrings } from "../src/i18n";

test.each(LOCALE_CODES)("%s desktop UI names the service that the add-workspace action opens", (locale) => {
  const policy = BRAND_POLICIES.desktop;
  expect(rawBrandSignature(DESKTOP_STRINGS[locale] ?? {}, policy)).toBe(legacy.desktop[locale]);
  const strings = desktopStrings(locale);
  expect(upstreamBrandLeaks(strings, policy)).toEqual([]);
  expect(strings.first.addCloud).toContain(brand.upstreamCloudName);
});
