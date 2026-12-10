import { FEATURES } from "../src/features/i18n/locales";

Object.defineProperties(
  FEATURES,
  Object.getOwnPropertyDescriptors({
    get "pt-BR"() {
      return (require("../src/features/i18n/keys.pt-BR") as typeof import("../src/features/i18n/keys.pt-BR"))
        .featureKeysPtBR;
    },
    get fr() {
      return require("../src/features/i18n/locales/fr.json");
    },
    get de() {
      return require("../src/features/i18n/locales/de.json");
    },
    get it() {
      return require("../src/features/i18n/locales/it.json");
    },
    get nl() {
      return require("../src/features/i18n/locales/nl.json");
    },
    get ja() {
      return require("../src/features/i18n/locales/ja.json");
    },
    get ko() {
      return require("../src/features/i18n/locales/ko.json");
    },
    get "zh-Hans"() {
      return require("../src/features/i18n/locales/zh-Hans.json");
    },
    get id() {
      return require("../src/features/i18n/locales/id.json");
    },
    get tr() {
      return require("../src/features/i18n/locales/tr.json");
    },
    get pl() {
      return require("../src/features/i18n/locales/pl.json");
    },
    get ru() {
      return require("../src/features/i18n/locales/ru.json");
    },
  }),
);
