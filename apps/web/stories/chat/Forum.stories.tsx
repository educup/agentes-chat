import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import { seedState } from "../../test/fake-api";
import { forumFixture, seedDecision, seedForum } from "../../test/forum-fixture";
import { ENG_ID, ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Chat/Forum",
  parameters: {
    covers: { route: "/org/$orgId/c/$channelId", files: ["components/Forum.tsx", "pages/ChannelPage.tsx"] },
  },
} satisfies Meta;
export default meta;
function forum(button?: string, next?: string) {
  const state = seedState();
  seedForum(state);
  if (button === "Planning the next release") seedDecision(state);
  return screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
    state,
    prepare: (api) => forumFixture(api, state),
    play: async () => {
      const page = within(document.body);
      await page.findByText("Planning the next release");
      if (button)
        await userEvent.click(await page.findByRole(button === "Board" ? "radio" : "button", { name: button }));
      if (next) {
        await userEvent.click(await page.findByRole("radio", { name: /Automations/ }));
        await userEvent.click(await page.findByRole("button", { name: next }));
      }
    },
  });
}
export const Posts: StoryObj = forum();
export const Board: StoryObj = forum("Board");
export const NewPost: StoryObj = forum("New post");
export const Settings: StoryObj = forum("Forum settings");
export const Approval: StoryObj = forum("Planning the next release");
export const PostOptions: StoryObj = forum("Post options");
export const Filters: StoryObj = forum("Filters");
export const Automation: StoryObj = forum("Forum settings", "Add automation");
