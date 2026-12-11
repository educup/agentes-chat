import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "../src/components/Button";
import { Card, CardFooter, CardHeader } from "../src/components/Surfaces";

const meta = {
  title: "Kit/Surfaces/Card",
  component: Card,
  subcomponents: { CardHeader, CardFooter },
  args: { padded: true },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 560 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    children: (
      <>
        <CardHeader icon="wallet" title="Budget" subtitle="US$ 12.40 of US$ 40 this month" />
        <p>Ada stops and tells you when the month's budget runs out.</p>
      </>
    ),
  },
};
export const WithAction: Story = {
  name: "With action and hint",
  args: {
    children: (
      <>
        <CardHeader
          icon="key"
          title="API keys"
          hint={{ name: "About API keys", text: "Keys let a script post as an agent." }}
          action={<Button size="sm">New key</Button>}
        />
        <CardFooter icon={null}>Keys are shown once, when they are made.</CardFooter>
      </>
    ),
  },
};
export const Unpadded: Story = {
  args: { padded: false, children: <CardHeader title="Members" subtitle="Walter, João and 3 agents" /> },
};
export const LongTitle: Story = {
  name: "Long title",
  args: {
    children: (
      <CardHeader
        icon="channel"
        title="The shared channel of the Acme support team for every customer question in every language"
        action={<Button size="sm">Open</Button>}
      />
    ),
  },
};
