import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, fakeBrowserOf, LODI_ID, ORG_ID, seedDm, seedState, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const DM = `dm-${LODI_ID}`;
const LONG =
  "Revisar a campanha de Natal inteira com todos os anúncios, públicos, orçamentos e relatórios de cada canal antes da reunião de sexta-feira";

/** Lodi's DM with one reply that sent the board, a long-named task and Ada's screen, and two it can't show. */
async function open(options: { forbidden?: boolean; checking?: boolean } = {}) {
  const state = withRightHand(seedState());
  seedDm(state, { type: "agent", id: LODI_ID });
  const api = createFakeApi(state);
  if (options.forbidden) fakeBrowserOf.get(api)?.forbidden.add(ADA_ID);
  const task = await api.issues.create(ORG_ID, { title: LONG });
  // Whether this person may open the task never comes back.
  if (options.checking) api.issues.get = () => new Promise(() => {});
  const reply: Message = {
    id: "m-views",
    channelId: DM,
    threadId: null,
    author: { type: "agent", id: LODI_ID },
    body: "Abre o quadro de tarefas, a tarefa e a tela da Ada.",
    mentionedAgentIds: [],
    agentRunId: "r-views",
    meta: {
      views: [
        { kind: "board", id: ORG_ID },
        { kind: "task", id: task.id, number: task.number },
        { kind: "screen", id: ADA_ID },
        // Kept by a newer server, or a task gone: no button.
        { kind: "map", id: "x" },
        { kind: "task", id: "00000000-0000-4000-8000-0000000000ff", number: 999 },
      ],
    },
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  };
  state.messages.push(reply);
  const r = await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
  await settle(8);
  await act(async () => r.sockets.last().open());
  await settle(4);
  const row = document.querySelector<HTMLElement>(".iw-chips");
  if (!row) throw new Error("no buttons under the reply");
  return { r, task, row, chips: () => [...row.querySelectorAll(".iw-chip")].map((c) => c.textContent) };
}

test("a reply that sent pages on the outside chat shows the same pages here as buttons, opening them in the app", async () => {
  const { r, task, row, chips } = await open();
  expect(chips()).toEqual(["Tarefas", `#${task.number} ${LONG}`, "Tela de Ada"]);
  expect(within(row).getByRole("link", { name: "Tarefas" }).getAttribute("href")).toBe(`/org/${ORG_ID}/issues`);
  const one = within(row).getByRole("link", { name: `#${task.number} ${LONG}` });
  expect(one.getAttribute("href")).toBe(`/org/${ORG_ID}/issues/${task.number}`);
  // Never the link the outside chat got: the app's own pages.
  expect([...row.querySelectorAll("a")].every((a) => !a.getAttribute("href")?.includes("#t="))).toBe(true);

  // Ada's screen opens her computer over the conversation, which stays where it is.
  const at = r.router.state.location.pathname;
  await act(async () => fireEvent.click(within(row).getByRole("link", { name: "Tela de Ada" })));
  await settle(8);
  expect(screen().getByRole("dialog", { name: "Computador da Ada" })).toBeTruthy();
  expect(r.router.state.location.pathname).toBe(at);
});

test("a screen this person may not watch has no button: the app's own rule, as on its other entries", async () => {
  const { task, chips } = await open({ forbidden: true });
  expect(chips()).toEqual(["Tarefas", `#${task.number} ${LONG}`]);
});

test("a task still being checked for this person has no button yet, rather than one that may vanish", async () => {
  const { chips } = await open({ checking: true });
  expect(chips()).toEqual(["Tarefas", "Tela de Ada"]);
});
