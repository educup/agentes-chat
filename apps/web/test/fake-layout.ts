/**
 * happy-dom has no layout: each message in a conversation's list (`.channel__messages`) stands 40 px under the one
 * before it, the list scrolled by its scrollTop; a short thread's under its panel's spacer. Returns the way back.
 */
export function layOutRows() {
  const proto = HTMLElement.prototype as { getBoundingClientRect(): DOMRect };
  const own = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function (this: HTMLElement) {
    const list = this.closest<HTMLElement>(".channel__messages");
    if (!list || !this.classList.contains("ac-msg")) return own.call(this);
    const spacer = list.closest(".thread-panel") ? 300 : 0;
    const top = spacer + [...list.querySelectorAll(".ac-msg")].indexOf(this) * 40 - list.scrollTop;
    return { top, bottom: top + 40, height: 40, left: 0, right: 800, width: 800 } as DOMRect;
  };
  return () => {
    delete (proto as Partial<typeof proto>).getBoundingClientRect;
  };
}
