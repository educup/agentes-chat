import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, GENERAL_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

const PLAN_ID = "0193b6a4-7c1e-7d2a-9f3b-1a2b3c4d5e6f";

/** The seed plus one message of João in #general. */
const withPlan = () => {
  const state = seedState();
  state.messages.push({
    id: PLAN_ID,
    channelId: GENERAL_ID,
    threadId: null,
    author: { type: "person", id: "u-joao" },
    body: "Rodar a migração de preços na sexta de manhã. Mandar o e-mail às 10h de sábado.",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date().toISOString(),
  });
  return state;
};

const composer = () => screen().getByRole("combobox", { name: /Mensagem para/ }) as HTMLTextAreaElement;

/** Selects `words` inside the message's text, as a drag would. */
const select = async (words: string) => {
  const text = [...document.querySelectorAll(".ac-msg__text")].find((el) => el.textContent?.includes(words));
  const walker = document.createTreeWalker(text as Node, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && !node.textContent?.includes(words)) node = walker.nextNode();
  if (!node) throw new Error(`no text with ${words}`);
  const start = node.textContent?.indexOf(words) ?? 0;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + words.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => void document.dispatchEvent(new Event("selectionchange")));
};

describe("Citar: several passages in one message", () => {
  test("Citar by the selection and the Q key put each passage in the draft, and Enter sends them with their source", async () => {
    const state = withPlan();
    await renderApp(`/org/${ORG_ID}/c/${GENERAL_ID}`, { api: createFakeApi(state) });
    await settle(8);

    await select("na sexta de manhã");
    const button = screen().getByRole("button", { name: /Citar/ });
    await act(async () => fireEvent.click(button));
    await settle(2);
    expect(composer().value).toBe("> na sexta de manhã\n");
    expect(screen().queryByRole("button", { name: /Citar/ })).toBeNull();

    await act(async () => fireEvent.change(composer(), { target: { value: `${composer().value}Na quinta.` } }));
    composer().setSelectionRange(composer().value.length, composer().value.length);
    await select("às 10h de sábado");
    await act(async () => fireEvent.keyDown(document.body, { key: "q" }));
    await settle(2);
    expect(composer().value).toBe("> na sexta de manhã\nNa quinta.\n\n> às 10h de sábado\n");

    await act(async () => fireEvent.change(composer(), { target: { value: `${composer().value}Segunda.` } }));
    await act(async () => fireEvent.keyDown(composer(), { key: "Enter" }));
    await settle(4);
    const post = state.calls.find((c) => c.method === "chat.post")?.args[2] as Record<string, unknown>;
    expect(post.body).toBe("> na sexta de manhã\nNa quinta.\n\n> às 10h de sábado\nSegunda.");
    expect(post.quotes).toEqual([
      { text: "na sexta de manhã", messageId: PLAN_ID, line: 0 },
      { text: "às 10h de sábado", messageId: PLAN_ID, line: 3 },
    ]);
  });
});
