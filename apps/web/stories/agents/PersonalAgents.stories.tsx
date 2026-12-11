import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { JOAOS_DOT_ID, MY_DOT_ID, withPersonalAgents } from "../../test/fake-api";
import { ENG_ID, ORG_ID, screen } from "../app";

/* Personal agents (ADR 0283 §12): "Just for me" in Create agent, the owner's page, an admin's view of someone's, and
 * someone else's mention with whose it is, the sidebar's "Your agents" beside it. */

const meta = {
  title: "Web/Agents/Personal agents",
  parameters: {
    covers: {
      route: "/org/$orgId/agents/$agentId",
      files: [
        "components/new-agent/NewPersonalAgentDialog.tsx",
        "components/new-agent/new-agent-context.tsx",
        "pages/agent/PersonalAgent.tsx",
        "pages/agent/Hero.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const body = () => within(document.body);

/** Create agent on a team, for a member of a server with personal agents: for whom first. */
export const ForWhom: StoryObj = screen(`/org/${ORG_ID}/team`, {
  state: withPersonalAgents,
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await expect(await body().findByRole("radio", { name: /Just for me/ }, { timeout: 5000 })).toBeVisible();
  },
});

/** "Just for me": a name, its @ in the person's own namespace, who thinks. */
export const JustForMe: StoryObj = screen(`/org/${ORG_ID}/team`, {
  state: withPersonalAgents,
  play: async () => {
    const [button] = await body().findAllByRole("button", { name: "Create agent" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await userEvent.click(await body().findByRole("button", { name: "Continue" }, { timeout: 5000 }));
    const form = await body().findByRole("dialog", { name: "Just for me" }, { timeout: 5000 });
    await userEvent.type(within(form).getByLabelText("Name"), "Rita");
  },
});

/** Its owner's page: "Personal" by its name, no audience, editors or budget. */
export const OwnersPage: StoryObj = screen(`/org/${ORG_ID}/agents/${MY_DOT_ID}?tab=settings`, {
  state: withPersonalAgents,
});

/** An admin on someone's personal agent: whose it is and a pause, its settings read only. */
export const AdminsView: StoryObj = screen(`/org/${ORG_ID}/agents/${JOAOS_DOT_ID}`, {
  state: (state) => {
    withPersonalAgents(state);
    const joaos = state.agents.find((a) => a.id === JOAOS_DOT_ID);
    if (joaos)
      Object.assign(joaos, {
        seesDetails: true,
        listed: true,
        adminHold: { at: "2026-12-01T12:00:00Z", by: "u-walter" },
      });
    return state;
  },
});

/** João's @dot in #eng reads "Dot (João's)"; Walter's own Dot is in "Your agents". */
export const SomeoneElsesMention: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}`, { state: withPersonalAgents });
