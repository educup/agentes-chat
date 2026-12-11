import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, type FakeState, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** A new agent's setup checklist (ADR 0155 §2): the top of its DM, in its voice, for whoever sets it up. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const withSetup = (state: FakeState, done: ("ai" | "apps" | "where" | "who" | "how")[] = []) => {
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) ada.setup = { role: "dev", done };
  return state;
};
const openDm = async (state: FakeState) => {
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(state) });
  await settle(8);
};
const card = () => document.body.querySelector<HTMLElement>(".setup-cl");
const click = async (el: Element, rounds = 6) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};

describe("the setup checklist in a new agent's DM", () => {
  test("its greeting and its steps; a step its data already says is done shows done", async () => {
    const state = withSetup(seedState());
    await openDm(state);
    const c = card();
    expect(c).toBeTruthy();
    expect(document.body.textContent).toContain("Pra eu começar, me ajuda com estas coisas rápidas:");
    // In its chat (ADR 0164): its AI, apps and channels, and who it talks to as a line that only informs; how it
    // works stays on its page.
    expect(c?.querySelectorAll(".setup-row")).toHaveLength(4);
    expect(c?.querySelectorAll(".setup-cl__meter i")).toHaveLength(3);
    // It thinks already (the AI status says ready) and it is in #eng: two of the three counted done.
    expect(c?.textContent).toContain("Já tenho uma IA para pensar");
    expect(c?.textContent).toContain("2 de 3");
    // On top, its sky, awake (it can think).
    expect(c?.querySelector(".nac-band[data-lit]")).toBeTruthy();
  });

  test("with no AI yet its sky is night and it sleeps; its own zz are the only ones over its head", async () => {
    const state = withSetup(seedState());
    state.aiStatus = {
      any: false,
      agents: state.agents.map((a) => ({ agentId: a.id, state: "no_ai" as const, reason: "no_key" })),
    };
    await openDm(state);
    const band = card()?.querySelector(".nac-band");
    expect(band?.hasAttribute("data-lit")).toBe(false);
    expect(band?.querySelector('.nac-band__agent [data-state="sleeping"]')).toBeTruthy();
    // Nothing of the band's own over the face: z's of its own would sit on the avatar's zz.
    expect(band?.querySelector(".nac-band__agent")?.children).toHaveLength(1);
  });

  test("made from its card it says what it said there, in its own voice (ADR 0164)", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) ada.setup = { role: "dev", done: ["who", "how"], hello: "Programo, reviso PRs e investigo bugs." };
    await openDm(state);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Programo, reviso PRs e investigo bugs.");
    expect(text).not.toContain("Você me pediu");
    expect(text).not.toContain("bugs..");
  });

  test("a step's button opens its dialog; saving confirms the step", async () => {
    const state = withSetup(seedState());
    await openDm(state);
    const who = [...(card()?.querySelectorAll<HTMLElement>(".setup-row") ?? [])].find((r) =>
      r.textContent?.includes("Falar com todos de Acme"),
    );
    expect(who).toBeTruthy();
    await click(within(who as HTMLElement).getByRole("button", { name: "Escolher" }));
    const dialog = screen().getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Salvar" }));
    expect(state.calls).toContainEqual({ method: "agents.confirmSetup", args: [ORG_ID, ADA_ID, "who"] });
    expect(card()?.textContent).toContain("Falo com todos de Acme");
  });

  test("with nothing left, its greeting asks for no help over a card that is all done", async () => {
    const state = withSetup(seedState(), ["apps", "who", "how"]);
    await openDm(state);
    expect(card()?.textContent).toContain("3 de 3");
    expect(document.body.textContent).not.toContain("Pra eu começar");
  });

  test("an agent made before the checklist shows none: its empty conversation as before", async () => {
    const state = seedState();
    await openDm(state);
    expect(card()).toBeNull();
  });

  test("an agent in use (it finished work once) shows none, done or not, to whoever manages it too", async () => {
    const state = withSetup(seedState(), ["apps", "who", "how"]);
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada?.setup) ada.setup = { ...ada.setup, used: true };
    await openDm(state);
    expect(card()).toBeNull();
    expect(document.body.textContent).not.toContain("Estou pronto");
  });

  test("alone in a personal workspace nobody else could talk to it, nor a channel to join: neither step, back once someone joins (ADR 0159)", async () => {
    const personal = (alone: boolean) => {
      const state = withSetup(seedState());
      const org = state.me?.organizations[0];
      if (org) org.mode = "personal";
      if (alone) state.members = state.members.filter((m) => m.userId === state.me?.user.id);
      return state;
    };
    await openDm(personal(true));
    expect(card()?.querySelectorAll(".setup-row")).toHaveLength(2);
    cleanup();
    await openDm(personal(false));
    expect(card()?.querySelectorAll(".setup-row")).toHaveLength(4);
  });
});

describe("the setup checklist on a new agent's page", () => {
  test("its × closes it whatever is left, and it stays closed; its chat keeps its own", async () => {
    const state = withSetup(seedState(), ["who", "how"]);
    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    const page = card();
    expect(page?.dataset.place).toBe("profile");
    // Its apps are still left.
    expect(page?.textContent).toContain("4 de 5");
    await click(within(page as HTMLElement).getByRole("button", { name: "Fechar" }));
    expect(state.calls).toContainEqual({ method: "agents.closeSetup", args: [ORG_ID, ADA_ID] });
    expect(card()).toBeNull();
    cleanup();
    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    expect(card()).toBeNull();
    cleanup();
    await openDm(state);
    expect(card()?.dataset.place).toBe("dm");
    // In its chat it is the first message: no × there.
    expect(within(card() as HTMLElement).queryByRole("button", { name: "Fechar" })).toBeNull();
  });
});

describe("a template agent's greeting", () => {
  test("in its own role, never 'Você me pediu', and never a doubled period", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: null, done: [] };
      ada.role = "Atendimento";
      ada.instructions = "Responde os clientes no WhatsApp.";
    }
    await openDm(state);
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Você me pediu");
    expect(text).toContain("a nova de atendimento");
  });

  test("an agent with no role says back what it was asked, closing its sentence once", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: null, done: [] };
      ada.role = "";
      ada.instructions = "Responde os clientes no WhatsApp.";
    }
    await openDm(state);
    expect(document.body.textContent).toContain("Você me pediu: “Responde os clientes no WhatsApp”.");
    expect(document.body.textContent).not.toContain(".”.");
  });

  test("apps skipped on the right hand's card stay skipped for the team's agents", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) ada.setup = { role: "dev", done: [] };
    if (ada)
      state.agents.push({
        ...ada,
        id: "lodi-x",
        name: "Lodi",
        handle: "lodi",
        builtin: "right_hand",
        setup: { role: null, done: ["apps"] },
      });
    await openDm(state);
    expect(card()?.textContent).toContain("Sem apps por enquanto");
  });
});

describe("the agents an onboarding import left for later (ADR 0264 addendum of 2026-11-29)", () => {
  const rest = { app: "Meus bots", names: ["Ana", "Bia", "Caio"] };
  const agent = (key: string, name: string, role: string) => ({
    key,
    name,
    handle: key,
    role,
    instructions: `${role}.`,
    model: null,
    appearance: {},
    skills: [],
  });
  const withRest = (state: FakeState) => {
    withSetup(state);
    state.firstDelivery = {
      agentId: ADA_ID,
      area: "import",
      task: "",
      armedAt: new Date().toISOString(),
      firedAt: null,
      runId: null,
      rest,
    };
    state.firstAgentRest = {
      ...rest,
      bundle: {
        format: "agenteschat.bundle",
        version: 1,
        source: { app: "openbotrun", ref: "time", name: "Time", files: [] },
        agents: [
          agent("ana", "Ana", "Atendimento"),
          agent("bia", "Bia", "Financeiro"),
          agent("caio", "Caio", "Vendas"),
        ],
        skills: [],
        channels: [],
        routines: [],
        notes: [],
        todo: [],
        leftOut: [],
      },
    };
    return state;
  };
  const restRow = () =>
    [...(card()?.querySelectorAll<HTMLElement>(".setup-row") ?? [])].find((r) =>
      r.textContent?.includes("Trazer Ana, Bia e Caio"),
    );

  test("its first agent's checklist has their row, counted; Trazer opens the import read already, and once they came they go", async () => {
    const state = withRest(seedState());
    await openDm(state);
    expect(restRow()?.textContent).toContain("Os outros 3 do Meus bots, cada um com as rotinas e skills dele.");
    expect(card()?.textContent).toContain("2 de 4");
    await click(within(restRow() as HTMLElement).getByRole("button", { name: "Trazer" }), 16);
    expect(state.calls.map((c) => c.method)).toContain("firstAgents.rest");
    const dialog = screen().getByRole("dialog", { name: "Trazer agentes de outro app" });
    // The export as read: the three picked, nothing to paste again.
    await click(within(dialog).getByRole("button", { name: /^Importar \d+ ite/ }), 16);
    expect(["Ana", "Bia", "Caio"].every((n) => state.agents.some((a) => a.name === n))).toBe(true);
    await click(within(screen().getByRole("dialog")).getAllByRole("button", { name: "Fechar" })[0] as HTMLElement, 12);
    expect(state.calls.map((c) => c.method)).toContain("firstAgents.dropRest");
    expect(restRow()).toBeUndefined();
    expect(card()?.textContent).toContain("2 de 3");
  });

  test("Agora não lets them go; closing the import with nothing brought keeps them", async () => {
    const state = withRest(seedState());
    await openDm(state);
    await click(within(restRow() as HTMLElement).getByRole("button", { name: "Trazer" }), 16);
    await click(within(screen().getByRole("dialog")).getAllByRole("button", { name: "Fechar" })[0] as HTMLElement, 12);
    expect(state.calls.map((c) => c.method)).not.toContain("firstAgents.dropRest");
    expect(restRow()).toBeTruthy();
    await click(within(restRow() as HTMLElement).getByRole("button", { name: "Agora não" }), 12);
    expect(state.calls.map((c) => c.method)).toContain("firstAgents.dropRest");
    expect(restRow()).toBeUndefined();
  });

  test("another agent's checklist has no such row", async () => {
    const state = withRest(seedState());
    if (state.firstDelivery) state.firstDelivery.agentId = "someone-else";
    await openDm(state);
    expect(card()).toBeTruthy();
    expect(restRow()).toBeUndefined();
  });
});
