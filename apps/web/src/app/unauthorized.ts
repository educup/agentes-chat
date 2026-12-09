import { forgetLocalVoices } from "@agenteschat/client";
import type { QueryClient } from "@tanstack/react-query";
import type { RegisteredRouter } from "@tanstack/react-router";
import type { i18n as I18n } from "i18next";
import { forgetFileDrafts } from "@/hooks/useFileDraft";
import type { ToastStore } from "@/lib/toast";

/** Both the API's 401 handler and route guards leave the signed-out person's drafts behind here. */
export function signedOutLocation(href?: string) {
  forgetFileDrafts();
  forgetLocalVoices();
  return { to: "/login" as const, ...(href ? { search: { redirect: href } } : {}) };
}

/**
 * A 401 anywhere means the session ended: nothing cached of it stays, and the sign-in shows, saying why, then leads
 * back here. At the sign-in already there is nothing to do: a 401 there is an answer to what the page itself asked.
 */
export function backToSignIn(app: {
  router: RegisteredRouter;
  queryClient: QueryClient;
  toasts: ToastStore;
  i18n: I18n;
}) {
  const { pathname, search } = app.router.history.location;
  if (pathname.startsWith("/login")) return;
  const location = signedOutLocation(pathname + search);
  app.queryClient.clear();
  void app.router.navigate(location);
  app.toasts.show(app.i18n.t("common.signedOut"));
}
