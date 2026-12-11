import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Switch } from "../src/components/Checkbox";

const meta = {
  title: "Kit/Forms/Switch",
  component: Switch,
  parameters: { layout: "centered" },
  args: { checked: true, onCheckedChange: fn(), "aria-label": "Notify me" },
} satisfies Meta<typeof Switch>;

export default meta;
type Story = StoryObj<typeof meta>;

export const On: Story = {};
export const Off: Story = { args: { checked: false } };
export const Disabled: Story = { args: { disabled: true } };
export const OffDisabled: Story = { name: "Off, disabled", args: { checked: false, disabled: true } };
