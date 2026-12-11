import { afterEach, expect, test } from "bun:test";
import { appsLine } from "../../src/features/onboarding/logic";
import { translator } from "./fixtures";

// Hermes has no Intl.ListFormat: the plan step's line must not need it (constructing one threw as the step drew).
const own = Intl.ListFormat;
const setListFormat = (value: unknown) =>
  Object.defineProperty(Intl, "ListFormat", { value, configurable: true, writable: true });

afterEach(() => setListFormat(own));

test("the plan step's apps line joins the connected apps in the person's language, with no Intl.ListFormat", async () => {
  setListFormat(undefined);
  const pt = await translator("pt-BR");
  const en = await translator("en");
  expect(appsLine(pt, "pt-BR", ["Gmail", "Zendesk"])).toBe("Gmail e Zendesk conectados");
  expect(appsLine(en, "en", ["Gmail", "Zendesk", "Intercom"])).toBe("Gmail, Zendesk, and Intercom connected");
  expect(appsLine(pt, "pt-BR", ["Gmail"])).toBe("Gmail conectado");
});

test("with no app connected it says the apps come later", async () => {
  const pt = await translator("pt-BR");
  expect(appsLine(pt, "pt-BR", [])).toBe("Os apps ficam para depois");
});
