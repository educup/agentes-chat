import { expect, test } from "bun:test";
import { jevMonthText } from "@agenteschat/client/lib/format";
import { resources } from "@agenteschat/i18n";
import i18next from "i18next";

test("the Jev card shows this month's count and cost in the person's language", async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources, initAsync: false });
  const month = { decisions: 1, costUsd: 0.13 };
  expect(jevMonthText(i18n.getFixedT("en"), "en", month)).toBe("1 decision this month · $0.13");
  expect(jevMonthText(i18n.getFixedT("pt-BR"), "pt-BR", { ...month, decisions: 1240 })).toBe(
    "1.240 decisões este mês · US$\u00a00,13",
  );
  expect(jevMonthText(i18n.getFixedT("en"), "en", { decisions: 0, costUsd: 0 })).toBeNull();
});
