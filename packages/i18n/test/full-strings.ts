import { localeResources, resources, STRINGS } from "../src/index";
import de from "../src/locales/de.json";
import fr from "../src/locales/fr.json";
import id from "../src/locales/id.json";
import it from "../src/locales/it.json";
import ja from "../src/locales/ja.json";
import ko from "../src/locales/ko.json";
import nl from "../src/locales/nl.json";
import pl from "../src/locales/pl.json";
import ru from "../src/locales/ru.json";
import tr from "../src/locales/tr.json";
import zhHans from "../src/locales/zh-Hans.json";
import { ptBR } from "../src/pt-BR";

const extra = {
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
};
Object.assign(STRINGS, extra);
Object.assign(resources, localeResources(extra));
