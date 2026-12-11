import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { notification } from "../../test/fakes/notifications";
import { ADA_ID, ATLAS_ID, ENG_ID, NOW, ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Work/Inbox",
  parameters: {
    covers: { route: "/org/$orgId/notifications", files: ["pages/NotificationsPage.tsx", "pages/ApprovalsPage.tsx"] },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/notifications`;
const page = () => within(document.body);
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const items = () => [
  notification({
    id: "n-ap",
    kind: "approval",
    waiting: true,
    actors: [{ type: "agent", id: ATLAS_ID }],
    source: { approvalId: "ap-deploy", channelId: ENG_ID },
    latest: { title: "Run deploy workflow", text: "The 500 errors came back after release 2.14." },
    createdAt: ago(5),
    updatedAt: ago(5),
  }),
  notification({
    id: "n-thread",
    kind: "thread_reply",
    actors: [
      { type: "user", id: "u-joao" },
      { type: "agent", id: ADA_ID },
    ],
    count: 2,
    source: { channelId: ENG_ID, threadId: "m-1", label: "Login 401" },
    latest: { text: "Can we ship it today?" },
    updatedAt: ago(9),
    createdAt: ago(9),
  }),
  notification({
    id: "n-rx",
    kind: "reaction",
    actors: [{ type: "user", id: "u-joao" }],
    source: { channelId: ENG_ID, messageId: "m-1" },
    latest: { emojis: ["🎉"], quote: "Release 2.4.0 is live." },
    readAt: ago(100),
    updatedAt: ago(118),
    createdAt: ago(118),
  }),
  notification({
    id: "n-routine",
    kind: "routine_failed",
    actors: [{ type: "agent", id: ATLAS_ID }],
    source: { routineId: "r-1", label: "Daily sales summary" },
    latest: { reason: "budget_exceeded", steps: { done: 3, total: 5, failedAt: 4 } },
    readAt: ago(60 * 20),
    updatedAt: ago(60 * 24),
    createdAt: ago(60 * 24),
  }),
];

export const Everything: StoryObj = screen(path, { state: { notifications: items() } });

export const Waiting: StoryObj = screen(`${path}?filter=waiting`, { state: { notifications: items() } });

export const Empty: StoryObj = screen(path, { state: { notifications: [] } });

/** An approval request open beside the list (`?approval=`): decide, refuse, hold to approve. */
export const ApprovalOpen: StoryObj = screen(`${path}?approval=ap-deploy`, { state: { notifications: items() } });

/** Already decided: the card shows the outcome. */
export const ApprovalDecided: StoryObj = screen(`${path}?approval=ap-old`, { state: { notifications: items() } });

/**
 * An agent that always asks, moving two files and a folder to the Drive's trash: the title says what goes, nothing
 * warns it can't be undone (the trash keeps them 30 days), one click approves, and the details name the files.
 */
export const ApprovalDriveTrash: StoryObj = screen(`${path}?approval=ap-trash`, {
  state: (s) => {
    const deploy = s.approvals.find((a) => a.id === "ap-deploy");
    if (!deploy) return s;
    s.approvals.push({
      ...deploy,
      id: "ap-trash",
      agentId: ADA_ID,
      tool: "delete_files",
      scope: "drive:write",
      connector: null,
      connectorAccount: null,
      title: "Move 2 files and the folder Old drafts to the Drive's trash",
      detail: "Q3 draft, Kickoff notes",
      params: {
        artifact_ids: ["0c7d9f4e-1111-4a5b-9c3d-000000000001", "0c7d9f4e-1111-4a5b-9c3d-000000000002"],
        folders: ["Old drafts"],
      },
      why: "João asked to clear out the old drafts.",
    });
    s.notifications = [
      notification({
        id: "n-trash",
        kind: "approval",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: { approvalId: "ap-trash", channelId: ENG_ID },
        latest: { title: "Move 2 files and the folder Old drafts to the Drive's trash" },
        createdAt: ago(3),
        updatedAt: ago(3),
      }),
      ...items(),
    ];
    return s;
  },
  play: async () => {
    await userEvent.click(await page().findByRole("button", { name: "Request details" }, { timeout: 5000 }));
    await expect(await page().findByText("Q3 draft, Kickoff notes", undefined, { timeout: 5000 })).toBeVisible();
  },
});

export const FilterMenuOpen: StoryObj = screen(path, {
  state: { notifications: items() },
  play: async () => {
    const [filter] = await page().findAllByRole("button", { name: "Filter notifications" }, { timeout: 5000 });
    await userEvent.click(filter as HTMLElement);
    await expect(await page().findByRole("menu", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** The old approvals address redirects into the inbox. */
export const FromOldApprovalsAddress: StoryObj = {
  ...screen(`/org/${ORG_ID}/approvals?open=ap-merge`, { state: { notifications: items() } }),
  parameters: { layout: "fullscreen", covers: { route: "/org/$orgId/approvals" } },
};

/** The old address of what waits on me opens the inbox on its Waiting filter. */
export const FromOldWaitingAddress: StoryObj = {
  ...screen(`/org/${ORG_ID}/waiting`, { state: { notifications: items() } }),
  parameters: { layout: "fullscreen", covers: { route: "/org/$orgId/waiting" } },
};
