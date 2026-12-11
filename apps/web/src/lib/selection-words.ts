import { inTextField } from "@/lib/context-menu";

const HIDDEN = "[hidden], [aria-hidden='true'], .ac-visually-hidden";

function unselectable(el: Element, cache: Map<Element, boolean>): boolean {
  const known = cache.get(el);
  if (known !== undefined) return known;
  const style = getComputedStyle(el);
  const own = (style.getPropertyValue("user-select") || style.getPropertyValue("-webkit-user-select")) === "none";
  // Chrome doesn't inherit user-select: a child of an unselectable box reads `auto` and still can't be selected.
  const out = own || (el.parentElement ? unselectable(el.parentElement, cache) : false);
  cache.set(el, out);
  return out;
}

/** A text node a person reads and can select: not chrome, not hidden, with something besides spaces in `[from, to)`. */
function isWord(node: Text, from: number, to: number, cache: Map<Element, boolean>): boolean {
  const el = node.parentElement;
  return (
    !!el &&
    /\S/.test(node.data.slice(from, to)) &&
    !el.closest(HIDDEN) &&
    !unselectable(el, cache) &&
    (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }))
  );
}

/** The selected words' first or last text node and the offset of their first or last letter. */
function edgeWord(range: Range, last: boolean, cache: Map<Element, boolean>): [Text, number] | null {
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  if (root instanceof Text) texts.push(root);
  else for (let n = walker.nextNode(); n; n = walker.nextNode()) if (range.intersectsNode(n)) texts.push(n as Text);
  if (last) texts.reverse();
  for (const text of texts) {
    const from = text === range.startContainer ? range.startOffset : 0;
    const to = text === range.endContainer ? range.endOffset : text.length;
    if (!isWord(text, from, to, cache)) continue;
    const part = text.data.slice(from, to);
    return last ? [text, from + part.trimEnd().length] : [text, from + part.length - part.trimStart().length];
  }
  return null;
}

/**
 * Holds a selection in a message to its words. A double or triple click, or a drag or Shift+arrows past the last word,
 * ends it beyond the words, at the next text the browser can select (the next card or message: the time and the row's
 * chrome can't be). Copied, that adds blank lines and the next message's start.
 */
export function holdToWords(selection: Selection) {
  if (selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const at = (n: Node) => (n instanceof Element ? n : n.parentElement);
  const start = at(range.startContainer);
  const end = at(range.endContainer);
  if (!start || !end || !(start.closest(".ac-msg") || end.closest(".ac-msg"))) return;
  if (inTextField(start) || inTextField(end)) return;
  const cache = new Map<Element, boolean>();
  const first = edgeWord(range, false, cache);
  const last = edgeWord(range, true, cache);
  if (!first || !last) {
    selection.collapseToStart();
    return;
  }
  if (
    first[0] === range.startContainer &&
    first[1] === range.startOffset &&
    last[0] === range.endContainer &&
    last[1] === range.endOffset
  )
    return;
  const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
  if (backward) selection.setBaseAndExtent(last[0], last[1], first[0], first[1]);
  else selection.setBaseAndExtent(first[0], first[1], last[0], last[1]);
}

/**
 * Holds every selection made in a message to its words (`holdToWords`) once the pointer that made it lets go, and any
 * selection when it is copied (the browser copies what is selected once the event is over). Not while Shift+arrows
 * extend it: a step past a message's last word lands at the next one's start, and holding it back would stop it there.
 */
export function holdSelectionsToWords(doc: Document = document) {
  const hold = () => {
    const selection = doc.getSelection();
    if (selection) holdToWords(selection);
  };
  // After the release is handled: WebKit sets a double click's selection there, after pointerup.
  doc.addEventListener("pointerup", () => setTimeout(hold));
  doc.addEventListener("copy", hold, true);
}
