import { ISSUES_VIEW_DEFAULT } from "@agenteschat/client/lib/issues-view";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ATLAS_ID, NOW, ORG_ID, screen } from "../app";
import { onPage } from "../plays";

const meta = {
  title: "Web/Work/Tasks",
  parameters: {
    covers: {
      route: "/org/$orgId/issues/",
      files: [
        "pages/IssuesPage.tsx",
        "pages/IssueBoard.tsx",
        "pages/IssuesToolbar.tsx",
        "pages/NewIssueDialog.tsx",
        "pages/IssueProjects.tsx",
        "components/ViewOptions.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/issues`;
const page = () => within(document.body);

/** The board by stage, as a person who never changed the view sees it. */
export const Board: StoryObj = screen(path);

export const List: StoryObj = screen(path, {
  state: { issuesView: { ...ISSUES_VIEW_DEFAULT, layout: "list" } },
});

export const GroupedByPriority: StoryObj = screen(path, {
  state: { issuesView: { ...ISSUES_VIEW_DEFAULT, layout: "list", group: "priority", showCanceled: true } },
});

export const DisplayMenuOpen: StoryObj = screen(path, {
  play: async () => {
    const [trigger] = await page().findAllByRole("button", { name: /^Display: / }, { timeout: 5000 });
    await userEvent.click(trigger as HTMLElement);
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

export const NewTaskDialog: StoryObj = screen(path, {
  play: async () => {
    const [button] = await page().findAllByRole("button", { name: "New task" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

const taskDescription = "Meetings\nReplies\nMessages";

/** A card opened in the details dialog (`?open=<number>`). */
export const TaskDetailsDialog: StoryObj = screen(`${path}?open=131`, {
  prepare: async (api) => {
    const task = await api.issues.get(ORG_ID, 131);
    await api.issues.update(ORG_ID, task.id, { description: taskDescription });
  },
  play: async () => {
    const dialog = await page().findByRole("dialog", {}, { timeout: 5000 });
    const description = await within(dialog).findByText(/Meetings\s+Replies\s+Messages/);
    await expect(description.innerText).toBe(taskDescription);
  },
});

/** The details dialog's ⋯: its conversation, its own page, and Delete task. */
export const TaskDetailsMenu: StoryObj = {
  ...screen(`${path}?open=131`, {
    play: async () => {
      await page().findByRole("dialog", {}, { timeout: 5000 });
      const [more] = await page().findAllByRole("button", { name: "More options" }, { timeout: 5000 });
      await userEvent.click(more as HTMLElement);
      await expect(await page().findByRole("menu", {}, { timeout: 5000 })).toBeVisible();
    },
  }),
  parameters: { layout: "fullscreen", covers: { route: "/org/$orgId/issues/", files: ["pages/IssuePage.tsx"] } },
};

/** Ada's and Atlas's work stopped: the line over the board, how many and whose, with See stalled and Continue all. */
export const Stalled: StoryObj = screen(path, {
  prepare: (api) => {
    const list = api.issues.list;
    const since = new Date(NOW.getTime() - 40 * 60_000).toISOString();
    api.issues.list = async (orgId, filters) =>
      (await list(orgId, filters)).map((i) =>
        i.work
          ? { ...i, work: { ...i.work, state: "stalled" as const } }
          : i.number === 131
            ? { ...i, work: { agentId: ATLAS_ID, runId: null, state: "stalled" as const, since, steps: [] } }
            : i,
      );
  },
  play: async () => {
    await expect(await onPage(".issues-stalled")).toBeVisible();
  },
});
