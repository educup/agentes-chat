import { expect, test } from "bun:test";
import { resources } from "@agenteschat/i18n";
import { brand } from "@agenteschat/i18n/brand";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { BRAND_POLICIES, rawBrandSignature, upstreamBrandLeaks } from "../../../packages/i18n/test/brand-words";
import legacy from "../../../packages/i18n/test/legacy-brand-templates.json";
import appConfig from "../app.config";
import { FEATURES } from "../src/features/i18n/locales";
import { MOBILE, withMobileKeys } from "../src/i18n/merge";
import watchIcon from "../watch/AgentesWatch/Assets.xcassets/AppIcon.appiconset/Contents.json";
import pairingIcon from "../watch/AgentesWatch/Assets.xcassets/Vilin.imageset/Contents.json";

const merged = withMobileKeys(resources, FEATURES);
const fallback = merged.en?.translation?.mobile as { me: { addWorkspaceCreateSub: string } };

test.each(LOCALE_CODES)("%s mobile UI names the service that the add-workspace action opens", (locale) => {
  const mobile = merged[locale]?.translation?.mobile as typeof fallback;
  const policy = BRAND_POLICIES.mobile;
  expect(rawBrandSignature(MOBILE[locale] ?? {}, policy)).toBe(legacy.mobile[locale]);
  expect(rawBrandSignature(FEATURES[locale] ?? {}, policy)).toBe(legacy.mobileFeatures[locale]);
  expect(upstreamBrandLeaks(mobile, policy)).toEqual([]);
  expect(mobile.me?.addWorkspaceCreateSub ?? fallback.me.addWorkspaceCreateSub).toContain(brand.upstreamCloudName);
});

test("the branded mobile build includes the Watch app and its Vilin asset declarations", () => {
  const config = appConfig({ config: {} } as never);
  const variant = process.env.APP_VARIANT ?? "production";
  const name = variant === "production" ? brand.shortName : `${brand.shortName} ${variant}`;
  expect(config.name).toBe(name);
  expect(config.plugins).toContain("./plugins/with-watch-app");
  expect(watchIcon.images).toEqual([
    { filename: "icon-1024.png", idiom: "universal", platform: "watchos", size: "1024x1024" },
  ]);
  expect(pairingIcon.images).toEqual([{ filename: "vilin.png", idiom: "universal" }]);
});
