import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  ADA_ID,
  createFakeApi,
  ENG_ID,
  JOAOS_DOT_ID,
  MY_DOT_ID,
  ORG_ID,
  seedState,
  withPersonalAgents,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const path = `/org/${ORG_ID}/agents`;
const main = () => within(document.querySelector("main") as HTMLElement);
const click = async (element: Element) => {
  await act(async () => fireEvent.click(element));
  await settle(6);
};

test("Agents is a permanent destination and preserves the distinction between personal agents and workspace agents", async () => {
  const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, {
    api: createFakeApi(withPersonalAgents(seedState())),
  });
  await settle(8);
  const tile = within(document.getElementById("app-nav") as HTMLElement).getByRole("link", { name: "Agentes" });
  expect(tile.getAttribute("href")).toBe(path);
  await click(tile);
  expect(router.state.location.pathname).toBe(path);
  expect(main().getByRole("heading", { name: "Agentes" })).toBeTruthy();
  expect(screen().queryByRole("dialog")).toBeNull();
  const links = () =>
    main()
      .getAllByRole("link")
      .map((l) => l.getAttribute("href"));
  expect(links()).toContain(`${path}/${ADA_ID}`);
  expect(links()).toContain(`${path}/${MY_DOT_ID}`);
  expect(links()).not.toContain(`${path}/${JOAOS_DOT_ID}`);
  await click(main().getByRole("radio", { name: /Meus agentes pessoais/ }));
  expect(links()).not.toContain(`${path}/${ADA_ID}`);
  expect(links()).toContain(`${path}/${MY_DOT_ID}`);
  await click(main().getByRole("radio", { name: /Espaço de trabalho/ }));
  expect(links()).not.toContain(`${path}/${MY_DOT_ID}`);
  const search = main().getByPlaceholderText("Buscar agente");
  await act(async () => fireEvent.change(search, { target: { value: "@ADA" } }));
  expect(links()).toContain(`${path}/${ADA_ID}`);
  expect(main().queryByText("Atlas")).toBeNull();
  await act(async () => fireEvent.change(search, { target: { value: "xyz-not-found" } }));
  await click(main().getByRole("button", { name: "Mostrar todos os agentes" }));
  expect(links()).toContain(`${path}/${MY_DOT_ID}`);
  await click(main().getByRole("button", { name: "Novo agente" }));
  const dialog = screen().getByRole("dialog", { name: "Novo agente" });
  expect(within(dialog).getByRole("button", { name: /Criar em / })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: /Conectar/ })).toBeTruthy();
});

for (const section of ["members", "personal_agents"]) {
  test(`Settings / ${section} points to the same agent directory`, async () => {
    const { router } = await renderApp(`/org/${ORG_ID}/settings/${section}`, {
      api: createFakeApi(withPersonalAgents(seedState())),
    });
    await settle(8);
    const settings = within(document.querySelector(".settings__body") as HTMLElement);
    expect(settings.queryByRole("button", { name: "Criar agente" })).toBeNull();
    if (section === "personal_agents") expect(settings.getByText(/Defina limites de criação/)).toBeTruthy();
    await click(settings.getByRole("link", { name: "Ver agentes" }));
    expect(router.state.location.pathname).toBe(path);
  });
}
