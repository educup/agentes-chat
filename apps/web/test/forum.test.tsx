import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { ApiError } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { forumFixture, seedDecision, seedForum } from "./forum-fixture";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(5);
};
async function show() {
  const state = seedState();
  seedForum(state);
  const api = createFakeApi(state);
  forumFixture(api, state);
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
}
test("a forum opens the existing thread beside its board", async () => {
  await show();
  await click(screen().getByRole("radio", { name: "Quadro" }));
  await click(screen().getByText("Planning the next release"));
  expect(screen().queryByRole("complementary", { name: "Thread" })).toBeTruthy();
  expect(screen().queryByRole("radio", { name: "Lista" })).toBeTruthy();
});
test("a new post needs a title, a description and the required template fields", async () => {
  await show();
  await click(screen().getByRole("button", { name: "Nova publicação" }));
  const dialog = within(screen().getByRole("dialog"));
  const publish = dialog.getByRole("button", { name: "Publicar" }) as HTMLButtonElement;
  expect(publish.disabled).toBe(true);
  await act(async () => fireEvent.change(dialog.getByLabelText("Título da publicação"), { target: { value: "Plan" } }));
  expect(publish.disabled).toBe(true);
  await act(async () =>
    fireEvent.change(dialog.getByLabelText("Descrição"), { target: { value: "Discuss our next release" } }),
  );
  expect(publish.disabled).toBe(true);
  await act(async () => fireEvent.change(dialog.getByLabelText(/Goal/), { target: { value: "Agree on next steps" } }));
  expect(publish.disabled).toBe(false);
});
test("moving a linked post to resolved waits for confirmation and then shows pending sync", async () => {
  const state = seedState();
  seedForum(state);
  const api = createFakeApi(state);
  forumFixture(api, state);
  const root = state.messages.find((m) => m.id === "m-1");
  if (!root || !api.forum) throw new Error("Missing post");
  const linked = { ...(root.meta?.forum as object), externalId: "item" };
  const endpoint = api.forum(ORG_ID, ENG_ID);
  let requested = false;
  api.forum = () => ({
    ...endpoint,
    list: async () => ({ messages: [{ ...root, meta: { forum: { ...linked, resolvePending: requested } } }] }),
    patch: async (_, data) => {
      requested = data.status === "resolved";
      return root;
    },
  });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  await click(screen().getByRole("radio", { name: "Quadro" }));
  const dataTransfer = { setData: () => {} };
  await act(async () => fireEvent.dragStart(screen().getByRole("article"), { dataTransfer }));
  await act(async () => fireEvent.drop(screen().getByRole("group", { name: "Resolvido" }), { dataTransfer }));
  await settle(4);
  expect(requested).toBe(false);
  await click(screen().getByRole("button", { name: "Solicitar resolução" }));
  expect(requested).toBe(true);
  expect(screen().getByText("Aguardando confirmação da origem")).toBeTruthy();
});

test("automation configuration requires a name and can add a second action", async () => {
  await show();
  await click(screen().getByRole("button", { name: "Configurações do fórum" }));
  const dialog = within(screen().getByRole("dialog"));
  await click(dialog.getByRole("radio", { name: /Automações/ }));
  await click(dialog.getByRole("button", { name: "Adicionar automação" }));
  const save = dialog.getByRole("button", { name: "Salvar" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  const name = dialog.getAllByLabelText("Nome").at(-1) as HTMLElement;
  await act(async () => fireEvent.change(name, { target: { value: "Escalate" } }));
  expect(name.closest("details")?.open).toBe(true);
  await click(dialog.getByRole("button", { name: "Adicionar ação" }));
  expect(dialog.getAllByText("Ação")).toHaveLength(2);
  expect(save.disabled).toBe(false);
  await click(save);
  expect(screen().queryByRole("dialog")).toBeNull();
});

async function discussion(patch: Record<string, unknown> = {}) {
  const state = seedState();
  const approval = seedDecision(state, patch);
  const api = createFakeApi(state);
  forumFixture(api, state);
  const { sockets } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  await click(screen().getByText("Planning the next release"));
  await settle(8);
  const thread = within(screen().getByRole("complementary", { name: "Thread" }));
  const calls = () => state.calls.filter((c) => c.method === "chat.decideApproval").map((c) => c.args);
  return { thread, calls, approval, sockets, state, api };
}
for (const [button, decision, result] of [
  ["Aprovar", "approve", "Aprovado, aguardando o agente"],
  ["Cancelar", "reject", "Cancelado"],
] as const) {
  test(`discussion shows literal preview and waits for ${decision}`, async () => {
    const { thread, calls, approval } = await discussion();
    const preview = thread.getByText(/\*\*Plan\*\*/);
    expect(preview.textContent).toBe(approval.preview);
    expect(preview.querySelector("a")).toBeNull();
    expect(calls()).toEqual([]);
    await click(thread.getByRole("button", { name: button }));
    expect(calls()).toEqual([[ORG_ID, ENG_ID, "m-2", { decision, operation_id: approval.operation_id }]]);
    expect(thread.getByText(result)).toBeTruthy();
    expect(thread.queryByRole("button", { name: "Aprovar" })).toBeNull();
  });
}
for (const [patch, label] of [
  [{ requester_id: "another" }, "Aguardando aprovação"],
  [{ expires_at: new Date(0).toISOString() }, "Expirou. Solicite uma nova ação."],
  [{ operation_id: "bad" }, "Solicitação inválida. Peça uma nova ação."],
] as const) {
  test(`discussion is read only for ${label}`, async () => {
    const { thread, calls } = await discussion(patch);
    expect(thread.getByText(label)).toBeTruthy();
    expect(thread.queryByRole("button", { name: "Aprovar" })).toBeNull();
    expect(thread.queryByRole("button", { name: "Cancelar" })).toBeNull();
    expect(calls()).toEqual([]);
  });
}

test("a late approval response cannot overwrite the agent's live result", async () => {
  const { thread, sockets, state, api, approval } = await discussion();
  const socket = sockets.last();
  await act(async () => socket.open());
  await act(async () => socket.push({ type: "subscribed", channelId: ENG_ID }));
  const reply = state.messages.find((m) => m.id === "m-2");
  if (!reply) throw new Error("Missing reply");
  const pending = Promise.withResolvers<{ status: string }>();
  api.chat.decideApproval = () => pending.promise;
  await click(thread.getByRole("button", { name: "Aprovar" }));
  expect((thread.getByRole("button", { name: "Cancelar" }) as HTMLButtonElement).disabled).toBe(true);
  for (const [status, label] of [
    ["claimed", "Em andamento"],
    ["completed", "Concluído"],
  ] as const) {
    const message = { ...reply, meta: { approval: { ...approval, status } } };
    await act(async () =>
      socket.push({
        type: "event",
        channelId: ENG_ID,
        event: { type: "message.created", channelId: ENG_ID, messageId: reply.id, message },
      }),
    );
    await settle(5);
    expect(thread.getByText(label)).toBeTruthy();
  }
  await act(async () => pending.resolve({ status: "approved" }));
  await settle(5);
  expect(thread.getByText("Concluído")).toBeTruthy();
});

test("an unavailable action shows a refusal and stops offering decisions", async () => {
  const { thread, api } = await discussion();
  api.chat.decideApproval = async () => {
    throw new ApiError(409, "conflict", "Unavailable");
  };
  await click(thread.getByRole("button", { name: "Aprovar" }));
  expect(thread.getByText("Solicitação inválida. Peça uma nova ação.")).toBeTruthy();
  expect(thread.getByRole("alert")).toBeTruthy();
  expect(thread.queryByRole("button", { name: "Aprovar" })).toBeNull();
});

test("view selection is exclusive and supports arrow keys", async () => {
  await show();
  const list = screen().getByRole("radio", { name: "Lista", checked: true });
  await act(async () => fireEvent.keyDown(list, { key: "ArrowRight" }));
  expect(screen().getByRole("radio", { name: "Quadro", checked: true })).toBeTruthy();
  expect(list.getAttribute("aria-checked")).toBe("false");
  await click(list);
  expect(list.getAttribute("aria-checked")).toBe("true");
});
test("filters live in a popover and clearing them preserves the search", async () => {
  await show();
  const input = screen().getByRole("searchbox", { name: "Buscar publicações" }) as HTMLInputElement;
  await act(async () => fireEvent.change(input, { target: { value: "Planning" } }));
  for (const name of ["Remover Não lidas", "Limpar filtros"]) {
    await click(screen().getByRole("button", { name: "Filtros" }));
    const panel = within(screen().getByRole("dialog", { name: "Filtros" }));
    await click(panel.getByRole("button", { name: "Não lidas" }));
    await click(panel.getByRole("button", { name: "Concluir" }));
    expect(screen().queryByRole("dialog", { name: "Filtros" })).toBeNull();
    await click(screen().getByRole("button", { name }));
    expect(input.value).toBe("Planning");
    expect(screen().getByText("Planning the next release")).toBeTruthy();
  }
});
test("a failed settings save preserves edits for retry", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  forumFixture(api, state);
  if (!api.forum) throw new Error("Missing forum");
  const endpoint = api.forum(ORG_ID, ENG_ID);
  let attempts = 0;
  api.forum = () => ({
    ...endpoint,
    save: async (patch) => {
      if (!attempts++) throw new ApiError(409, "conflict", "Unavailable");
      return endpoint.save(patch);
    },
  });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  await click(screen().getByRole("button", { name: "Configurações do fórum" }));
  const dialog = within(screen().getByRole("dialog"));
  await click(dialog.getByRole("button", { name: "Remover Design" }));
  await click(dialog.getByRole("button", { name: "Salvar" }));
  expect(dialog.getByRole("alert")).toBeTruthy();
  expect((dialog.getByLabelText("Etiquetas separadas por vírgulas") as HTMLInputElement).value).toBe("Feedback");
  await click(dialog.getByRole("button", { name: "Salvar" }));
  expect(screen().getByText("Configurações do fórum salvas")).toBeTruthy();
  expect((await endpoint.settings()).tags).toEqual(["Feedback"]);
});

async function openPostMenu() {
  const button = screen().getByRole("button", { name: "Opções da publicação" });
  await act(async () => {
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyUp(button, { key: "Enter" });
  });
  await settle(3);
  return within(screen().getByRole("menu", { name: "Opções da publicação" }));
}
async function openChoices(item: HTMLElement) {
  await act(async () => {
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowRight" });
  });
  await settle(3);
  return within(screen().getAllByRole("menu").at(-1) as HTMLElement);
}
test("the post menu shows current values and changes status from the keyboard without expanding the card", async () => {
  await show();
  const card = within(screen().getByRole("article"));
  const menu = await openPostMenu();
  expect(card.queryByRole("menu")).toBeNull();
  expect(menu.getByRole("menuitem", { name: /Responsável.*Sem responsável/ })).toBeTruthy();
  expect(menu.getByRole("menuitem", { name: /Prioridade.*Alta/ })).toBeTruthy();
  const picker = await openChoices(menu.getByRole("menuitem", { name: /Situação.*Aberto/ }));
  expect(picker.getByRole("menuitemradio", { name: "Aberto", checked: true })).toBeTruthy();
  await click(picker.getByRole("menuitemradio", { name: "Em andamento" }));
  expect(screen().queryByRole("menu")).toBeNull();
  expect(screen().getByText("Em andamento")).toBeTruthy();
});
test("pin and tags remain checkable, and Escape returns to the post", async () => {
  await show();
  const menu = await openPostMenu();
  await click(menu.getByRole("menuitemcheckbox", { name: "Fixar publicação", checked: true }));
  expect(menu.getByRole("menuitemcheckbox", { name: "Fixar publicação", checked: false })).toBeTruthy();
  const tags = await openChoices(menu.getByRole("menuitem", { name: /Etiquetas/ }));
  expect(tags.getByRole("menuitemcheckbox", { name: "Design", checked: true })).toBeTruthy();
  await click(tags.getByRole("menuitemcheckbox", { name: "Feedback", checked: false }));
  expect(tags.getByRole("menuitemcheckbox", { name: "Feedback", checked: true })).toBeTruthy();
  await act(async () => fireEvent.keyDown(document, { key: "Escape" }));
  await settle(4);
  expect(screen().queryByRole("menu")).toBeNull();
  expect(within(screen().getByRole("article")).getByText("Feedback")).toBeTruthy();
});
test("linked post menu requires confirmation and hides status while a resolution is pending", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  forumFixture(api, state);
  const root = state.messages.find((m) => m.id === "m-1");
  if (!root || !api.forum) throw new Error("Missing post");
  const endpoint = api.forum(ORG_ID, ENG_ID);
  let requested = false;
  api.forum = () => ({
    ...endpoint,
    list: async () => ({
      messages: [
        {
          ...root,
          meta: { forum: { ...(root.meta?.forum as object), externalId: "case", resolvePending: requested } },
        },
      ],
    }),
    patch: async (_, data) => {
      requested = data.status === "resolved";
      return root;
    },
  });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  const menu = await openPostMenu();
  const picker = await openChoices(menu.getByRole("menuitem", { name: /Situação/ }));
  await click(picker.getByRole("menuitemradio", { name: "Resolvido" }));
  expect(requested).toBe(false);
  await click(screen().getByRole("button", { name: "Solicitar resolução" }));
  expect(requested).toBe(true);
  const pending = await openPostMenu();
  expect(pending.queryByRole("menuitem", { name: /Situação/ })).toBeNull();
  expect(pending.getByText("Aguardando confirmação da origem")).toBeTruthy();
});
