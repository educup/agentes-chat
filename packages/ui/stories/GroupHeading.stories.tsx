import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "../src/components/Button";
import { GroupHeading } from "../src/components/GroupHeading";

const meta = {
  title: "Kit/Layout/GroupHeading",
  component: GroupHeading,
  parameters: { layout: "padded" },
  args: { title: "Today" },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 420 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof GroupHeading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithCount: Story = { name: "With count", args: { count: 6 } };
export const WithNote: Story = { name: "With note", args: { count: 3, note: "only you see this" } };
export const WithAside: Story = {
  name: "With aside",
  args: {
    count: 12,
    aside: (
      <Button variant="link" size="sm">
        See all
      </Button>
    ),
  },
};
export const Level3: Story = { name: "Level 3", args: { level: 3, count: 2 } };
export const Level4: Story = { name: "Level 4", args: { level: 4, count: 2 } };
export const LongTitle: Story = {
  name: "Long title",
  args: {
    title: "Decided recently by Walter, João, Ada and Atlas in the Acme planning channel",
    count: 1280,
    note: "visible to admins only",
    aside: (
      <Button variant="link" size="sm">
        Open
      </Button>
    ),
  },
};
export const UnbreakableTitle: Story = {
  name: "Unbreakable title",
  args: { title: "walter.joao.ada.atlas.lodi.acme.quarterly.planning@example.com", count: 9 },
};
