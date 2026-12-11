import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Avatar } from "../src/components/Avatar";
import { MenuOverlay, MenuOverlayGroup, MenuOverlayItem, MenuOverlaySeparator } from "../src/components/MenuOverlay";

const meta = {
  title: "Kit/Overlays/MenuOverlay",
  component: MenuOverlay,
  subcomponents: { MenuOverlayGroup, MenuOverlayItem, MenuOverlaySeparator },
  parameters: { layout: "fullscreen" },
  args: {
    open: true,
    onOpenChange: fn(),
    mark: <Avatar name="Acme" size="xl" />,
    title: "Acme",
    meta: "Walter · 12 people · 4 agents",
    closeLabel: "Close menu",
    children: (
      <>
        <MenuOverlayGroup heading="Workspace">
          <MenuOverlayItem icon="members" shortcut="1" onSelect={fn()}>
            People
          </MenuOverlayItem>
          <MenuOverlayItem icon="agent" shortcut="2" description="Ada, Atlas, Lodi and one more" onSelect={fn()}>
            Agents
          </MenuOverlayItem>
          <MenuOverlayItem icon="settings" shortcut="3" hint="Pro" onSelect={fn()}>
            Plan
          </MenuOverlayItem>
          <MenuOverlaySeparator />
          <MenuOverlayItem icon="trash" danger onSelect={fn()}>
            Leave workspace
          </MenuOverlayItem>
        </MenuOverlayGroup>
      </>
    ),
  },
} satisfies Meta<typeof MenuOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
export const Workspaces: Story = {
  name: "Workspaces with a current one",
  args: {
    meta: null,
    children: (
      <MenuOverlayGroup heading="Your workspaces">
        <MenuOverlayItem
          leading={<Avatar name="Acme" size="sm" />}
          current
          hint="You're here"
          shortcut="1"
          onSelect={fn()}
        >
          Acme
        </MenuOverlayItem>
        <MenuOverlayItem leading={<Avatar name="Acme Labs" size="sm" />} shortcut="2" count={3} onSelect={fn()}>
          Acme Labs
        </MenuOverlayItem>
        <MenuOverlayItem leading={<Avatar name="Acme Europe" size="sm" />} onSelect={fn()}>
          Acme Europe
        </MenuOverlayItem>
      </MenuOverlayGroup>
    ),
  },
};
export const LongText: Story = {
  name: "Long text",
  args: {
    title: "The Acme Corporation Customer Success and Support Workspace for Every Region",
    meta: "walter.with.a.very.long.address.that.never.breaks@subdomain.example.com",
    children: (
      <MenuOverlayGroup heading="Options">
        <MenuOverlayItem
          icon="settings"
          count={1280}
          hint="A very long current value"
          description="A description that is long enough to wrap onto a second and even a third line in the menu"
          onSelect={fn()}
        >
          An option whose name is also quite long indeed
        </MenuOverlayItem>
      </MenuOverlayGroup>
    ),
  },
};
