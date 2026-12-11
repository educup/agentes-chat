import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  HappyAgent,
  TOOL_LEVEL_ORDER,
  ToolLevelBar,
  type ToolLevelKind,
  ToolLevelStrip,
  ToolLevelSwatch,
} from "../src/components/ToolPixels";

const row = { display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap" } as const;
const levels = (read: number, write: number, approval: number, off: number): ToolLevelKind[] => [
  ...Array<ToolLevelKind>(read).fill("read"),
  ...Array<ToolLevelKind>(write).fill("write"),
  ...Array<ToolLevelKind>(approval).fill("approval"),
  ...Array<ToolLevelKind>(off).fill("off"),
];

const meta = {
  title: "Kit/Agents/ToolPixels",
  component: ToolLevelStrip,
  subcomponents: { ToolLevelSwatch, ToolLevelBar, HappyAgent },
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div style={{ width: 360 }}>
        <Story />
      </div>
    ),
  ],
  args: { levels: levels(12, 3, 2, 2), label: "12 read, 3 change things, 2 ask, 2 off" },
} satisfies Meta<typeof ToolLevelStrip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Strip: Story = {};
export const StripOneTool: Story = { name: "Strip, one tool", args: { levels: ["write"], label: "1 changes things" } };
export const StripHuge: Story = {
  name: "Strip, 400 tools",
  args: { levels: levels(250, 80, 50, 20), label: "400 tools" },
};
export const StripColor: Story = { name: "Strip, agent color", args: { color: "rose" } };
export const Swatches: Story = {
  render: () => (
    <div style={row}>
      {TOOL_LEVEL_ORDER.map((level) => (
        <span key={level} style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <ToolLevelSwatch level={level} />
          {level}
        </span>
      ))}
    </div>
  ),
};
export const Bar: Story = {
  render: () => <ToolLevelBar counts={{ read: 12, write: 3, approval: 2, off: 5 }} label="12 read, 3 write, 2 ask" />,
};
export const BarSingleLevel: Story = {
  name: "Bar, one level",
  render: () => <ToolLevelBar counts={{ read: 9 }} label="9 read" />,
};
export const BarEmpty: Story = {
  name: "Bar, no tools",
  tags: ["renders-nothing"],
  render: () => <ToolLevelBar counts={{}} label="No tools" />,
};
export const Illustrations: Story = {
  render: () => (
    <div style={row}>
      <HappyAgent />
      <HappyAgent color="green" eyes="happy" size={96} />
    </div>
  ),
};
