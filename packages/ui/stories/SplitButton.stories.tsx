import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Button } from "../src/components/Button";
import { Menu, MenuItem } from "../src/components/Menu";
import { SplitButton } from "../src/components/Segmented";

const menu = (
  <Menu trigger={<Button icon="chevronDown" iconOnly aria-label="More ways to create" />} label="Create" align="end">
    <MenuItem onSelect={fn()}>Create and assign</MenuItem>
    <MenuItem onSelect={fn()}>Create from template</MenuItem>
  </Menu>
);

const meta = {
  title: "Kit/Actions/SplitButton",
  component: SplitButton,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div style={{ minHeight: 200 }}>
        <Story />
      </div>
    ),
  ],
  args: { children: "Create issue", onClick: fn(), menu },
} satisfies Meta<typeof SplitButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Small: Story = { args: { size: "sm" } };
export const Disabled: Story = { args: { disabled: true } };
export const LongLabel: Story = {
  name: "Long label",
  args: { children: "Create an issue in the Acme support project and assign it to Ada" },
  decorators: [
    (Story) => (
      <div style={{ width: 280 }}>
        <Story />
      </div>
    ),
  ],
};
export const MenuOpen: Story = {
  name: "Menu open",
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "More ways to create" }));
    await expect(await within(document.body).findByRole("menu")).toBeVisible();
  },
};
