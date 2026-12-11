import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Avatar } from "../src/components/Avatar";
import { Button } from "../src/components/Button";
import {
  Menu,
  MenuAt,
  MenuCheckboxItem,
  MenuFace,
  MenuHeading,
  MenuItem,
  MenuNote,
  MenuRadioGroup,
  MenuReactions,
  MenuSeparator,
  MenuSub,
  MoreMenu,
} from "../src/components/Menu";

const items = (
  <>
    <MenuHeading>Channel</MenuHeading>
    <MenuItem icon="edit" onSelect={fn()}>
      Rename
    </MenuItem>
    <MenuItem icon="link" onSelect={fn()}>
      Copy link
    </MenuItem>
    <MenuItem icon="members" onSelect={fn()} hint="Everyone">
      Who can post
    </MenuItem>
    <MenuCheckboxItem checked onCheckedChange={fn()}>
      Mute notifications
    </MenuCheckboxItem>
    <MenuItem icon="archive" disabled>
      Archive
    </MenuItem>
    <MenuSeparator />
    <MenuItem icon="trash" danger onSelect={fn()} description="Messages and files go with it.">
      Delete channel
    </MenuItem>
    <MenuNote>Only admins can delete a channel.</MenuNote>
  </>
);

const meta = {
  title: "Kit/Overlays/Menu",
  component: Menu,
  subcomponents: {
    MoreMenu,
    MenuItem,
    MenuCheckboxItem,
    MenuHeading,
    MenuNote,
    MenuSeparator,
    MenuFace,
    MenuRadioGroup,
    MenuSub,
    MenuAt,
    MenuReactions,
  },
  parameters: { layout: "padded" },
  args: { trigger: <Button icon="chevronDown">Options</Button>, label: "Channel options", children: items },
  decorators: [
    (Story) => (
      <div style={{ minHeight: 360 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Menu>;

export default meta;
type Story = StoryObj<typeof meta>;

const open: Story["play"] = async ({ canvasElement }) => {
  await userEvent.click(within(canvasElement).getAllByRole("button")[0] as HTMLElement);
  await expect(await within(document.body).findByRole("menu")).toBeVisible();
};

export const Closed: Story = {};
export const Open: Story = { play: open };
export const More: Story = {
  name: "More menu",
  render: (args) => (
    <div style={{ display: "flex", justifyContent: "flex-end", width: 320 }}>
      <MoreMenu label="Actions for Ada">{args.children}</MoreMenu>
    </div>
  ),
  play: open,
};

const openMenu = async () => expect(await within(document.body).findByRole("menu")).toBeVisible();

export const Aligned: Story = {
  name: "Aligned to the end, opening up",
  render: (args) => (
    <div style={{ display: "flex", justifyContent: "flex-end", paddingTop: 300 }}>
      <Menu trigger={args.trigger} label="Channel options" align="end" side="top">
        {args.children}
      </Menu>
    </div>
  ),
  play: open,
};
export const Account: Story = {
  name: "Face, radio group and submenu",
  render: (args) => (
    <Menu trigger={args.trigger} label="Account">
      <MenuFace label="Change photo" onSelect={fn()}>
        <Avatar name="Walter" size="lg" />
      </MenuFace>
      <MenuRadioGroup
        label="Status"
        value="online"
        onValueChange={fn()}
        options={[
          { value: "online", label: "Online" },
          { value: "away", label: "Away" },
          { value: "busy", label: "Do not disturb" },
        ]}
      />
      <MenuSeparator />
      <MenuSub icon="members" label="Switch workspace">
        <MenuItem leading={<Avatar size="xs" name="Acme" />}>Acme</MenuItem>
        <MenuItem leading={<Avatar size="xs" name="Atlas Labs" />}>Atlas Labs</MenuItem>
      </MenuSub>
      <MenuItem icon="arrowRight" danger onSelect={fn()}>
        Sign out
      </MenuItem>
    </Menu>
  ),
  play: open,
};
export const WithFaces: Story = {
  name: "Items with faces and descriptions",
  render: (args) => (
    <Menu trigger={args.trigger} label="Ask an agent">
      <MenuItem leading={<Avatar size="xs" kind="agent" name="Ada" />} description="Reviews pull requests">
        Ada
      </MenuItem>
      <MenuItem leading={<Avatar size="xs" kind="agent" name="Atlas" />} description="Writes the weekly report">
        Atlas
      </MenuItem>
    </Menu>
  ),
  play: open,
};
export const LongLabels: Story = {
  name: "Long labels",
  render: (args) => (
    <Menu trigger={args.trigger} label="Long">
      <MenuItem icon="edit" hint="A very long current value that keeps going">
        Rename the quarterly reconciliation channel for the Acme finance workspace
      </MenuItem>
      <MenuItem description="averyveryveryverylongunbrokenstringwithnospacesatall@example.com">Copy address</MenuItem>
      <MenuNote>
        Only admins of the Acme workspace can delete a channel, and only while it has no pinned messages.
      </MenuNote>
    </Menu>
  ),
  play: open,
};
export const AtPoint: Story = {
  name: "At a point (right click)",
  render: () => (
    <MenuAt at={{ x: 120, y: 80 }} onClose={fn()} label="Message actions">
      <MenuReactions
        label="Quick reactions"
        emojis={["👍", "🎉", "❤️", "😂"]}
        onPick={fn()}
        more={{ label: "More reactions", onSelect: fn() }}
      />
      <MenuSeparator />
      <MenuItem icon="link" onSelect={fn()}>
        Copy link
      </MenuItem>
      <MenuItem icon="trash" danger onSelect={fn()}>
        Delete
      </MenuItem>
    </MenuAt>
  ),
  play: openMenu,
};
