import type { Meta, StoryObj } from "@storybook/react-vite";
import { withPersonalAgents } from "../../test/fake-api";
import { ORG_ID } from "../app";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Personal agents",
  parameters: {
    covers: { route: "/org/$orgId/settings/$section", files: ["components/PersonalAgentsAdmin.tsx"] },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/settings/personal_agents`;

export const Empty: StoryObj = settingsScreen(path);
export const WithAgents: StoryObj = settingsScreen(path, { state: withPersonalAgents });
