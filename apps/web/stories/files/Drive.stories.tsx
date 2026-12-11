import type { ApiClient } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { ATLAS_ID, ENG_ID, type FakeState, NOW, ORG_ID } from "../../test/fake-api";
import { dialogOpen, openMenu, press } from "../plays";
import { filesScreen as screen } from "./page";

const meta = {
  title: "Web/Files/Drive",
  parameters: {
    covers: {
      route: "/org/$orgId/drive",
      files: [
        "pages/DrivePage.tsx",
        "components/drive/DriveTrash.tsx",
        "components/live/NewFile.tsx",
        "components/artifacts/ArtifactViewer.tsx",
        "components/artifacts/ArtifactActions.tsx",
        "components/artifacts/ArtifactCard.tsx",
        "components/drive/DriveFolders.tsx",
        "components/drive/DriveItems.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const drive = `/org/${ORG_ID}/drive`;
const page = () => within(document.body);

/** Everything the agents and people made, as cards. */
export const Grid: StoryObj = screen(drive, {});

/** The same files in the list, grouped. */
export const List: StoryObj = screen(drive, {
  play: async () => {
    await press(/^Display/);
    const options = await dialogOpen();
    await userEvent.click(await within(options).findByText("List"));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(page().queryByRole("dialog")).toBeNull(), { timeout: 5000 });
  },
});

/** Display: view, grouping and sort. */
export const DisplayOptions: StoryObj = screen(drive, {
  play: async () => {
    await press(/^Display/);
    await dialogOpen();
  },
});

/** The Filter menu. */
export const FilterMenu: StoryObj = screen(drive, {
  play: async () => {
    await press(/^Filter/);
    await expect(await page().findByRole("menu", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** New: a folder or a live file of each kind. */
export const NewMenu: StoryObj = screen(drive, {
  play: async () => {
    await press("New");
    await expect(await page().findByRole("menu", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** New folder, asked for its name. */
export const NewFolderDialog: StoryObj = screen(drive, {
  play: async () => {
    await press("New");
    const menu = await page().findByRole("menu", {}, { timeout: 5000 });
    await userEvent.click(await within(menu).findByRole("menuitem", { name: /New folder/ }));
    await dialogOpen();
  },
});

/** One file from a DM with an agent, one from a private channel with a long name. */
const privateFiles = {
  state: (s: FakeState) => {
    s.dms.push({ channelId: "dm-atlas", with: { type: "agent", id: ATLAS_ID, name: "Atlas", handle: "atlas" } });
    s.channels.push({
      id: "c-planning",
      name: "quarterly-financial-planning-for-the-leadership-team",
      topic: "",
      visibility: "private",
      isMember: true,
      createdAt: NOW.toISOString(),
    });
    return s;
  },
  prepare: async (api: ApiClient) => {
    const content = { kind: "table" as const, columns: ["Idea", "Colour"], rows: [["Wave", "Blue"]] };
    await api.artifacts.create(ORG_ID, { title: "Campaign logo ideas", channelId: "dm-atlas", content });
    await api.artifacts.create(ORG_ID, { title: "Quarter budget", channelId: "c-planning", content });
  },
  // Any language: the long-text stories take German pictures too.
  play: async () => {
    await waitFor(() => expect(document.querySelector(".drive-who")).not.toBeNull(), { timeout: 5000 });
    [...document.querySelectorAll(".drive-group")].at(-1)?.scrollIntoView({ block: "start" });
  },
};

/**
 * Files only some people see, in Private: what it means behind its ⓘ, and who sees each file after a lock, which opens
 * Share.
 */
export const PrivateFiles: StoryObj = { ...screen(drive, privateFiles), tags: ["long-text"] };

/** The same in the list: who sees each in Where, and on the line under its name where Where folds away. */
export const PrivateFilesList: StoryObj = {
  ...screen(drive, {
    ...privateFiles,
    prepare: async (api) => {
      storage.set(STORAGE_KEYS.driveView, "list");
      await privateFiles.prepare(api);
    },
  }),
  tags: ["long-text"],
};

/** A private file in the viewer: where it was sent and who sees it, both a long channel's name, wrap in its head. */
export const PrivateFileViewer: StoryObj = {
  ...screen(drive, {
    ...privateFiles,
    play: async () => {
      await privateFiles.play();
      await press("Quarter budget");
      const viewer = await dialogOpen();
      await waitFor(() => expect(viewer.querySelector(".artifact-sheet__byline .ac-link--wrap")).not.toBeNull(), {
        timeout: 5000,
      });
    },
  }),
  tags: ["long-text"],
};

/** A search that finds nothing. */
export const NoResults: StoryObj = screen(drive, {
  play: async () => {
    const [search] = await page().findAllByRole("searchbox", { name: "Search files" }, { timeout: 5000 });
    await userEvent.type(search as HTMLElement, "zzzz-nothing");
    await page().findByText("No files match these filters.", {}, { timeout: 5000 });
  },
});

/** Folders on top of the files, one with a very long name, and the path inside one. */
export const Folders: StoryObj = {
  ...screen(drive, {
    prepare: async (api) => {
      await api.artifacts.createFolder(ORG_ID, { name: "Reports", parentId: null });
      await api.artifacts.createFolder(ORG_ID, {
        name: "Customer interviews and the research notes that came out of every one of them in the autumn",
        parentId: null,
      });
      await api.artifacts.createFolder(ORG_ID, {
        name: "Supercalifragilisticexpialidocious-unbreakable-folder-name",
        parentId: null,
      });
    },
  }),
  tags: ["long-text"],
};

/** A folder with nothing in it. */
export const FolderEmpty: StoryObj = screen(drive, {
  prepare: async (api) => {
    await api.artifacts.createFolder(ORG_ID, { name: "Reports", parentId: null });
  },
  play: async () => {
    const [folder] = await page().findAllByRole("button", { name: /Reports/ }, { timeout: 5000 });
    await userEvent.click(folder as HTMLElement);
    await page().findByText("This folder is empty", {}, { timeout: 5000 });
  },
});

/** Two files selected: the selection bar. */
export const Selection: StoryObj = screen(drive, {
  play: async () => {
    const boxes = await page().findAllByRole("checkbox", {}, { timeout: 5000 });
    await userEvent.click(boxes[0] as HTMLElement);
    await userEvent.click(boxes[1] as HTMLElement);
    await page().findByText(/2 selected/, {}, { timeout: 5000 });
  },
});

/** The trash, with a file deleted earlier. */
export const Trash: StoryObj = screen(drive, {
  prepare: async (api) => {
    const [file] = (await api.artifacts.list(ORG_ID)).filter((a) => a.kind === "html");
    if (file) await api.artifacts.remove(ORG_ID, file.id);
  },
  play: async () => {
    await press("Trash");
    await page().findByRole("button", { name: "Back to Drive" }, { timeout: 5000 });
  },
});

/** A table opened in the viewer, from its card. */
export const Viewer: StoryObj = screen(drive, {
  play: async () => {
    await press("Most asked for in reviews");
    await dialogOpen();
  },
});

/** A diagram opened in the viewer: its code with "Show diagram" where the drawing waits to be asked for. */
export const DiagramViewer: StoryObj = screen(drive, {
  play: async () => {
    await press("Team chart");
    const viewer = await dialogOpen();
    await within(viewer).findByRole("button", { name: "Show diagram" }, { timeout: 15000 });
  },
});

/** A folder's ⋯: open, rename, move and delete. */
export const FolderMenu: StoryObj = screen(drive, {
  prepare: async (api) => {
    await api.artifacts.createFolder(ORG_ID, { name: "Reports", parentId: null });
  },
  play: async () => {
    await openMenu("More actions for Reports");
  },
});

/** The viewer's name opening its menu on a table: what else can be done with the file. */
export const ViewerMenu: StoryObj = screen(drive, {
  play: async () => {
    await press("Most asked for in reviews");
    const viewer = await dialogOpen();
    // The file's name opens its menu, as a channel's name opens the channel's.
    await userEvent.click(
      await within(viewer).findByRole("button", { name: "Most asked for in reviews" }, { timeout: 5000 }),
    );
    await page().findByRole("menu", {}, { timeout: 5000 });
  },
});

/** A file Walter attached in #eng, its card's ⋯ open. */
export const FileCardMenu: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
  prepare: async (api) => {
    // A file of its own: the message keeps the first version, and the Drive's seeded files are English from their second.
    const table = await api.artifacts.create(ORG_ID, {
      title: "Review requests",
      channelId: ENG_ID,
      content: {
        kind: "table",
        columns: ["Request", "Mentions"],
        rows: [
          ["Offline mode", "31"],
          ["Export to PDF", "18"],
          ["Dark theme", "12"],
        ],
      },
    });
    await api.chat.post(ORG_ID, ENG_ID, { body: "The review requests, as a table.", attachments: [table.id] });
  },
  play: async () => {
    await openMenu(/^More actions: /);
  },
});
