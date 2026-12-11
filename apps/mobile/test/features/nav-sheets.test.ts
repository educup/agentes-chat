import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { featureKeysEn } from "../../src/features/i18n/keys.en";
import { featureKeysPtBR } from "../../src/features/i18n/keys.pt-BR";

/**
 * Real navigation inside sheets: a step of a sheet is a sheet over the one before (the screen's sheet stack, or a
 * `Sheet` presented over a route's sheet), so a flick down goes back a step; never the sheet's content swapped in
 * place with a back drawn in it. The sheets are components the tests can't render: what they wire in, as text.
 */
const src = (path: string) => readFileSync(join(import.meta.dir, "../../src/features", path), "utf8");

// A request's Refuse, denying a join request, Remind me's time and the team templates: covered where those
// screens are (`sweep2-work`, `settings-sweep2`, `agents-checklist` tests).

describe("no back drawn in a sheet's bar or as a row", () => {
  test("Add workspace closes with ×, over the list it came from", () => {
    expect(src("me/WorkspacesPages.tsx")).toContain('<SheetHeader title={t("mobile.me.addWorkspace")} />');
    const parts = src("new/parts.tsx");
    expect(parts).not.toContain('icon?: "x" | "back"');
    expect(parts).toContain("<SheetBar inset title={title} onClose={onPress ?? (() => goBack())} />");
  });

  test("a gone cargo says so, and the bar's back is the way out", () => {
    const gone = src("roles/parts.tsx");
    expect(gone).not.toContain("backToList");
    expect(gone).not.toContain('icon="back"');
    for (const tree of [featureKeysEn, featureKeysPtBR]) expect("backToList" in tree.roles).toBe(false);
  });
});
