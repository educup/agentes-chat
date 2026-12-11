import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { setNavigateAway } from "@/lib/navigate";
import { rowMenu } from "./catalog";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { hintOf, shownText } from "./hint";
import { renderApp, screen, settle } from "./render";

const KEY = "agentes.github-orgs";
const PAGE = "https://github.com/settings/connections/applications/client-id";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const click = (el: Element) => act(async () => fireEvent.click(el));
const backToTab = async () => {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await settle(4);
};
const reconnectDialog = () => screen().getByRole("dialog", { name: "Reconectar GitHub" });
const open = async (state = seedState(), search = "") => {
  await renderApp(`/org/${ORG_ID}/settings/connectors${search}`, { api: createFakeApi(state) });
  await settle(10);
  return state;
};
/**
 * Back from signing in on GitHub again (who manages connectors): the dialog opens on the organizations it reaches.
 * Reconnecting itself goes straight to GitHub's page, with nothing to ask first.
 */
const openReconnect = (state: ReturnType<typeof seedState>) => open(state, "?connected=github&outcome=reconnected");
/** Reconectar in GitHub's dialog ⋯ (its line opened first). */
const reconnectFromMenu = async () => {
  await click(within(await rowMenu("GitHub")).getByRole("menuitem", { name: "Reconectar" }));
  await settle(4);
};

describe("Reconectar GitHub", () => {
  test("says which organizations it reaches, why the sign-in won't ask again, and links to GitHub's page", async () => {
    const state = seedState();
    state.githubAccess = { orgs: ["acme"], manageUrl: PAGE };
    await openReconnect(state);
    const dialog = reconnectDialog();
    expect(dialog.textContent).toContain("acme");
    expect(shownText(dialog)).toContain("O GitHub só pergunta pelas organizações na primeira vez.");
    expect(shownText(dialog)).not.toContain("clique em Grant");
    expect(hintOf("Organizações que ele alcança", dialog).text).toContain("clique em Grant ao lado dela");
    const link = within(dialog).getByRole("link", { name: "Liberar organizações no GitHub" });
    expect(link.getAttribute("href")).toBe(PAGE);
    expect(link.getAttribute("target")).toBe("_blank");
  });

  test("back in the tab it says what changed, and that nothing did", async () => {
    const state = seedState();
    state.githubAccess = { orgs: ["acme"], manageUrl: PAGE };
    await openReconnect(state);
    const link = within(reconnectDialog()).getByRole("link", { name: "Liberar organizações no GitHub" });
    await click(link);
    await backToTab();
    expect(reconnectDialog().textContent).toContain("Nada mudou nas organizações.");
    state.githubAccess = { orgs: ["acme", "beta"], manageUrl: PAGE };
    await backToTab();
    expect(reconnectDialog().textContent).toContain("Agora também: beta.");
  });

  test("in the desktop app too: the link opens once, and back in the window it says what changed", async () => {
    const win = window as { __agentesDesktop?: unknown };
    const realOpen = window.open;
    const opened: string[] = [];
    const pluginSaw: string[] = [];
    // The app's shell plugin, on `body` from the page's load: it would take the link and ask the app over IPC.
    const plugin = (e: Event) => {
      const link = e.target instanceof Element ? e.target.closest("a") : null;
      if (link?.target !== "_blank") return;
      pluginSaw.push(link.href);
      e.preventDefault();
    };
    window.open = ((url?: string | URL) => {
      opened.push(String(url));
      return null;
    }) as typeof window.open;
    win.__agentesDesktop = { version: "0.6.0" };
    document.body.addEventListener("click", plugin);
    try {
      const state = seedState();
      state.githubAccess = { orgs: ["acme"], manageUrl: PAGE };
      await openReconnect(state);
      await click(within(reconnectDialog()).getByRole("link", { name: "Liberar organizações no GitHub" }));
      expect(opened).toEqual([PAGE]);
      expect(pluginSaw).toEqual([]);
      await backToTab();
      expect(reconnectDialog().textContent).toContain("Nada mudou nas organizações.");
    } finally {
      document.body.removeEventListener("click", plugin);
      window.open = realOpen;
      delete win.__agentesDesktop;
    }
  });

  test("GitHub didn't answer: it says so, with a way to try again", async () => {
    const state = seedState();
    state.githubAccess = { orgs: null, manageUrl: PAGE };
    await openReconnect(state);
    const dialog = reconnectDialog();
    expect(dialog.textContent).toContain("Não deu para ler as organizações agora.");
    state.githubAccess = { orgs: ["acme"], manageUrl: PAGE };
    await click(within(dialog).getByRole("button", { name: "Tentar de novo" }));
    await settle(4);
    expect(reconnectDialog().textContent).toContain("acme");
  });

  test("on an API key there's no app page: Reconectar asks for a key, lists the organizations and offers no words about one", async () => {
    const state = seedState();
    const github = state.connections[0];
    if (github) github.authType = "api_key";
    state.githubAccess = { orgs: ["acme"], manageUrl: null };
    await open(state);
    await reconnectFromMenu();
    const dialog = reconnectDialog();
    expect(within(dialog).getByLabelText("Chave de API")).toBeTruthy();
    expect(dialog.textContent).toContain("acme");
    expect(dialog.textContent).not.toContain("O GitHub só pergunta");
  });

  test("Reconectar goes straight to GitHub, keeping what it reaches; back, the dialog opens again and says nothing changed, never a silent refresh", async () => {
    const state = seedState();
    state.githubAccess = { orgs: ["acme"], manageUrl: PAGE };
    await open(state);
    const went: string[] = [];
    setNavigateAway((to) => went.push(to));
    await reconnectFromMenu();
    expect(screen().queryByRole("dialog", { name: "Reconectar GitHub" })).toBeNull();
    expect(went).toHaveLength(1);
    expect(went[0]).toStartWith("https://github.com/login/oauth/authorize");
    expect(sessionStorage.getItem(KEY)).toBe('["acme"]');
    cleanup();

    await openReconnect(state);
    await settle(4);
    expect(reconnectDialog().textContent).toContain("Nada mudou nas organizações.");
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
});
