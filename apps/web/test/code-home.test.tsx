import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { codeSession } from "./code-session-fixture";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/* The Code page's home (ADR 0215): where a new session works, picked from the agent's repositories with a search. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

test("Onde trabalhar: the agent's repositories and its computer's projects, a search, and a name not listed offered", async () => {
  const state = seedState();
  state.codeWork = true;
  const api = createFakeApi(state);
  api.code.list = async () => [codeSession({ repo: "rascunho", local: true })];
  api.code.start = async () => ({ agents: [{ agentId: ADA_ID, repos: ["acme/shop", "acme/docs"], any: true }] });
  // The page's beta note was read before: nothing over the page.
  localStorage.setItem("code:betaSeen", "1");
  await renderApp(`/org/${ORG_ID}/code`, { api });
  await settle(10);
  const options = () =>
    within(screen().getByRole("listbox", { name: "Onde trabalhar" }))
      .getAllByRole("option")
      .map((o) => [o.textContent, o.getAttribute("aria-selected")]);
  await act(async () => fireEvent.click(screen().getByRole("button", { name: "Onde trabalhar: acme/shop" })));
  expect(options()).toEqual([
    ["acme/shop", "true"],
    ["acme/docs", "false"],
    ["rascunhono computador", "false"],
  ]);
  const search = screen().getByRole("searchbox", { name: "Busque ou digite owner/name" });
  await act(async () => fireEvent.change(search, { target: { value: "acme/api" } }));
  expect(options()).toEqual([["Usar acme/api", "false"]]);
  await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
  expect(screen().queryByRole("listbox", { name: "Onde trabalhar" })).toBeNull();
  expect(screen().getByRole("button", { name: "Onde trabalhar: acme/api" })).toBeTruthy();
});
