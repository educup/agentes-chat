import type { Meta, StoryObj } from "@storybook/react-vite";
import { FactLine, type LineFact } from "../src/components/FactLine";
import { ProviderLogo } from "../src/components/ProviderLogo";

const facts: LineFact[] = [
  { key: "number", text: "ACME-177" },
  { key: "label", icon: "flag", text: "Billing", tone: "label" },
  { key: "date", icon: "calendar", text: "Oct 14", title: "Due Oct 14" },
  { key: "criteria", icon: "check", text: "7/8", title: "7 of 8 criteria done" },
  { key: "pr", icon: "pullRequest", text: "#412" },
  { key: "messages", icon: "message", text: "3" },
];

const meta = {
  title: "Kit/Data/FactLine",
  component: FactLine,
  parameters: { layout: "padded" },
  args: { facts },
} satisfies Meta<typeof FactLine>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Tones: Story = {
  args: {
    facts: [
      { key: "warn", icon: "calendar", text: "Overdue Oct 2", tone: "warn" },
      { key: "warn-icon", icon: "flag", text: "High", tone: "warn-icon" },
      { key: "ok", icon: "check", text: "8/8", tone: "ok" },
      { key: "bold", icon: "message", text: "5 unread", tone: "bold" },
      { key: "label", text: "Design", tone: "label" },
    ],
  },
};
export const CustomIcon: Story = {
  name: "Custom icon",
  args: {
    facts: [
      { key: "maker", icon: <ProviderLogo id="anthropic" size="xs" />, text: "Claude" },
      { key: "date", icon: "calendar", text: "Oct 14" },
    ],
  },
};
export const Empty: Story = { args: { facts: [] }, tags: ["renders-nothing"] };
export const LongText: Story = {
  name: "Long text",
  decorators: [
    (Story) => (
      <div style={{ width: 260 }}>
        <Story />
      </div>
    ),
  ],
  args: {
    facts: [
      { key: "number", text: "ACME-1770000" },
      {
        key: "label",
        icon: "flag",
        text: "A_label_that_is_much_wider_than_the_line_and_has_no_break_points_at_all",
        tone: "label",
      },
      { key: "date", icon: "calendar", text: "Oct 14, 2026 at 13:44", tone: "warn" },
      { key: "messages", icon: "message", text: "1,204" },
    ],
  },
};
