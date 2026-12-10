import { SHARED } from "../src/i18n/shared";

Object.assign(SHARED, {
  "pt-BR": () => require("@agenteschat/i18n/pt-BR").ptBR,
  fr: () => require("@agenteschat/i18n/locales/fr.json"),
  de: () => require("@agenteschat/i18n/locales/de.json"),
  it: () => require("@agenteschat/i18n/locales/it.json"),
  nl: () => require("@agenteschat/i18n/locales/nl.json"),
  ja: () => require("@agenteschat/i18n/locales/ja.json"),
  ko: () => require("@agenteschat/i18n/locales/ko.json"),
  "zh-Hans": () => require("@agenteschat/i18n/locales/zh-Hans.json"),
  id: () => require("@agenteschat/i18n/locales/id.json"),
  tr: () => require("@agenteschat/i18n/locales/tr.json"),
  pl: () => require("@agenteschat/i18n/locales/pl.json"),
  ru: () => require("@agenteschat/i18n/locales/ru.json"),
});
