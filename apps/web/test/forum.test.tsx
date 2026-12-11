import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { forumFixture, seedForum } from "./forum-fixture";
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
  await click(screen().getByRole("button", { name: "Quadro" }));
  await click(screen().getByText("Planning the next release"));
  expect(screen().queryByRole("complementary", { name: "Thread" })).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Lista" })).toBeTruthy();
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
  await click(screen().getByRole("button", { name: "Quadro" }));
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
  await click(dialog.getByRole("button", { name: "Adicionar automação" }));
  const save = dialog.getByRole("button", { name: "Salvar" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  const name = dialog.getAllByLabelText("Nome").at(-1) as HTMLElement;
  await act(async () => fireEvent.change(name, { target: { value: "Escalate" } }));
  await click(dialog.getByRole("button", { name: "Adicionar ação" }));
  expect(dialog.getAllByText("Ação")).toHaveLength(2);
  expect(save.disabled).toBe(false);
  await click(save);
  expect(screen().queryByRole("dialog")).toBeNull();
});
