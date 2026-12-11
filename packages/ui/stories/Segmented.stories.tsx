import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Segmented } from "../src/components/Segmented";

const meta = {
  title: "Kit/Forms/Segmented",
  component: Segmented,
  parameters: { layout: "centered" },
  args: {
    label: "Show",
    value: "all",
    onValueChange: fn(),
    options: [
      { value: "all", label: "All", hint: 14 },
      { value: "people", label: "People", hint: 9 },
      { value: "agents", label: "Agents", hint: 5 },
    ],
  },
} satisfies Meta<typeof Segmented>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SecondChosen: Story = { name: "Second chosen", args: { value: "people" } };
export const Small: Story = { args: { size: "sm" } };
export const Counts: Story = {
  args: {
    options: [
      { value: "all", label: "Open", count: 3 },
      { value: "people", label: "Done", count: 128 },
    ],
  },
};
export const OneDisabled: Story = {
  name: "One disabled",
  args: {
    options: [
      { value: "all", label: "Monthly" },
      { value: "people", label: "Yearly" },
      { value: "agents", label: "Lifetime", disabled: true, title: "Not offered on this plan" },
    ],
  },
};
export const Disabled: Story = { args: { disabled: true } };
export const Block: Story = { parameters: { layout: "padded" }, args: { block: true } };
/** A track narrower than its choices slides sideways: the chosen one, at the end, is brought to its middle, whole. */
export const NarrowLastChosen: Story = {
  name: "Narrow, last chosen",
  render: (args) => (
    <div style={{ width: 280 }}>
      <Segmented {...args} />
    </div>
  ),
  args: {
    label: "Repeats",
    size: "sm",
    value: "custom",
    options: [
      { value: "once", label: "Once" },
      { value: "daily", label: "Daily" },
      { value: "weekly", label: "Weekly" },
      { value: "monthly", label: "Monthly" },
      { value: "yearly", label: "Yearly" },
      { value: "custom", label: "Custom" },
    ],
  },
};
