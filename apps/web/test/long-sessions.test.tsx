import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { keys, type Message } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MESSAGES_KEPT, trimming } from "@/pages/ChannelPage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// The trim's wait is ended by hand: hundreds of rows take as long to draw as the machine makes them, and no check
// races a clock against that.
const WAIT = trimming.wait;
let due: (() => void) | null = null;
afterEach(() => {
  trimming.wait = WAIT;
  due = null;
  Reflect.deleteProperty(document, "hidden");
  cleanup();
});

/** A busy channel's latest list after a long session: more than the conversation keeps. */
const many = (count: number): Message[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `m-${i}`,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "person", id: "u-joao" },
    body: `linha ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(),
  }));

const list = () => screen().getByRole("region", { name: "Mensagens" });

const waitEnds = () => {
  const run = due;
  due = null;
  run?.();
};

/** The page's next frame, after every one it asked for before. */
const nextFrame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

async function openWith(count: number) {
  trimming.wait = (run) => {
    due = run;
    return () => {
      due = null;
    };
  };
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(seedState()) });
  await settle(5);
  const qc = r.services.queryClient;
  const key = keys.messages(ORG_ID, ENG_ID);
  await act(async () => {
    qc.setQueryData(key, many(count));
  });
  // Every row drawn, and what that starts (the wait, or nothing) started.
  await waitFor(() => expect(document.querySelectorAll(".channel__messages .ac-msg")).toHaveLength(count), {
    timeout: 30_000,
  });
  await settle();
  return () => qc.getQueryData<Message[]>(key) ?? [];
}

test("pinned to its end a while, a conversation keeps only its newest messages", async () => {
  const messages = await openWith(MESSAGES_KEPT + 60);
  expect(due).not.toBeNull();
  expect(messages()).toHaveLength(MESSAGES_KEPT + 60);
  act(waitEnds);
  await nextFrame();
  expect(messages()).toHaveLength(MESSAGES_KEPT);
  expect(messages().at(-1)?.id).toBe(`m-${MESSAGES_KEPT + 59}`);
});

test("a few past the ceiling wait for more before a trim: each one draws the conversation again", async () => {
  const messages = await openWith(MESSAGES_KEPT + 10);
  expect(due).toBeNull();
  expect(messages()).toHaveLength(MESSAGES_KEPT + 10);
});

test("scrolled up, it keeps what the person reads", async () => {
  const messages = await openWith(MESSAGES_KEPT + 60);
  expect(due).not.toBeNull();
  await act(async () => {
    fireEvent.wheel(list(), { deltaY: -200 });
  });
  act(waitEnds);
  await nextFrame();
  expect(messages()).toHaveLength(MESSAGES_KEPT + 60);
});

test("a busy page hears of a scroll up at its next frame: the trim decides there, after it", async () => {
  const messages = await openWith(MESSAGES_KEPT + 60);
  expect(due).not.toBeNull();
  act(() => {
    waitEnds();
    fireEvent.wheel(list(), { deltaY: -200 });
  });
  await nextFrame();
  expect(messages()).toHaveLength(MESSAGES_KEPT + 60);
});

test("scrolled up by the browser before the page heard of it, the list is off its end: nothing goes", async () => {
  const messages = await openWith(MESSAGES_KEPT + 60);
  expect(due).not.toBeNull();
  const el = list();
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 20_000 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 800 });
  el.scrollTop = 6_000;
  act(waitEnds);
  await nextFrame();
  expect(messages()).toHaveLength(MESSAGES_KEPT + 60);
});

test("in a hidden tab, where frames wait, the trim runs as its wait ends, short of the list's end too", async () => {
  const messages = await openWith(MESSAGES_KEPT + 60);
  expect(due).not.toBeNull();
  // A glide down started in a hidden tab moves only with frames: pinned, the list stays short of its end.
  const el = list();
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 20_000 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 800 });
  el.scrollTop = 18_800;
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  act(waitEnds);
  expect(messages()).toHaveLength(MESSAGES_KEPT);
});
