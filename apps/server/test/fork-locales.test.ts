import { expect, test } from "bun:test";
import { join } from "node:path";

test("the shipped runtime resolves explicit retired locales to English and defaults missing locales to Spanish", () => {
  // A fresh Bun process does not load the upstream test catalogs from bunfig.toml.
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `
import assert from "node:assert/strict";
import { resources, serverText } from "@agenteschat/i18n";
import { loadStrings } from "@agenteschat/i18n/load";
import { readyLocales, resolveLocale, SHIPPED_DEFAULT_LOCALE } from "@agenteschat/i18n/locale";
import { emailLocale, emailsByLocale, renderEmail } from "../../../packages/engine/src/email";
import { requestLocale } from "../../../packages/engine/src/organizations";
import { pushLocale, renderPush } from "../../../packages/engine/src/push-messages";

assert.deepEqual(Object.keys(resources), ["en", "es"]);
assert.deepEqual(Object.keys(loadStrings), ["en", "es"]);
assert.deepEqual(readyLocales().map(({ code }) => code), ["en", "es"]);
assert.equal(resolveLocale("en_GB"), "en");
assert.equal(resolveLocale("es-MX"), "es");
assert.equal(resolveLocale("fr-CA"), "en");
assert.equal(resolveLocale(""), "es");
assert.equal(requestLocale("ru, es-MX;q=0.8, en;q=0.7"), "es");
assert.equal(requestLocale("ru;q=0.3, es-MX;q=0.8"), "es");
assert.equal(requestLocale("fr-FR, es;q=0.9"), "es");
assert.equal(requestLocale("fr-FR, pt-BR"), "en");
for (const header of [undefined, "", "*"]) {
  assert.equal(requestLocale(header), null);
  assert.equal(requestLocale(header) ?? SHIPPED_DEFAULT_LOCALE, "es");
}
assert.equal(requestLocale("pt-BR, en-GB;q=0.8"), "en");
assert.equal(requestLocale("ru"), "en");
assert.equal(emailLocale(null), "es");
assert.equal(emailLocale("pt-BR"), "en");
assert.equal(emailLocale("en-US"), "en");
assert.deepEqual(emailsByLocale([
  { email: "a@example.com", locale: "pt-BR" },
  { email: "b@example.com", locale: "ru" },
  { email: "c@example.com", locale: "en-GB" },
  { email: "d@example.com", locale: "es" },
  { email: "e@example.com" },
], "plan-waiting:example:0"), [
  { locale: "en", to: ["a@example.com"], key: "plan-waiting:example:0" },
  { locale: "en", to: ["b@example.com"], key: "plan-waiting:example:0:ru" },
  { locale: "en", to: ["c@example.com"], key: "plan-waiting:example:0:en" },
  { locale: "es", to: ["d@example.com"], key: "plan-waiting:example:0:es" },
  { locale: "es", to: ["e@example.com"], key: "plan-waiting:example:0:default", legacyKey: "plan-waiting:example:0:en" },
]);
assert.equal(serverText("ru", "common.close"), "Close");
const signature = "githubApp.signature.alone";
assert.equal(serverText("pt-BR", signature), serverText("en", signature));
assert.notEqual(serverText("es", signature), serverText("en", signature));
assert.match(renderEmail({ kind: "verify_email", locale: "ru", url: "https://example.com/verify" }).html, /lang="en"/);
assert.equal(pushLocale("pt-BR"), "en");
assert.equal(pushLocale("en-GB"), "en");
assert.deepEqual(renderPush("ru", { kind: "computer_ready" }), renderPush("en", { kind: "computer_ready" }));
`,
    ],
    cwd: join(import.meta.dir, "../src"),
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
