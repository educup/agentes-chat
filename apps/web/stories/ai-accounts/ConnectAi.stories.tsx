import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ORG_ID, screen } from "../app";
import { noAi, step, withComputer } from "./shared";

const meta = {
  title: "Web/AI accounts/Connect an AI",
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: [
        "components/ConnectAi.tsx",
        "components/ai/ConnectAiSteps.tsx",
        "components/ai/CliMissing.tsx",
        "components/ai/EndpointForm.tsx",
        "components/ai/BandDialog.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const PATH = `/org/${ORG_ID}?connect=ai`;

const connect = (play?: StoryObj["play"], computer = true): StoryObj =>
  screen(PATH, {
    state: noAi,
    prepare: (api) => {
      if (computer) withComputer()(api);
    },
    play,
  });

/** Waits for what a step shows last, so the picture is not taken while its reads are still out. */
const lands = (text: RegExp) => within(document.body).findAllByText(text, {}, { timeout: 5000 });

const shown = async () => {
  const dialogs = await within(document.body).findAllByRole("dialog", {}, { timeout: 5000 });
  await expect(dialogs.at(-1)).toBeVisible();
};

/** The team's Connect an AI, first step: which AI. */
export const Choose: StoryObj = connect(shown);

/** ChatGPT: its sign-in on the computer. */
export const ChatGPT: StoryObj = connect(async () => {
  await step(/^ChatGPT/);
  await lands(/^Sign in with ChatGPT/);
});

/** Another plan: the list of the other coding plans. */
export const AnotherPlan: StoryObj = connect(async () => {
  await step(/^Another plan/);
  await lands(/^Gemini$/);
});

/** An API key: pay as you go. */
export const ApiKey: StoryObj = connect(async () => {
  await step(/^API key/);
  await lands(/^Paste it here$/);
});

/**
 * An API key from another provider (an OpenAI-compatible endpoint): a model typed in, with its prices and whether it
 * reads images (ADR 0146 §7).
 */
export const OtherProvider: StoryObj = connect(async () => {
  const dialog = within(await step(/^API key/));
  await userEvent.click(await dialog.findByRole("combobox", { name: /^Provider/ }, { timeout: 5000 }));
  await userEvent.click(
    await within(document.body).findByRole("option", { name: /^Other provider/ }, { timeout: 5000 }),
  );
  await userEvent.type(await dialog.findByPlaceholderText(/^Model id/, {}, { timeout: 5000 }), "qwen-2.5-vl");
  await userEvent.click(await dialog.findByRole("button", { name: /^Add$/ }, { timeout: 5000 }));
  await expect(await dialog.findByRole("checkbox", { name: /^Reads images$/ }, { timeout: 5000 })).toBeVisible();
});

/** Claude with no computer of Walter's: each agent signs in on the workspace's computer, one after the other. */
export const ClaudePerAgent: StoryObj = connect(async () => {
  await step(/^Claude/);
  await lands(/^Sign in to Claude/);
}, false);
