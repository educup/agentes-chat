import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { StepTrack, type StepTrackStep } from "../src/components/StepTrack";

const steps: StepTrackStep[] = [
  { key: "read", icon: "file", label: "Read the pull request", time: "09:02", state: "done" },
  { key: "tests", icon: "play", label: "Ran the tests", time: "09:05", state: "done" },
  { key: "ask", icon: "lock", label: "Wants to merge into main", time: "09:07", state: "now" },
  { key: "merge", icon: "check", label: "Merged", state: "after" },
];

const many: StepTrackStep[] = Array.from({ length: 16 }, (_, i) => ({
  key: `s${i}`,
  icon: "file",
  label: `Step ${i + 1}`,
  state: i < 15 ? "done" : "now",
}));

const meta = {
  title: "Kit/Data/StepTrack",
  component: StepTrack,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 420 }}>
        <Story />
      </div>
    ),
  ],
  args: { steps },
} satisfies Meta<typeof StepTrack>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WaitingOnAPerson: Story = { name: "Waiting on a person" };
export const AllDone: Story = {
  name: "All done",
  args: { steps: steps.slice(0, 2) },
};
export const Failed: Story = {
  args: {
    steps: [
      { key: "a", icon: "file", label: "Read the pull request", state: "done" },
      {
        key: "b",
        icon: "play",
        label: "Ran the tests",
        title: "Ran the tests: 3 failed in billing.test.ts",
        state: "failed",
      },
    ],
  },
};
export const Folded: Story = {
  args: { steps: many, max: 8, more: (n) => `${n} steps`, onMore: fn() },
};
export const PointedAt: Story = {
  name: "A step told by focus",
  play: async ({ canvasElement }) => {
    const nodes = within(canvasElement).getAllByRole("button");
    await userEvent.click(nodes[0] as HTMLElement);
    await expect(within(canvasElement).getByText("Read the pull request")).toBeVisible();
  },
};
export const LongText: Story = {
  name: "Long text",
  args: {
    steps: [
      { key: "a", icon: "file", label: "Read", state: "done" },
      {
        key: "b",
        icon: "lock",
        label:
          "Wants to send the quarterly reconciliation report for the whole Acme workspace to everyone at example.com",
        time: "yesterday at 23:59",
        state: "now",
      },
    ],
  },
};
