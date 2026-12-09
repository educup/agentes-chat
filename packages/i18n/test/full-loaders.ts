import { brandLocale } from "../src/brand-locale";
import { loadStrings } from "../src/load";
import type { AppLocale } from "../src/locale";
import type { LocaleStrings } from "../src/plurals";

const json = (code: AppLocale, load: () => Promise<{ default: LocaleStrings }>) => () =>
  load().then((m) => brandLocale(code, m.default));

Object.assign(loadStrings, {
  "pt-BR": () => import("../src/pt-BR").then((m) => brandLocale("pt-BR", m.ptBR)),
  fr: json("fr", () => import("../src/locales/fr.json")),
  de: json("de", () => import("../src/locales/de.json")),
  it: json("it", () => import("../src/locales/it.json")),
  nl: json("nl", () => import("../src/locales/nl.json")),
  ja: json("ja", () => import("../src/locales/ja.json")),
  ko: json("ko", () => import("../src/locales/ko.json")),
  "zh-Hans": json("zh-Hans", () => import("../src/locales/zh-Hans.json")),
  id: json("id", () => import("../src/locales/id.json")),
  tr: json("tr", () => import("../src/locales/tr.json")),
  pl: json("pl", () => import("../src/locales/pl.json")),
  ru: json("ru", () => import("../src/locales/ru.json")),
});
