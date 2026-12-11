import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { type FakeState, seedState, withRightHand } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";
import { withoutAi } from "./setup";

const meta = {
  title: "Web/Onboarding/Welcome tour",
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: [
        "components/arrival/WelcomeWizard.tsx",
        "components/arrival/Arrival.tsx",
        "components/arrival/WelcomeArt.tsx",
        "components/arrival/ConnectChoices.tsx",
        "components/arrival/ConnectHave.tsx",
        "components/arrival/FeedbackDialog.tsx",
        "components/arrival/TeamScene.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}?arrival=1`;
const page = () => within(document.body);
const state = () => withoutAi(withRightHand(seedState(), { setup: { role: null, done: [] } }));

/**
 * Presses Next `times` times, each time until the next step shows. Found as the foot's main button, not by its words:
 * the long-text stories play in German too.
 */
async function next(wizard: HTMLElement, times: number) {
  for (let i = 0; i < times; i++) {
    const was = wizard.textContent;
    const go = wizard.querySelector<HTMLElement>(".wiz__foot .ac-btn--primary");
    if (!go) throw new Error("The tour has no main button");
    await userEvent.click(go);
    await waitFor(() => expect(wizard.textContent).not.toBe(was), { timeout: 5000 });
  }
}

/** Shows the wizard at its `n`th step (1 is the hello); `shows`: a text that step ends up with. */
const at = (n: number, change?: (s: FakeState) => FakeState, shows?: string): StoryObj =>
  screen(path, {
    state: () => (change ? change(state()) : state()),
    play: async () => {
      const wizard = await page().findByRole("dialog", {}, { timeout: 5000 });
      await next(wizard, n - 1);
      if (shows) await within(wizard).findByText(shows, {}, { timeout: 5000 });
      await expect(wizard).toBeVisible();
    },
  });

export const Hello: StoryObj = at(1);
export const Computer: StoryObj = { ...at(2), tags: ["long-text", "narrow"] };
export const Channels: StoryObj = at(3);
export const Wiki: StoryObj = at(4);
export const Memory: StoryObj = at(5);
export const Routines: StoryObj = { ...at(6), tags: ["long-text", "narrow"] };
export const ReadyWithSetupRows: StoryObj = at(7, undefined, "GitHub connected");

export const ConnectAnAiAfterTheTour: StoryObj = screen(path, {
  state,
  play: async () => {
    const wizard = await page().findByRole("dialog", {}, { timeout: 5000 });
    await next(wizard, 6);
    await userEvent.click(within(wizard).getByRole("button", { name: /^Get started/ }));
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** A member who does not own the workspace: the same steps, no setup rows on the last. */
export const ReadyAsMember: StoryObj = at(7, (s) => {
  if (s.me?.organizations[0]) s.me.organizations[0].role = "member";
  return s;
});

/** A personal workspace: its own words. */
export const HelloPersonal: StoryObj = at(1, (s) => {
  if (s.me?.organizations[0]) s.me.organizations[0].mode = "personal";
  return s;
});
