import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { LODI_ID } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";
import { lodiViews, VIEW_TASK_TITLE, viewTask } from "./view-chips";

const meta = {
  title: "Web/Chat/View buttons",
  parameters: { covers: { route: "/org/$orgId/dm/agent/$agentId" } },
} satisfies Meta;
export default meta;

const DM = `/org/${ORG_ID}/dm/agent/${LODI_ID}`;

/** Lodi's reply that sent pages on the outside chat, with all three buttons once the task has loaded. */
const views = (title: string): StoryObj => ({
  ...screen(DM, {
    state: lodiViews,
    prepare: (api) => viewTask(api, title),
    // By count, not by name: the German picture names the buttons in German.
    play: async () => {
      await waitFor(() => expect(document.querySelectorAll(".iw-chips .iw-chip")).toHaveLength(3), { timeout: 5000 });
    },
  }),
  tags: ["long-text"],
});

/** The board, a task with a long title and Ada's screen, each a button that opens that page in the app. */
export const BoardTaskAndScreen = views(VIEW_TASK_TITLE.long);

/** A task title past a line, with a path no space breaks: the button wraps it whole. */
export const VeryLongTaskTitle = views(VIEW_TASK_TITLE.worst);
