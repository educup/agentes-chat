import { expect, test } from "bun:test";
import { brand, brandStrings, brandText } from "../src/brand";
import { resources, STRINGS } from "../src/index";
import { loadStrings } from "../src/load";
import { LOCALE_CODES } from "../src/locale";
import { BRAND_POLICIES, rawBrandSignature, upstreamBrandLeaks } from "./brand-words";
import legacy from "./legacy-brand-templates.json";

test.each(LOCALE_CODES)(
  "%s raw shared copy adds no legacy literals and rendered copy only retains approved upstream references",
  async (locale) => {
    const policy = BRAND_POLICIES.shared;
    expect(rawBrandSignature(STRINGS[locale] ?? {}, policy)).toBe(legacy.shared[locale]);
    expect(upstreamBrandLeaks((await loadStrings[locale]?.()) ?? {}, policy)).toEqual([]);
    expect(upstreamBrandLeaks(resources[locale].translation, policy)).toEqual([]);
  },
);

test("brand placeholders cover compounds, keeping the service and hostnames in the same string", () => {
  const app = `${brand.name}-App`;
  expect(brandText("agentes.chat-App · agentes.chat Cloud · https://agentes.chat/install")).toBe(
    `${app} · agentes.chat Cloud · https://agentes.chat/install`,
  );
  expect(brandText("{{brandName}}-app")).toBe(`${brand.name}-app`);
});

test("the raw audit catches literals that automatic branding would hide and rejects Cloud on unapproved keys", () => {
  const policy = BRAND_POLICIES.shared;
  const raw = { auth: { server: { intoCloud: "Enter agentes.chat Cloud" } }, button: "Open agentes.chat" };
  const safe = { ...raw, button: "Open {{brandName}}" };
  expect(upstreamBrandLeaks(brandStrings(raw), policy)).toEqual([]);
  expect(upstreamBrandLeaks(raw, policy)).toEqual(["button"]);
  expect(rawBrandSignature(raw, policy)).not.toBe(rawBrandSignature(safe, policy));
  expect(upstreamBrandLeaks({ ...safe, heading: "Welcome to agentes.chat Cloud" }, policy)).toEqual(["heading"]);
  expect(
    upstreamBrandLeaks({ ...safe, auth: { server: { intoCloud: "agentes.chat Cloud or agentes.chat" } } }, policy),
  ).toEqual(["auth.server.intoCloud"]);
});
