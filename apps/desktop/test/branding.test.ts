import { expect, test } from "bun:test";
import { brand } from "@agenteschat/i18n/brand";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { upstreamBrandLeaks } from "../../../packages/i18n/test/brand-words";
import { desktopStrings } from "../src/i18n";

test.each(LOCALE_CODES)("%s desktop UI names the service that the add-workspace action opens", (locale) => {
  const strings = desktopStrings(locale);
  expect(upstreamBrandLeaks(strings, ["place.cloud", "servers.cloud"])).toEqual([]);
  expect(strings.first.addCloud).toContain(brand.upstreamCloudName);
});
