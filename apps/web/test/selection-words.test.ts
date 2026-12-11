import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { holdSelectionsToWords, holdToWords } from "@/lib/selection-words";

afterEach(() => {
  document.body.innerHTML = "";
  document.getSelection()?.removeAllRanges();
});

/** A bubble as the app draws it: its name and time can't be selected, a card and the next message follow. */
function bubble() {
  document.body.innerHTML = `
    <article class="ac-msg" data-message-id="m1"><div class="ac-msg__body">
      <div class="ac-msg__text">
        <div class="ac-msg__bubble-head" style="user-select: none"><button>Ada</button></div>
        <div class="md md--message"><p id="p1">Tudo pronto.</p><p id="p2">A regra está salva.</p></div>
        <div class="msg-clip__foot" hidden>Ver mais</div>
        <span class="ac-msg__stamp" style="user-select: none"><span class="ac-msg__time">23:41<span hidden>segunda</span></span></span>
      </div>
      <section class="ac-tools"><button class="ac-tools__head" style="user-select: none"><span id="tools">O que ela fez</span></button></section>
    </div></article>
    <article class="ac-msg" data-message-id="m2"><div class="ac-msg__body"><div class="ac-msg__text">
      <div class="md md--message"><p id="next">Bom dia.</p></div>
    </div></div></article>
    <div class="ac-composer__text" contenteditable="true" id="field">rascunho</div>
    <p id="outside">Fora de uma mensagem.</p>`;
}

const text = (id: string) => document.getElementById(id)?.firstChild as Text;
const select = (a: Node, ao: number, f: Node, fo: number) => {
  const selection = document.getSelection() as Selection;
  selection.setBaseAndExtent(a, ao, f, fo);
  return selection;
};
const ends = (s: Selection) => [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset];

describe("a selection in a message holds to its words", () => {
  test("a triple click's paragraph, stretched to the next selectable text, ends on its last word", () => {
    bubble();
    const s = select(text("p2"), 0, text("next"), 0);
    holdToWords(s);
    expect(ends(s)).toEqual([text("p2"), 0, text("p2"), "A regra está salva.".length]);
    expect(s.getRangeAt(0).toString()).toBe("A regra está salva.");
  });

  test("past the time, a hidden line and the card's toggle, a drag ends on the last word", () => {
    bubble();
    const s = select(text("p1"), 5, text("next"), 3);
    holdToWords(s);
    expect(ends(s)).toEqual([text("p1"), 5, text("next"), 3]);
    const toCard = select(text("p1"), 5, text("tools"), 4);
    holdToWords(toCard);
    expect(ends(toCard)).toEqual([text("p1"), 5, text("p2"), "A regra está salva.".length]);
  });

  test("one made backwards keeps its direction", () => {
    bubble();
    const s = select(text("next"), 0, text("p2"), 2);
    holdToWords(s);
    expect(ends(s)).toEqual([text("p2"), "A regra está salva.".length, text("p2"), 2]);
  });

  test("one that starts on the name starts on the first word", () => {
    bubble();
    const name = document.querySelector(".ac-msg__bubble-head button")?.firstChild as Text;
    const s = select(name, 0, text("p1"), 4);
    holdToWords(s);
    expect(ends(s)).toEqual([text("p1"), 0, text("p1"), 4]);
  });

  test("a double click on the room after the last line, with no word in it, selects nothing", () => {
    bubble();
    const s = select(text("p2"), "A regra está salva.".length, text("next"), 0);
    holdToWords(s);
    expect(s.isCollapsed).toBe(true);
  });

  test("words already held, a field's text and text outside messages are left alone", () => {
    bubble();
    const s = select(text("p1"), 0, text("p1"), 4);
    holdToWords(s);
    expect(ends(s)).toEqual([text("p1"), 0, text("p1"), 4]);
    const field = select(text("p2"), 0, text("field"), 0);
    holdToWords(field);
    expect(ends(field)).toEqual([text("p2"), 0, text("field"), 0]);
    const outside = select(text("outside"), 0, text("outside"), 5);
    holdToWords(outside);
    expect(ends(outside)).toEqual([text("outside"), 0, text("outside"), 5]);
  });

  test("held when the pointer lets go and when it is copied", async () => {
    bubble();
    holdSelectionsToWords(document);
    select(text("p2"), 0, text("next"), 0);
    document.dispatchEvent(new Event("pointerup"));
    await new Promise((done) => setTimeout(done, 1));
    expect(document.getSelection()?.focusNode).toBe(text("p2"));
    select(text("p2"), 0, text("next"), 0);
    document.dispatchEvent(new Event("copy"));
    expect(document.getSelection()?.focusNode).toBe(text("p2"));
  });
});
