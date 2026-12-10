import { legalDe } from "../src/legal/de";
import { legalFr } from "../src/legal/fr";
import { legalId } from "../src/legal/id";
import { addLegalDocuments } from "../src/legal/index";
import { legalIt } from "../src/legal/it";
import { legalJa } from "../src/legal/ja";
import { legalKo } from "../src/legal/ko";
import { legalNl } from "../src/legal/nl";
import { legalPl } from "../src/legal/pl";
import { privacyPtBR } from "../src/legal/privacy.pt-BR";
import { legalRu } from "../src/legal/ru";
import { termsPtBR } from "../src/legal/terms.pt-BR";
import { legalTr } from "../src/legal/tr";
import { legalZhHans } from "../src/legal/zh-Hans";

addLegalDocuments({
  "pt-BR": { terms: termsPtBR, privacy: privacyPtBR },
  fr: legalFr,
  de: legalDe,
  it: legalIt,
  nl: legalNl,
  ja: legalJa,
  ko: legalKo,
  "zh-Hans": legalZhHans,
  id: legalId,
  tr: legalTr,
  pl: legalPl,
  ru: legalRu,
});
