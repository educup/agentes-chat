import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { LOCALES } from "../../packages/i18n/src/locale";

/**
 * Chinese, Japanese and Korean are drawn in the system's own face (apps/web/src/styles.css): on a machine with no font
 * for a script, the language menu shows that language's name as empty boxes. On Linux Chrome finds its fonts through
 * fontconfig, so this asks it for a font that holds every letter of each language's own name.
 */
test.skipIf(!Bun.which("fc-list"))("this machine has a font for every language's own name", () => {
  const boxes = LOCALES.filter(({ native }) => {
    const letters = [...new Set(native.replace(/\s/g, ""))].map((c) => c.codePointAt(0)?.toString(16)).join(" ");
    return !execFileSync("fc-list", [`:charset=${letters}`, "family"], { encoding: "utf8" }).trim();
  }).map((l) => l.native);
  expect(boxes).toEqual([]);
});
