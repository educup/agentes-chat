import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { type FakeState, meWithRole } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";
import { keyFocus } from "../plays";
import { edited, openNav } from "./shell";

const meta = {
  title: "Web/Shell/Sidebar",
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: ["components/Sidebar.tsx", "components/SidebarSetup.tsx", "components/StatusDialog.tsx"],
    },
  },
} satisfies Meta;
export default meta;

// On the home, which no other story pictures: beside a channel the wide pictures were the channel's own.
const path = `/org/${ORG_ID}/home`;
const page = () => within(document.body);

/** The sidebar of a team workspace: tools column, channels, agents, people. */
export const Team: StoryObj = screen(path, { play: openNav });

const personal = edited((s: FakeState) => {
  const org = s.me?.organizations[0];
  if (org) org.mode = "personal";
});

/** A workspace that is one person's own: the person on top, the agents with no header. */
export const Personal: StoryObj = screen(path, { state: personal, play: openNav });

/** A plain member with no extra permissions: no invite, no new agent. */
export const Member: StoryObj = screen(path, {
  state: edited((s) => meWithRole(s, [])),
  play: openNav,
});

const crowded = edited((s) => {
  const long = "A channel whose name goes on and on past the width of the sidebar column";
  for (let i = 0; i < 24; i++) {
    const id = `ch-many-${i}`;
    s.channels.push({
      id,
      name: i === 0 ? long : `project-${i}`,
      topic: "",
      visibility: "public",
      isMember: true,
      createdAt: "2026-09-01T10:00:00Z",
    });
    s.channelMembers[id] = [{ type: "person", id: "u-walter" }];
  }
});

/** Many channels and a very long channel name. */
export const ManyChannels: StoryObj = { ...screen(path, { state: crowded, play: openNav }), tags: ["long-text"] };
ManyChannels.name = "Many channels";

/** The workspace menu: workspaces, options. */
export const WorkspaceMenuOpen: StoryObj = screen(path, {
  play: async () => {
    await openNav();
    const [button] = await page().findAllByRole("button", { name: "Acme workspace menu" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});
WorkspaceMenuOpen.name = "Workspace menu open";

/** The workspace's header reached by Tab: its button's ring whole, never cut by the header around it. */
export const WorkspaceButtonFocused: StoryObj = screen(path, {
  play: async () => {
    await openNav();
    const [button] = await page().findAllByRole("button", { name: "Acme workspace menu" }, { timeout: 5000 });
    await keyFocus(button as HTMLElement);
  },
});
WorkspaceButtonFocused.name = "Workspace button focused";

const openAccountMenu = async () => {
  await openNav();
  const [button] = await page().findAllByRole("button", { name: /^Account: / }, { timeout: 5000 });
  await userEvent.click(button as HTMLElement);
  await expect(await page().findByRole("menuitem", { name: "Edit profile" }, { timeout: 5000 })).toBeVisible();
};

/** The account menu at the foot of the sidebar. */
export const AccountMenuOpen: StoryObj = screen(path, { play: openAccountMenu });
AccountMenuOpen.name = "Account menu open";

/** The account menu of a personal workspace, opened from the person on top. */
export const PersonalAccountMenuOpen: StoryObj = screen(path, { state: personal, play: openAccountMenu });
PersonalAccountMenuOpen.name = "Personal account menu open";

/** Set status, from the account menu (a submenu on a wide screen, inline on a phone). */
export const StatusDialogOpen: StoryObj = screen(path, {
  play: async () => {
    await openAccountMenu();
    const [sub] = page().queryAllByRole("menuitem", { name: "Set status" });
    if (sub) await userEvent.click(sub);
    await userEvent.click(await page().findByRole("menuitem", { name: "What are you up to?" }, { timeout: 5000 }));
    await expect(await page().findByRole("dialog", { name: "Set status" }, { timeout: 5000 })).toBeVisible();
  },
});
StatusDialogOpen.name = "Status dialog open";

const openMore = async () => {
  await openNav();
  const [button] = await page().findAllByRole("button", { name: "More" }, { timeout: 5000 });
  await userEvent.click(button as HTMLElement);
};

/** The More tools popover. */
export const MoreToolsOpen: StoryObj = screen(path, {
  play: async () => {
    await openMore();
    await expect(await page().findByRole("dialog", { name: "More" }, { timeout: 5000 })).toBeVisible();
  },
});
MoreToolsOpen.name = "More tools open";

/** Customize sidebar, reached from the More popover. */
export const CustomizeSidebarOpen: StoryObj = screen(path, {
  play: async () => {
    await openMore();
    await userEvent.click(await page().findByRole("button", { name: "Customize sidebar" }, { timeout: 5000 }));
    await expect(await page().findByRole("dialog", { name: "Customize sidebar" }, { timeout: 5000 })).toBeVisible();
  },
});
CustomizeSidebarOpen.name = "Customize sidebar open";
