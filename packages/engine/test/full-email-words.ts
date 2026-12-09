import { words as de } from "../src/email/words/de";
import { words as fr } from "../src/email/words/fr";
import { words as id } from "../src/email/words/id";
import { WORDS } from "../src/email/words/index";
import { words as it } from "../src/email/words/it";
import { words as ja } from "../src/email/words/ja";
import { words as ko } from "../src/email/words/ko";
import { words as nl } from "../src/email/words/nl";
import { words as pl } from "../src/email/words/pl";
import { ptBR } from "../src/email/words/pt-BR";
import { words as ru } from "../src/email/words/ru";
import { words as tr } from "../src/email/words/tr";
import { words as zhHans } from "../src/email/words/zh-Hans";

Object.assign(WORDS, {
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
