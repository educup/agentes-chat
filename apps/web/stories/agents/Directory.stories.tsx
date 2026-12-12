import type { Meta, StoryObj } from "@storybook/react-vite";
import { withPersonalAgents } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Agents/Directory",
  parameters: { covers: { route: "/org/$orgId/agents/", files: ["components/agent-hub/Directory.tsx"] } },
} satisfies Meta;
export default meta;

export const Directory: StoryObj = screen(`/org/${ORG_ID}/agents`, { state: withPersonalAgents });
