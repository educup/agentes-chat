import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import { ORG_ID } from "../app";
import { dialogOpen, openMenu, press } from "../plays";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/External agents",
  parameters: {
    covers: { route: "/org/$orgId/settings/$section", files: ["components/ExternalAgents.tsx"] },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/settings/external`;

/** Settings › External agents with none yet: where they connect, and the first one to add. */
export const Empty: StoryObj = settingsScreen(path);

/** One external agent with its webhook: its line says how it connects and how it is woken. */
export const WithAgent: StoryObj = {
  ...settingsScreen(path, {
    prepare: (api) =>
      api.externalAgents.create(ORG_ID, {
        name: "Grok Bot",
        handle: "grok-bot",
        webhookUrl: "https://bot.example.com/routines/1",
        webhookKey: "example-key-1234",
      }),
  }),
  tags: ["long-text"],
};

/** Add an external agent: the guided setups (ChatGPT's steps first) and the manual one, its name and handle. */
export const AddAgent: StoryObj = settingsScreen(path, {
  play: async () => {
    await press("Add an external agent");
    await dialogOpen();
  },
});

/** An external agent's webhook: the key it keeps is named by its last four characters only. */
export const Webhook: StoryObj = settingsScreen(path, {
  prepare: (api) =>
    api.externalAgents.create(ORG_ID, {
      name: "Grok Bot",
      handle: "grok-bot",
      webhookUrl: "https://bot.example.com/routines/1",
      webhookKey: "example-key-1234",
    }),
  play: async () => {
    await openMenu("Actions for Grok Bot");
    await press("Webhook", "menuitem");
    await dialogOpen();
  },
});

/** "Manual / generic" (ADR 0281 §5): the MCP address, the wake's schema, and every authentication with a body. */
export const AddManual: StoryObj = settingsScreen(path, {
  play: async () => {
    await press("Add an external agent");
    const dialog = within(await dialogOpen());
    const [manual] = await dialog.findAllByRole("radio", { name: /Manual \/ generic/ });
    await userEvent.click(manual as HTMLElement);
  },
});

/** A signed webhook's settings: its mode, the kept secret's last characters and the rotation under way. */
export const SignedWebhook: StoryObj = settingsScreen(path, {
  prepare: async (api) => {
    const made = await api.externalAgents.create(ORG_ID, {
      name: "Hook Bot",
      handle: "hook-bot",
      webhookUrl: "https://hooks.example.com/in",
      webhookAuth: "hmac",
    });
    await api.externalAgents.rotateWebhookSecret(ORG_ID, made.externalAgent.agent.id);
  },
  play: async () => {
    await openMenu("Actions for Hook Bot");
    await press("Webhook", "menuitem");
    await dialogOpen();
  },
});

/** A test wake's outcome: each transport with its status, never the receiver's answer. */
export const TestWake: StoryObj = settingsScreen(path, {
  prepare: (api) =>
    api.externalAgents.create(ORG_ID, {
      name: "Grok Bot",
      handle: "grok-bot",
      webhookUrl: "https://bot.example.com/routines/1",
      webhookKey: "example-key-1234",
    }),
  play: async () => {
    await openMenu("Actions for Grok Bot");
    await press("Send test wake", "menuitem");
    await dialogOpen();
  },
});
