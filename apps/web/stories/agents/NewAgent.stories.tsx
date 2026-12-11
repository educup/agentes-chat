import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Agents/New agent",
  parameters: {
    covers: {
      route: "/org/$orgId/agents/new",
      files: [
        "pages/NewAgentPage.tsx",
        "components/new-agent/NewAgentDialog.tsx",
        "components/new-agent/ImportAgentsDialog.tsx",
        "components/new-agent/AppsPicker.tsx",
        "components/new-agent/ProposalReview.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const NEW = `/org/${ORG_ID}/agents/new`;
const body = () => within(document.body);
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Picks a role on the first step (QA, else `pick`), then presses Continue `times` times. */
const stepsIn =
  (times: number, pick = /^QA/) =>
  async () => {
    const [role] = await body().findAllByRole("button", { name: pick }, { timeout: 5000 });
    await userEvent.click(role as HTMLElement);
    for (let i = 0; i < times; i++) {
      await userEvent.click(await body().findByRole("button", { name: "Continue" }, { timeout: 5000 }));
      await pause(150);
    }
    await expect(await body().findByRole("heading", { level: 1 })).toBeVisible();
  };

const personal = (state: FakeState) => {
  const org = state.me?.organizations[0];
  if (org) org.mode = "personal";
  return state;
};

/** The first step: the roles to start from. */
export const Role: StoryObj = screen(NEW);
export const RoleSelected: StoryObj = screen(NEW, {
  play: async () => {
    const [role] = await body().findAllByRole("button", { name: /^QA/ }, { timeout: 5000 });
    await userEvent.click(role as HTMLElement);
    await expect(await body().findByRole("button", { name: "Continue" })).toBeEnabled();
  },
});
export const Identity: StoryObj = screen(NEW, { play: stepsIn(1) });
export const Instructions: StoryObj = screen(NEW, { play: stepsIn(2) });
export const ToolsAndAccess: StoryObj = screen(NEW, { play: stepsIn(3) });
export const WhereAndWho: StoryObj = screen(NEW, { play: stepsIn(4) });
export const ModelAndBudget: StoryObj = screen(NEW, { play: stepsIn(5) });
export const Review: StoryObj = screen(NEW, { play: stepsIn(6) });

/** From scratch: nothing prefilled, so the identity step starts empty. */
export const FromScratch: StoryObj = screen(NEW, {
  play: async () => {
    const [scratch] = await body().findAllByRole("button", { name: /^From scratch/ }, { timeout: 5000 });
    await userEvent.click(scratch as HTMLElement);
    await userEvent.click(await body().findByRole("button", { name: "Continue" }, { timeout: 5000 }));
    await expect(await body().findByRole("heading", { level: 1 })).toBeVisible();
  },
});

/** A personal workspace starts from roles for one's own day and skips tools, where and model. */
export const PersonalRole: StoryObj = screen(NEW, { state: personal });
export const PersonalIdentity: StoryObj = screen(NEW, { state: personal, play: stepsIn(1, /^Clara/) });

/** A member who may not create agents. */
export const NotAllowedMember: StoryObj = screen(NEW, {
  state: (state) => {
    const org = state.me?.organizations[0];
    if (org) org.role = "member";
    return state;
  },
});

/** The same flow as a dialog over the page the person was on, opened from the team page. */
export const Dialog: StoryObj = screen(`/org/${ORG_ID}/team`, {
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await body().findByRole("dialog", {}, { timeout: 5000 });
  },
});

export const DialogFromScratch: StoryObj = screen(`/org/${ORG_ID}/team`, {
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    const dialog = await body().findByRole("dialog", {}, { timeout: 5000 });
    await userEvent.click(await within(dialog).findByRole("option", { name: /^From scratch/ }, { timeout: 5000 }));
    await pause(200);
    await expect(dialog).toBeVisible();
  },
});

/** QA picked in the dialog: its agent wears the headset on the card's cover, whose glow is light in either theme. */
export const DialogQa: StoryObj = screen(`/org/${ORG_ID}/team`, {
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    const dialog = await body().findByRole("dialog", {}, { timeout: 5000 });
    await userEvent.click(await within(dialog).findByRole("option", { name: /^Iris/ }, { timeout: 5000 }));
    await pause(200);
    await expect(dialog).toBeVisible();
  },
});

/** Created: the new agent (QA, in its headset) on the halo of its own sky. */
export const Created: StoryObj = screen(NEW, {
  play: async () => {
    await stepsIn(6)();
    await userEvent.click(await body().findByRole("button", { name: /^Create Iris/ }, { timeout: 5000 }));
    await expect(await body().findByRole("heading", { name: /joined the team/ }, { timeout: 8000 })).toBeVisible();
  },
});

/** The dialog's "Bring agents from another app" link opens the import dialog. */
export const ImportDialog: StoryObj = screen(`/org/${ORG_ID}/team`, {
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    const dialog = await body().findByRole("dialog", {}, { timeout: 5000 });
    await userEvent.click(
      await within(dialog).findByRole("button", { name: /Bring agents from another app/ }, { timeout: 5000 }),
    );
    await body().findByRole("dialog", { name: "Bring agents from another app" }, { timeout: 5000 });
  },
});

/** The longest name the card takes (40 characters): it stays inside the bubble, the rest scrolled in its field. */
export const DialogLongName: StoryObj = screen(`/org/${ORG_ID}/team`, {
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    const dialog = await body().findByRole("dialog", {}, { timeout: 5000 });
    await userEvent.click(await within(dialog).findByRole("option", { name: /^From scratch/ }, { timeout: 5000 }));
    await pause(200);
    const name = await within(dialog).findByRole("textbox", { name: "Name" }, { timeout: 5000 });
    await userEvent.clear(name);
    await userEvent.type(name, "Quartermaster of the Northern Warehouses");
    await pause(200);
  },
});
