import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  Refreshing,
  Skeleton,
  SkeletonCard,
  SkeletonConversation,
  SkeletonConversationRows,
  SkeletonGroup,
  SkeletonList,
  SkeletonMessage,
  SkeletonRow,
  Spinner,
} from "../src/components/Skeleton";

const meta = {
  title: "Kit/Status/Skeleton",
  component: Skeleton,
  subcomponents: {
    SkeletonCard,
    SkeletonList,
    Spinner,
    SkeletonGroup,
    SkeletonMessage,
    SkeletonRow,
    SkeletonConversation,
    SkeletonConversationRows,
    Refreshing,
  },
  args: { width: 240 },
} satisfies Meta<typeof Skeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Line: Story = {};
export const Shapes: Story = {
  render: () => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
      <Skeleton shape="circle" width={36} height={36} />
      <Skeleton shape="square" width={36} height={36} />
      <Skeleton shape="block" width={160} height={64} />
      <Skeleton shape="line" width={120} />
    </div>
  ),
};
export const CardPlaceholder: Story = { name: "Card", render: () => <SkeletonCard lines={4} /> };
export const List: Story = { render: () => <SkeletonList label="Loading channels" count={5} avatar trailing /> };
export const Spinners: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
      <Spinner size={14} />
      <Spinner size={16} />
      <Spinner size={24} />
      <Spinner size={32} />
    </div>
  ),
};
export const Messages: Story = {
  render: () => (
    <SkeletonGroup label="Loading messages" delayMs={0}>
      <SkeletonMessage lines={2} />
      <SkeletonMessage lines={1} grouped />
      <SkeletonMessage lines={3} agent seed={2} />
    </SkeletonGroup>
  ),
};
export const Conversation: Story = { render: () => <SkeletonConversation label="Loading the conversation" /> };
export const Rows: Story = {
  render: () => (
    <SkeletonGroup label="Loading rows" delayMs={0}>
      <SkeletonRow />
      <SkeletonRow avatar={false} seed={1} />
      <SkeletonRow trailing seed={2} />
    </SkeletonGroup>
  ),
};
export const ListRefreshing: Story = {
  name: "Refreshing a list",
  render: () => (
    <Refreshing busy label="Loading">
      <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 8, width: 280 }}>
        <li>Walter</li>
        <li>João</li>
        <li>Ada</li>
      </ul>
    </Refreshing>
  ),
};
export const ListSettled: Story = {
  name: "Settled list",
  render: () => (
    <Refreshing busy={false} label="Loading">
      <p style={{ margin: 0 }}>Walter, João and Ada</p>
    </Refreshing>
  ),
};
