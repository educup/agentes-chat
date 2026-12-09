import { expect, test } from "bun:test";
import { brand, brandStrings, brandText } from "../src/brand";
import { resources } from "../src/index";
import { loadStrings } from "../src/load";
import { LOCALE_CODES } from "../src/locale";
import { upstreamBrandLeaks } from "./brand-words";

const ALLOWED = [
  "audit.operatorRead.who.cloud",
  "feedback.goesCloud",
  "feedback.offer.goesCloud",
  "settings.about.basedOn",
];

test.each(LOCALE_CODES)(
  "%s web and shared UI copy only retains upstream references on the allowlist",
  async (locale) => {
    expect(upstreamBrandLeaks(brandStrings(await loadStrings[locale]()), ALLOWED)).toEqual([]);
    expect(upstreamBrandLeaks(resources[locale].translation, ALLOWED)).toEqual([]);
  },
);

test("brand placeholders cover compounds, keeping the service and hostnames in the same string", () => {
  const app = `${brand.name}-App`;
  expect(brandText("agentes.chat-App · agentes.chat Cloud · https://agentes.chat/install")).toBe(
    `${app} · agentes.chat Cloud · https://agentes.chat/install`,
  );
  expect(brandText("{{brandName}}-app")).toBe(`${brand.name}-app`);
});
