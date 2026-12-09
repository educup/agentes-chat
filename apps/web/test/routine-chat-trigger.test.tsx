import { afterEach, describe, expect, test } from "bun:test";
import { ptBR } from "@agenteschat/i18n";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { ApiClient } from "@agenteschat/client";
import { chatFilterOf } from "@agenteschat/client/lib/routine-chat";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** An in-chat trigger (ADR 0284): its channels and filters under the event, and last week's count. */

afterEach(() => cleanup());

const click = (el: Element) => act(async () => fireEvent.click(el));
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));
const pick = async (combobox: HTMLElement, option: RegExp) => {
  combobox.focus();
  await act(async () => {
    fireEvent.keyDown(combobox, { key: "Enter" });
    fireEvent.keyUp(combobox, { key: "Enter" });
  });
  await click(within(screen().getByRole("listbox")).getByRole("option", { name: option }));
  await settle(4);
};

async function newRoutineForm(api: ApiClient) {
  await renderApp(`/org/${ORG_ID}/routines`, { api });
  await settle(8);
  await click(screen().getAllByRole("button", { name: "Nova rotina" })[0] as HTMLElement);
  await settle(4);
  const form = screen().getByRole("dialog", { name: "Nova rotina" });
  await click(within(form).getByRole("radio", { name: "Evento" }));
  await settle(6);
  return form;
}

describe("Rotinas: a message in a channel", () => {
  test("its channels and words, a regular expression held back with its reason, and last week's count", async () => {
    const api = createFakeApi(seedState());
    const form = await newRoutineForm(api);
    await pick(within(form).getByRole("combobox", { name: "Evento" }), /Mensagem num canal/);
    expect(form.textContent).toContain("Quais mensagens no chat");
    expect(form.textContent).toContain("Escolha os canais");
    const save = within(form).getByRole("button", { name: "Criar rotina" });
    expect(save.hasAttribute("disabled")).toBe(true);

    await click(within(form).getByRole("checkbox", { name: "#eng" }));
    await settle(6);
    expect(form.textContent).toContain("Teria disparado uma vez na semana passada.");

    const words = within(form).getByLabelText("Tem uma destas palavras");
    await type(words, "incidente");
    await act(async () => fireEvent.keyDown(words, { key: "Enter" }));
    await type(within(form).getByLabelText("Expressão regular"), "(a+)+");
    expect(form.textContent).toContain(ptBR.routines.chat.regexProblem.unsafe);
    expect(save.hasAttribute("disabled")).toBe(true);
    await type(within(form).getByLabelText("Expressão regular"), "^#\\d+");
    expect(save.hasAttribute("disabled")).toBe(false);

    await type(within(form).getByLabelText("O que fazer"), "Abra uma tarefa para o incidente.");
    await click(save);
    await settle(6);
    const created = (await api.routines.list(ORG_ID)).find((r) => r.trigger.type === "event" && r.trigger.chat);
    expect(created?.trigger).toMatchObject({
      type: "event",
      event: "chat.message",
      chat: { contains: ["incidente"], regex: "^#\\d+", authors: "person" },
    });
    const chat = created?.trigger.type === "event" ? created.trigger.chat : undefined;
    expect(chat?.channelIds).toHaveLength(1);
  });

  test("legacy app-only filters explain why an eligible author is needed", async () => {
    const api = createFakeApi(seedState());
    const name = "Rotina de apps antiga";
    await api.routines.create(ORG_ID, {
      agentId: ADA_ID,
      name,
      prompt: "Resuma o incidente.",
      target: { type: "dm" },
      trigger: { type: "event", event: "chat.message", chat: chatFilterOf({ authors: "app", channelIds: [ENG_ID] }) },
    });
    await renderApp(`/org/${ORG_ID}/routines`, { api });
    await settle(8);
    const card = screen().getByRole("article", { name });
    const menu = within(card).getByRole("button", { name: `Mais ações: ${name}` });
    menu.focus();
    await act(async () => {
      fireEvent.keyDown(menu, { key: "Enter" });
      fireEvent.keyUp(menu, { key: "Enter" });
    });
    await click(within(screen().getByRole("menu")).getByRole("menuitem", { name: "Editar" }));
    const details = screen().getByRole("dialog", { name });
    await click(within(details).getByRole("button", { name: /^Quando: / }));
    await settle(4);
    const form = screen().getByRole("dialog", { name: "Quando" });
    expect(form.textContent).toContain(ptBR.routines.chat.appsExcluded);
    expect(within(form).getByRole("button", { name: "Salvar" }).hasAttribute("disabled")).toBe(true);
    await pick(within(form).getByRole("combobox", { name: ptBR.routines.chat.authors }), /Pessoas/);
    expect(form.textContent).not.toContain(ptBR.routines.chat.appsExcluded);
    expect(within(form).getByRole("button", { name: "Salvar" }).hasAttribute("disabled")).toBe(false);
  });

  test("a reaction asks for its emojis", async () => {
    const form = await newRoutineForm(createFakeApi(seedState()));
    await pick(within(form).getByRole("combobox", { name: "Evento" }), /Reação num canal/);
    await click(within(form).getByRole("checkbox", { name: "#eng" }));
    await settle(4);
    expect(within(form).getByRole("button", { name: "Criar rotina" }).hasAttribute("disabled")).toBe(true);
    const emojis = within(form).getByLabelText("Emojis");
    await type(emojis, "🚀");
    await act(async () => fireEvent.keyDown(emojis, { key: "Enter" }));
    await settle(4);
    expect(form.textContent).toContain("Teria disparado uma vez na semana passada.");
    expect(within(form).getByRole("checkbox", { name: "Só nas mensagens do agente desta rotina" })).toBeTruthy();
  });
});
