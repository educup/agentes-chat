import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { dropKeylessKeyEvents, tolerateForeignDomEdits } from "../src/lib/dom-guard";
import { countBy, jsxProps } from "./jsx-scan";
import { files, ratchet, read } from "./ratchet";

describe("a page edited behind React's back", () => {
  let original: Pick<Node, "removeChild" | "insertBefore">;
  beforeAll(() => {
    original = { removeChild: Node.prototype.removeChild, insertBefore: Node.prototype.insertBefore };
    tolerateForeignDomEdits();
  });
  afterAll(() => {
    Object.assign(Node.prototype, original);
  });

  test("removing a node something else moved away does nothing", () => {
    const parent = document.createElement("div");
    const text = document.createTextNode("Olá");
    parent.append(text);
    document.createElement("font").append(text);
    expect(parent.removeChild(text)).toBe(text);
    expect(text.parentNode?.nodeName).toBe("FONT");
  });

  test("inserting before a neighbour that left goes last, and a real neighbour still counts", () => {
    const parent = document.createElement("div");
    const first = parent.appendChild(document.createElement("i"));
    const gone = document.createElement("b");
    const added = parent.insertBefore(document.createElement("u"), gone);
    expect(parent.lastChild).toBe(added);
    const put = parent.insertBefore(document.createElement("s"), first);
    expect(parent.firstChild).toBe(put);
  });
});

describe("a key event with no key (autofill, a password manager)", () => {
  test("never reaches a shortcut listener; a real key press does", () => {
    const target = new EventTarget() as Window;
    dropKeylessKeyEvents(target);
    const keys: string[] = [];
    target.addEventListener("keydown", (e) => keys.push(String((e as KeyboardEvent).key)));
    target.dispatchEvent(new Event("keydown"));
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "N" }));
    expect(keys).toEqual(["N"]);
  });
});

/*
 * Kit frames, not copies (G4, G5, G14): what is still built by hand where the kit has a primitive, held at today's
 * count file by file (`ratchets/`). A screen can lose a copy, never gain one.
 */
describe("the kit's frames, not copies", () => {
  const APP_TSX = [...files("apps/web/src/**/*.tsx"), ...files("apps/desktop/src/**/*.tsx")];
  const APP_SOURCE = [...APP_TSX, ...files("apps/web/src/**/*.css"), ...files("apps/desktop/src/**/*.css")];

  test("a ⋯ is the kit's MoreMenu, never a hand-made trigger", () => {
    const more = countBy(APP_TSX, read, (s) => jsxProps(s, "Button").filter((p) => /\bicon="more"/.test(p)).length);
    expect(ratchet("icon-more", more)).toEqual([]);
  });

  test("one fold: Disclosure, closed by default; no raw <details>, no SettingsMore, SettingsSection or FoldRow", () => {
    expect(
      ratchet(
        "raw-details",
        countBy(APP_TSX, read, (s) => s.match(/<details\b/g)?.length ?? 0),
      ),
    ).toEqual([]);
    const disclosure = read("packages/ui/src/components/Disclosure.tsx");
    expect(disclosure).toContain("defaultOpen = false");
  });

  test("a text box that grows with its words is the kit's useAutoGrow, never measured from a height of auto", () => {
    // Shrunk to be measured, the box gives its room back for one layout: a list beside it, at its end, jumped in WebKit.
    const measures = files("apps/{web,desktop}/src/**/*.{ts,tsx}").filter((p) =>
      /\.style\.height = "auto"/.test(read(p)),
    );
    expect(measures).toEqual([]);
  });

  test("one settings row and one bulk bar: no app copies of PrefRow, PrefCard, CardTitle or SelectionBar", () => {
    const copies = countBy(
      APP_SOURCE,
      read,
      (s) =>
        s.match(/<(PrefRow|PrefCard|CardTitle|SelectionBar)\b|\bsettings-row|\.(dk-crow|drive-selbar)\b/g)?.length ?? 0,
    );
    expect(ratchet("legacy-rows", copies)).toEqual([]);
  });
});
