import { type RefObject, useLayoutEffect, useRef } from "react";
import { prefersReducedMotion } from "../sky/engine";

/**
 * A strip that scrolls sideways (the settings' sections on a phone, a row of tabs) brings its current item (`item`,
 * `[aria-current]` unless said) to its middle, or as near as its ends allow: at once as it opens, gliding when another
 * item becomes current. There it stands clear of the fades at the strip's edges. Only the strip scrolls, never the page.
 */
export function useCentreCurrent(strip: RefObject<HTMLElement | null>, current: string, item = "[aria-current]") {
  const opened = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again each time another item is current
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    place(el, item, opened.current && !prefersReducedMotion() ? "smooth" : "instant");
    opened.current = true;
    // A first visit can lay the strip out before the web font arrives, and the font changes every item's width.
    // `ready`, not `loadingdone`: WebKit fires no `loadingdone` for a font a stylesheet loads.
    if (document.fonts?.status !== "loading") return;
    let live = true;
    void document.fonts.ready.then(() => live && place(el, item, "instant"));
    return () => {
      live = false;
    };
  }, [strip, current]);
  // A phone turned, or a window narrowed until the column became a strip.
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.getBoundingClientRect().width;
    const resized = new ResizeObserver(() => {
      const now = el.getBoundingClientRect().width;
      if (now === width) return;
      width = now;
      place(el, item, "instant");
    });
    resized.observe(el);
    return () => resized.disconnect();
  }, [strip, item]);
}

function place(strip: HTMLElement, item: string, behavior: ScrollBehavior) {
  const at = strip.querySelector(item)?.getBoundingClientRect();
  if (!at) return;
  const box = strip.getBoundingClientRect();
  strip.scrollTo({ left: strip.scrollLeft + at.left + at.width / 2 - (box.left + box.width / 2), behavior });
}
