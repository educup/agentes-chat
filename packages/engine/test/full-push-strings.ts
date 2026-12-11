import { strings as de } from "../src/push/messages/de";
import { strings as fr } from "../src/push/messages/fr";
import { strings as id } from "../src/push/messages/id";
import { PUSH } from "../src/push/messages/index";
import { strings as it } from "../src/push/messages/it";
import { strings as ja } from "../src/push/messages/ja";
import { strings as ko } from "../src/push/messages/ko";
import { strings as nl } from "../src/push/messages/nl";
import { strings as pl } from "../src/push/messages/pl";
import { ptBR } from "../src/push/messages/pt-BR";
import { strings as ru } from "../src/push/messages/ru";
import { strings as tr } from "../src/push/messages/tr";
import { strings as zhHans } from "../src/push/messages/zh-Hans";

Object.assign(PUSH, {
  "pt-BR": ptBR,
  fr,
  de,
  it,
  nl,
  ja,
  ko,
  "zh-Hans": zhHans,
  id,
  tr,
  pl,
  ru,
});
