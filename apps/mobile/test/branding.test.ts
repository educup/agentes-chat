import { expect, test } from "bun:test";
import { resources } from "@agenteschat/i18n";
import { brand } from "@agenteschat/i18n/brand";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { BRAND_POLICIES, rawBrandSignature, upstreamBrandLeaks } from "../../../packages/i18n/test/brand-words";
import legacy from "../../../packages/i18n/test/legacy-brand-templates.json";
import { FEATURES } from "../src/features/i18n/locales";
import { MOBILE, withMobileKeys } from "../src/i18n/merge";

const merged = withMobileKeys(resources, FEATURES);
const fallback = merged.en?.translation?.mobile as { me: { addWorkspaceCreateSub: string } };

test.each(LOCALE_CODES)("%s mobile UI names the service that the add-workspace action opens", (locale) => {
  const mobile = merged[locale]?.translation?.mobile as typeof fallback;
  const policy = BRAND_POLICIES.mobile;
  expect(rawBrandSignature(MOBILE[locale], policy)).toBe(legacy.mobile[locale]);
  expect(rawBrandSignature(FEATURES[locale], policy)).toBe(legacy.mobileFeatures[locale]);
  expect(upstreamBrandLeaks(mobile, policy)).toEqual([]);
  expect(mobile.me?.addWorkspaceCreateSub ?? fallback.me.addWorkspaceCreateSub).toContain(brand.upstreamCloudName);
});

test("watchOS uses the generated Vilin icons and brand name", async () => {
  const watch = (path: string) => Bun.file(new URL(`../watch/${path}`, import.meta.url));
  const pairing = await watch("AgentesWatch/PairView.swift").text();
  expect(pairing).toContain('Image("Vilin")');
  expect(pairing).toContain("WatchBrand.name");
  expect(await watch("Shared/WatchBrand.swift").text()).toContain(JSON.stringify(brand.name));
  const icon = await watch("AgentesWatch/Assets.xcassets/AppIcon.appiconset/icon-1024.png").arrayBuffer();
  const header = new DataView(icon);
  expect([header.getUint32(16), header.getUint32(20), header.getUint8(25)]).toEqual([1024, 1024, 2]);
});
