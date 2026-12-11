import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { LODI_ID, seedDm, withRightHand } from "../../test/fake-api";
import { ADA_ID, ATLAS_ID, ORG_ID, screen } from "../app";
import { withoutAi } from "../onboarding/setup";
import { onPage } from "../plays";

const meta = {
  title: "Web/Chat/Direct messages",
  parameters: {
    covers: {
      route: "/org/$orgId/dm/agent/$agentId",
      files: ["pages/DmPage.tsx", "components/FirstRun.tsx"],
    },
  },
} satisfies Meta;
export default meta;

/** A direct message with an agent that has said something. */
export const WithAgent: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${ATLAS_ID}`, {
  state: (s) => {
    seedDm(s, { type: "agent", id: ATLAS_ID }, { ago: 12, body: "The nightly backup finished without errors." });
    return s;
  },
});

/** The agent has no AI yet: the line over the box, Connect under its words on a phone. */
export const WithAgentNoAi: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${ATLAS_ID}`, {
  state: (s) => {
    seedDm(s, { type: "agent", id: ATLAS_ID }, { ago: 12, body: "The nightly backup finished without errors." });
    s.aiStatus = {
      any: true,
      agents: s.agents.map((a) =>
        a.id === ATLAS_ID
          ? { agentId: a.id, state: "no_ai" as const, reason: "no_key" as const }
          : { agentId: a.id, state: "ready" as const },
      ),
    };
    return s;
  },
  play: async () => {
    await expect(await onPage(".noai-banner")).toBeVisible();
  },
});

/**
 * The agent waits for its plan: under its name in Details, its own line leads with the pause mark, in its role's place.
 * A phone opens Details over the conversation.
 */
export const WithAgentWaitingForPlan: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${ATLAS_ID}`, {
  state: (s) => {
    seedDm(s, { type: "agent", id: ATLAS_ID }, { ago: 12, body: "The nightly backup finished without errors." });
    s.agentStatuses = [
      {
        agentId: ATLAS_ID,
        presence: "online",
        status: { by: "auto", text: null, kind: "waiting_plan", subject: null, emoji: null, until: null },
        activeAt: null,
      },
    ];
    return s;
  },
  play: async () => {
    if (!matchMedia("(min-width: 1100px)").matches) {
      const [details] = await within(document.body).findAllByRole("button", { name: "Details" }, { timeout: 5000 });
      await userEvent.click(details as HTMLElement);
    }
    await expect(await onPage(".dm-side__head .status-line__icon")).toBeVisible();
  },
});

/** A direct message nobody has written in yet. */
export const WithAgentEmpty: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${ADA_ID}`);

/** A new agent with no AI yet: over its checklist, its band at night and the agent asleep there, in its headset. */
export const NewAgentAsleep: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, {
  state: (state) => {
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.setup = { role: "dev", done: [] };
      ada.appearance = { color: "violet", eyes: "round", accessory: "headset" };
    }
    return withoutAi(state);
  },
});

/** The workspace's right hand, first time: the first-run card. */
export const RightHandFirstRun: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, {
  state: (s) => withRightHand(s),
});

export const RightHandWithHistory: StoryObj = screen(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, {
  state: (s) => {
    withRightHand(s);
    seedDm(s, { type: "agent", id: LODI_ID }, { ago: 3, body: "Good morning. Two approvals are waiting for you." });
    return s;
  },
});

export const WithPerson: StoryObj = {
  ...screen(`/org/${ORG_ID}/dm/person/u-joao`, {
    state: (s) => {
      seedDm(s, { type: "person", id: "u-joao" }, { ago: 8, body: "Can you review the rollout plan before lunch?" });
      return s;
    },
  }),
  parameters: { layout: "fullscreen", covers: { route: "/org/$orgId/dm/person/$userId", files: ["pages/DmPage.tsx"] } },
};

export const WithPersonEmpty: StoryObj = screen(`/org/${ORG_ID}/dm/person/u-joao`);
