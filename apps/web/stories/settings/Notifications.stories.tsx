import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ORG_ID } from "../app";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Notifications",
  parameters: { covers: { route: "/org/$orgId/settings/$section", files: ["components/SurfaceLink.tsx"] } },
} satisfies Meta;
export default meta;

/** Settings › Notifications, as the workspace's owner sees it. */
export const Notifications: StoryObj = {
  ...settingsScreen(`/org/${ORG_ID}/settings/notifications`),
  tags: ["long-text"],
};

/** What the section shows while only mentions and requests can alert this workspace member. */
export const MentionsAndRequests: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/notifications`, {
  play: async ({ canvasElement }) => {
    const only = await waitFor(() => {
      const toggle = canvasElement.querySelector("#notice-focus-switch");
      if (!toggle) throw new Error("Notification preference is missing");
      return toggle;
    });
    await userEvent.click(only);
    await expect(only).toBeChecked();
  },
});

/** The outside chat app's link dialog, opened by the page's search parameter, on a server that bridges one. */
export const LinkDialog: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/notifications?link=1`, {
  state: { surface: { name: "Example Chat", links: [] } },
  play: async () => {
    await expect(await within(document.body).findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** A linked outside chat app for someone in two workspaces: the one that answers, then its reminder. */
export const LinkedInSeveralWorkspaces: StoryObj = {
  ...settingsScreen(`/org/${ORG_ID}/settings/notifications`, {
    state: (s) => {
      s.me?.organizations.push({ id: "org-other", name: "Northwind", role: "member" });
      s.surface = {
        name: "Example Chat",
        links: [
          {
            id: "link-1",
            status: "active",
            display: "15550100",
            profileName: "Ana",
            orgId: ORG_ID,
            orgName: "Acme",
            createdAt: "2026-01-10T11:00:00Z",
            confirmedAt: "2026-01-10T11:01:00Z",
            expiresAt: null,
            nudge: { on: true, afterHours: 4, quietFrom: 22, quietTo: 8 },
          },
        ],
      };
      return s;
    },
  }),
  tags: ["long-text"],
};
