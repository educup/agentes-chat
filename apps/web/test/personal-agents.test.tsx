import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Agent } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { NEW_AGENT_EVENT } from "../src/components/new-agent/events";
import { createFakeApi, ENG_ID, JOAOS_DOT_ID, MY_DOT_ID, ORG_ID, seedState, withPersonalAgents } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/* Personal agents in the web app (ADR 0283 §4, §7, §9, §12): the label, mentions by the ids a message stored, the
 * picker's own group, the sidebar's section, "Para mim", the owner's page and the admin's pause. */

afterEach(() => cleanup());

const MINE = MY_DOT_ID;
const JOAOS = JOAOS_DOT_ID;
const world = () => withPersonalAgents(seedState());

const go = async (path: string, state = world()) => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  return { ...r, state };
};
const composer = () => screen().getByRole("combobox", { name: /Mensagem para/ }) as HTMLTextAreaElement;
const typeIn = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    fireEvent.change(el, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  });

describe("a personal agent in a conversation", () => {
  test("someone else's mention reads whose it is, from the ids the message stored", async () => {
    await go(`c/${ENG_ID}`);
    const row = screen()
      .getByText(/resume o canal pra mim/)
      .closest("[data-message-id]") as HTMLElement | null;
    expect(row?.textContent ?? document.body.textContent).toContain("@Dot (de João)");
  });

  test("the @ list offers my own personal agents in their group, never João's", async () => {
    await go(`c/${ENG_ID}`);
    await typeIn(composer(), "@do");
    const list = screen().getByRole("listbox", { name: "Pessoas e agentes" });
    expect(list.textContent).toContain("Seus agentes");
    const options = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    expect(options.filter((o) => o.includes("@dot"))).toHaveLength(1);
  });
});

describe("the sidebar", () => {
  test("my own personal agents have their section, above the team's", async () => {
    await go(`c/${ENG_ID}`);
    const section = document.body.querySelector('[data-section="mine"]') as HTMLElement | null;
    expect(section?.textContent).toContain("Seus agentes");
    expect(section?.textContent).toContain("Dot");
  });
});

describe("Criar agente", () => {
  test("'Para mim' makes my own agent, in my namespace", async () => {
    const { state } = await go(`c/${ENG_ID}`);
    await act(async () => window.dispatchEvent(new CustomEvent(NEW_AGENT_EVENT)));
    await settle(8);
    const dialog = screen().getByRole("dialog", { name: "Criar agente" });
    expect(within(dialog).getByRole("radio", { name: /Para mim/ })).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Continuar" })));
    await settle(4);
    const form = screen().getByRole("dialog", { name: "Para mim" });
    await act(async () => fireEvent.change(within(form).getByLabelText("Nome"), { target: { value: "Dot" } }));
    // @dot is already one of mine: the field says so and Create waits.
    expect(form.textContent).toContain("@dot");
    await act(async () => fireEvent.change(within(form).getByLabelText("Nome"), { target: { value: "Rita" } }));
    await act(async () => fireEvent.click(within(form).getByRole("button", { name: "Criar agente" })));
    await settle(8);
    const made = state.calls.find((c) => c.method === "agents.create")?.args[1] as {
      scope?: string;
      handle?: string;
      credentialId?: unknown;
    };
    expect(made?.scope).toBe("personal");
    expect(made?.handle).toBe("rita");
    expect(made?.credentialId).toBeUndefined();
    expect(state.agents.some((a) => a.name === "Rita" && a.scope === "personal")).toBe(true);
  });

  test("a server without personal agents opens today's dialog", async () => {
    const state = world();
    state.instanceApi = 1;
    await go(`c/${ENG_ID}`, state);
    await act(async () => window.dispatchEvent(new CustomEvent(NEW_AGENT_EVENT)));
    await settle(8);
    expect(screen().queryByRole("radio", { name: /Para mim/ })).toBeNull();
  });
});

describe("its page", () => {
  test("its owner reads 'Pessoal'; who talks to it and its budget are fixed, so not shown", async () => {
    await go(`agents/${MINE}?tab=settings`);
    expect(document.body.textContent).toContain("Pessoal");
    expect(screen().queryByRole("heading", { name: /Quem pode falar/ })).toBeNull();
    expect(screen().queryByRole("heading", { name: "Orçamento" })).toBeNull();
  });

  test("an admin pauses someone's personal agent from its ⋯", async () => {
    const state = world();
    const joaos = state.agents.find((a) => a.id === JOAOS) as Agent;
    Object.assign(joaos, { seesDetails: true, listed: true, instructions: "Ajudo o João." });
    await go(`agents/${JOAOS}`, state);
    expect(document.body.textContent).toContain("Pessoal (de João)");
    await act(async () =>
      fireEvent.pointerDown(screen().getByRole("button", { name: "Mais ações" }), { button: 0, ctrlKey: false }),
    );
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("menuitem", { name: "Pausar" })));
    await settle(4);
    expect(
      state.calls.some((c) => c.method === "agents.setAdminHold" && c.args[1] === JOAOS && c.args[2] === true),
    ).toBe(true);
  });
});
