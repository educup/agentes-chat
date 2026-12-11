import { fragmentParam } from "./fragment";

/**
 * The token of an outside chat's link (`/v/<kind>#t=…`, ADR 0187 §12). It stays in the address, so a reload, back and
 * forward, another tab or the address copied elsewhere open the page again while the link lasts. A browser never sends
 * the fragment to a server, and every `/view/*` answer sets no referrer.
 */
export const viewLinkToken = () => fragmentParam("t");

/** A return that used the fragment (a provider's, a mailbox's) is read: the link's token goes back in the address. */
export function putViewLinkBack(token: string) {
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}${search}#t=${token}`);
}
