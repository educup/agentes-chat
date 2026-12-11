import type { Meta, StoryObj } from "@storybook/react-vite";
import { withExamplePersonalKeys } from "../../test/fake-api";
import { ORG_ID } from "../app";
import { asMember, settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Usage",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Usage, as the workspace's owner sees it. */
export const Usage: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/usage`), tags: ["long-text"] };

/** The same section for a member with no extra permissions. */
export const Member: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/usage`, { state: asMember });

/** A member sees their own keys and the usage those keys paid for this month. */
export const YourKeys: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/usage`, {
  state: asMember,
  prepare: withExamplePersonalKeys,
});
