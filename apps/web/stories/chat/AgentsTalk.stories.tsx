import type { Message, RunConsultation, WorkView } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent } from "storybook/test";
import { type FakeState, LODI_ID, seedDm, withRightHand } from "../../test/fake-api";
import { ADA_ID, ATLAS_ID, NOW, ORG_ID, screen } from "../app";
import { dialogOpen, onPage } from "../plays";

const meta = {
  title: "Web/Chat/Agents talk",
  parameters: {
    covers: {
      route: "/org/$orgId/dm/agent/$agentId",
      files: [
        "chat/AgentTalkLine.tsx",
        "components/ConsultGroup.tsx",
        "components/BackgroundWork.tsx",
        "components/ConsultationDialog.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const DM = `/org/${ORG_ID}/dm/agent/${LODI_ID}`;
const DM_ID = `dm-${LODI_ID}`;
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
const RUN = "r-lodi";

/** Lodi's DM: Walter asked for the week's summary, and Lodi's reply (its run asked or handed the work). */
const lodiDm = (s: FakeState, reply: Partial<Message>) => {
  withRightHand(s);
  seedDm(s, { type: "agent", id: LODI_ID }, { ago: 12, body: "Hi" });
  s.messages.push(
    {
      id: "m-ask",
      channelId: DM_ID,
      threadId: null,
      author: { type: "person", id: "u-walter" },
      body: "Can you put together the week's summary with the sales and support numbers?",
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: at(-6),
    } as Message,
    {
      id: "m-reply",
      channelId: DM_ID,
      threadId: null,
      author: { type: "agent", id: LODI_ID },
      body: "I asked Ada and Atlas for the numbers; I'll put it together once they're in.",
      mentionedAgentIds: [],
      agentRunId: RUN,
      meta: {},
      createdAt: at(-5),
      ...reply,
    } as Message,
  );
  return s;
};

const question = (over: Partial<RunConsultation>): RunConsultation => ({
  id: "q1",
  runId: RUN,
  agentId: LODI_ID,
  consultedAgentId: ADA_ID,
  consultedRunId: "r-ada",
  status: "open",
  waiting: null,
  question: "How many orders came in this week?",
  answer: null,
  createdAt: at(-5),
  answeredAt: null,
  expiresAt: at(10),
  ...over,
});

/**
 * Lodi asked Ada and Atlas a question each (one row: a second question to the same agent is a row of its own):
 * `answered` of them came back.
 */
const asksTwo = (answered: number) => (s: FakeState) => {
  lodiDm(s, {});
  const both = [
    question({}),
    question({ id: "q3", consultedAgentId: ATLAS_ID, consultedRunId: "r-atlas", question: "How many tickets?" }),
  ];
  s.consultations = {
    [DM_ID]: both.map((q, i) =>
      i >= both.length - answered ? { ...q, status: "answered", answer: "128.", answeredAt: at(-1) } : q,
    ),
  };
  return s;
};

/** One agent asked two, none answered yet: each face right before its name, the arrows at work; "0 of 2" in the tip. */
export const OneAsksTwo: StoryObj = screen(DM, { state: asksTwo(0) });

/** One of the two came back: the same line, its tip (open here) saying "1 of 2". */
export const OneAsksTwoOneAnswered: StoryObj = screen(DM, {
  state: asksTwo(1),
  play: async () => {
    await userEvent.hover(await onPage(".talk-line button"));
    await onPage(".ac-tip");
  },
});

const work = (over: Partial<WorkView> = {}): WorkView => ({
  id: "w-handed",
  agentId: ADA_ID,
  channelId: DM_ID,
  title: "Sales summary",
  status: "live",
  state: "working",
  how: "handed",
  anchorMessageId: "note-1",
  threadId: null,
  homeThreadId: null,
  runId: "r-ada",
  requestedByUserId: "u-walter",
  startedAt: at(-4),
  finishedAt: null,
  nextUpdateAt: null,
  lastUpdate: null,
  question: null,
  plan: [],
  issue: null,
  resultMessageId: null,
  queuePosition: null,
  pausedUntil: null,
  canceledByUserId: null,
  errorCode: null,
  handedBy: { agentId: LODI_ID, consultationId: "c-1" },
  askerRunId: RUN,
  planStep: null,
  result: null,
  ...over,
});

const handed = (view: WorkView) => (s: FakeState) =>
  lodiDm(s, { body: "I handed the sales summary to Ada.", handedWorks: [view] });

/** Lodi handed Ada the work, at work: "Lodi ⇄ Ada", the arrows in Ada's colour, pulsing; no word on the line. */
export const HandedAtWork: StoryObj = screen(DM, { state: handed(work()) });

/** It didn't finish: red arrows, why in the tip. */
export const HandedFailed: StoryObj = screen(DM, {
  state: handed(work({ status: "failed", state: null, finishedAt: at(-1), errorCode: "run.no_ai" })),
});

/** It waits on the reader's answer: amber arrows. */
export const HandedWaitsOnYou: StoryObj = screen(DM, {
  state: handed(
    work({
      state: "waiting_input",
      question: { text: "Should returns count?", messageId: "q-1", requestedForUserId: "u-walter" },
    }),
  ),
});

/**
 * One agent asked one: the line opens their conversation, its header naming the two as the line does, each face by its
 * name. The press that opened it leaves no tip over the dialog.
 */
export const TalkOpened: StoryObj = screen(DM, {
  state: (s) => {
    asksTwo(0)(s);
    const one = s.consultations?.[DM_ID]?.find((q) => q.id === "q3") as RunConsultation;
    s.consultations = { [DM_ID]: [one] };
    s.consultationConversations = {
      q3: {
        consultation: one,
        messages: [
          {
            id: "dm-q",
            channelId: "dm-lodi-atlas",
            threadId: null,
            author: { type: "agent", id: LODI_ID },
            body: one.question,
            mentionedAgentIds: [],
            agentRunId: RUN,
            createdAt: at(-5),
          } as Message,
        ],
      },
    };
    return s;
  },
  play: async () => {
    await userEvent.click(await onPage(".talk-line button"));
    await dialogOpen();
  },
});

/**
 * The one asked is at its AI plan's limit: the talk says so, never that it waits for an answer (a limit that lifts much
 * later ends the question at once, and Lodi hears when it lifts).
 */
export const AskedWaitsOnItsPlan: StoryObj = screen(DM, {
  state: (s) => {
    lodiDm(s, { body: "I asked Ada for the numbers." });
    const one = question({ waiting: "plan", waitingSince: at(-4) });
    s.consultations = { [DM_ID]: [one] };
    s.consultationConversations = {
      q1: {
        consultation: one,
        messages: [
          {
            id: "dm-q",
            channelId: "dm-lodi-ada",
            threadId: null,
            author: { type: "agent", id: LODI_ID },
            body: one.question,
            mentionedAgentIds: [],
            agentRunId: RUN,
            createdAt: at(-5),
          } as Message,
        ],
      },
    };
    return s;
  },
  play: async () => {
    await userEvent.click(await onPage(".talk-line button"));
    await dialogOpen();
  },
});
