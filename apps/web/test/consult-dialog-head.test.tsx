import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message, RunConsultation } from "@agenteschat/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

const RUN = "r-asked";
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const QUESTION = "Quantos pedidos entraram na semana?";

const question = (over: Partial<RunConsultation> = {}): RunConsultation => ({
  id: "q1",
  runId: RUN,
  agentId: ADA_ID,
  consultedAgentId: ATLAS_ID,
  consultedRunId: "atlas-run",
  status: "open",
  waiting: null,
  question: QUESTION,
  answer: null,
  createdAt: ago(40),
  answeredAt: null,
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  ...over,
});

const said = (id: string, agentId: string, body: string, channelId: string, at: string) =>
  ({
    id,
    channelId,
    threadId: null,
    author: { type: "agent", id: agentId },
    body,
    mentionedAgentIds: [],
    agentRunId: RUN,
    meta: {},
    createdAt: at,
  }) as Message;

/** Ada's reply after asking Atlas, and what the two said for it (the dialog's conversation). */
async function openTalk() {
  const state = seedState();
  const c = question();
  state.messages.push(said("msg-asked", ADA_ID, "Pedi os números ao Atlas.", ENG_ID, ago(45)));
  state.consultations = { [ENG_ID]: [c] };
  state.consultationConversations = {
    [c.id]: { consultation: c, messages: [said("dm-q", ADA_ID, QUESTION, "dm-ada-atlas", ago(40))] },
  };
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  await act(async () => fireEvent.click(document.querySelector(".talk-line button") as HTMLElement));
  await settle(8);
  return document.querySelector(".ac-dialog.consult-dialog") as HTMLElement;
}

test("the two agents' dialog names them as their line does: each face right before its own name, none apart", async () => {
  const dialog = await openTalk();
  const title = dialog.querySelector(".consult-title") as HTMLElement;
  const who = [...title.querySelectorAll(":scope > .ac-who")];
  expect(who.map((w) => w.querySelector(":scope > b")?.textContent)).toEqual(["Ada", "Atlas"]);
  for (const w of who) expect(w.firstElementChild?.classList.contains("ac-avatar")).toBe(true);
  // The arrows between the two names, never the faces stacked before them.
  expect(title.querySelector(":scope > .ac-who + .ac-icon + .ac-who")).not.toBeNull();
  expect(dialog.querySelector(".ac-dialog__lead")).toBeNull();
  expect(dialog.querySelectorAll(".ac-avatar-stack")).toHaveLength(0);
});
