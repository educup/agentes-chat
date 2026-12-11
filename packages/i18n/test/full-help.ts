import { HELP } from "../src/help/index";
import { helpDe } from "../src/help/pages.de";
import { helpFr } from "../src/help/pages.fr";
import { helpId } from "../src/help/pages.id";
import { helpIt } from "../src/help/pages.it";
import { helpJa } from "../src/help/pages.ja";
import { helpKo } from "../src/help/pages.ko";
import { helpNl } from "../src/help/pages.nl";
import { helpPl } from "../src/help/pages.pl";
import { helpPtBR } from "../src/help/pages.pt-BR";
import { helpRu } from "../src/help/pages.ru";
import { helpTr } from "../src/help/pages.tr";
import { helpZhHans } from "../src/help/pages.zh-Hans";

Object.assign(HELP, {
  "pt-BR": helpPtBR,
  fr: helpFr,
  de: helpDe,
  it: helpIt,
  nl: helpNl,
  ja: helpJa,
  ko: helpKo,
  "zh-Hans": helpZhHans,
  id: helpId,
  tr: helpTr,
  pl: helpPl,
  ru: helpRu,
});
