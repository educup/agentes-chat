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
const fallback = merged.en?.translation?.mobile as {
  auth: { server: { menuCloud: string } };
  me: { addWorkspaceCreateSub: string };
};

test.each(LOCALE_CODES)("%s mobile UI names the service that the add-workspace action opens", (locale) => {
  const mobile = merged[locale]?.translation?.mobile as typeof fallback;
  const policy = BRAND_POLICIES.mobile;
  expect(rawBrandSignature(MOBILE[locale] ?? {}, policy)).toBe(legacy.mobile[locale]);
  expect(rawBrandSignature(FEATURES[locale] ?? {}, policy)).toBe(legacy.mobileFeatures[locale]);
  expect(upstreamBrandLeaks(mobile, policy)).toEqual([]);
  expect(mobile.auth.server.menuCloud).toBe(brand.upstreamCloudName);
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

// The config plugin is plain CommonJS (expo prebuild loads it); only its pure parts are tested here.
const notificationService = require("../plugins/with-notification-service") as {
  extensionInfo: (bundle: string, name?: string) => Record<string, unknown>;
  displayNameOf: (config: { name?: string }) => string;
  plist: (entries: Record<string, unknown>) => string;
};

test("the iOS notification service extension carries the app's own display name", () => {
  const config = appConfig({ config: {} } as never);
  const name = notificationService.displayNameOf(config);
  expect(name).toBe(config.name);
  expect(notificationService.extensionInfo("io.educup.chat", name).CFBundleDisplayName).toBe(config.name);
  expect(notificationService.extensionInfo("io.educup.chat").CFBundleDisplayName).toBe(brand.shortName);
  expect(notificationService.displayNameOf({})).toBe(brand.shortName);
  expect(notificationService.plist({ CFBundleDisplayName: "A & B <c>" })).toContain(
    "<string>A &amp; B &lt;c&gt;</string>",
  );
});
