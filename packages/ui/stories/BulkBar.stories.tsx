import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { fn } from "storybook/test";
import { BulkBar, type BulkBarProps } from "../src/components/BulkBar";
import { Button } from "../src/components/Button";

/** The bar floats at the foot of its work area: a relative box stands in for it. */
function Stage(props: Omit<BulkBarProps, "container">) {
  const [area, setArea] = useState<HTMLDivElement | null>(null);
  return (
    <div
      ref={setArea}
      style={{ position: "relative", height: 200, width: "100%", border: "1px dashed var(--border, #8886)" }}
    >
      {area && <BulkBar {...props} container={area} />}
    </div>
  );
}

const actions = (
  <>
    <Button size="sm">Close</Button>
    <Button size="sm">Assign</Button>
    <Button size="sm" variant="danger">
      Delete
    </Button>
  </>
);

const meta = {
  title: "Kit/Data/BulkBar",
  component: BulkBar,
  parameters: { layout: "padded" },
  args: {
    label: "Selected threads",
    count: "3 selected",
    selectAll: { label: "Select all 12", checked: "indeterminate", onToggle: fn() },
    clear: { label: "Clear", onClear: fn() },
    children: actions,
  },
  render: (args) => <Stage {...args} />,
} satisfies Meta<typeof BulkBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SomePicked: Story = { name: "Some picked (in-between box)" };
export const AllPicked: Story = {
  name: "All picked",
  args: { count: "12 selected", selectAll: { label: "Select all 12", checked: true, onToggle: fn() } },
};
export const NoSelectAll: Story = { name: "No select-all box", args: { selectAll: undefined, count: "1 selected" } };
export const LongActions: Story = {
  name: "Many actions, long count",
  args: {
    count: "1,248 threads from Acme, Atlas and Lodi selected",
    children: (
      <>
        <Button size="sm">Close threads</Button>
        <Button size="sm">Assign to Walter</Button>
        <Button size="sm">Move to another workspace</Button>
        <Button size="sm" variant="danger">
          Delete for everyone
        </Button>
      </>
    ),
  },
};
/** As the app's lists give them: ghost actions with an icon, each folded to its icon on a phone. */
export const IconActions: Story = {
  name: "Actions with icons",
  args: {
    children: (
      <>
        <Button size="sm" variant="ghost" icon="check">
          Close
        </Button>
        <Button size="sm" variant="ghost" icon="archiveBox">
          Archive
        </Button>
      </>
    ),
  },
};
