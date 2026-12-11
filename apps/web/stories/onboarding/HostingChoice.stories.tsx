import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import { screen } from "../app";
import { dialogOpen, press } from "../plays";
import { HAS_PASSWORD, out } from "./setup";

const meta = {
  title: "Web/Onboarding/Hosting choice",
  parameters: { covers: { route: "/login", files: ["pages/AuthPage.tsx", "components/HostingChoice.tsx"] } },
} satisfies Meta;
export default meta;

const state = out(HAS_PASSWORD, { socialProviders: { google: true, github: true } });

const openSheet = async () => {
  await press("Change server");
  return dialogOpen("Where does your workspace live?");
};

/** The sign-in's Change server: the Cloud, chosen by default, or a server of one's own. */
export const WhereItLives: StoryObj = screen("/login", {
  state,
  play: async () => {
    await openSheet();
  },
});

/** One's own server picked: its address to type, and the way to get one. */
export const OwnServer: StoryObj = screen("/login", {
  state,
  play: async () => {
    const sheet = await openSheet();
    await userEvent.click(within(sheet).getByRole("radio", { name: /On your own server/ }));
    await within(sheet).findByRole("textbox", {}, { timeout: 5000 });
  },
});

/** Don't have one yet: the two ways to run a server, and the way back to the Cloud. */
export const GetAServer: StoryObj = screen("/login", {
  state,
  play: async () => {
    const sheet = await openSheet();
    await userEvent.click(within(sheet).getByRole("radio", { name: /On your own server/ }));
    await userEvent.click(await within(sheet).findByRole("button", { name: "See how to get one" }));
    await dialogOpen("Get your own server");
  },
});
