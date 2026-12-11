import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { EventPill, EventPillAction, EventPillMore } from "../src/components/EventPill";
import { Icon } from "../src/icons/Icon";

const mark = <Icon name="check" size={14} />;

const meta = {
  title: "Kit/Chat/EventPill",
  component: EventPill,
  subcomponents: { EventPillAction, EventPillMore },
  args: { mark, children: "You stopped Ada", time: "14:02" },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 560 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof EventPill>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithActions: Story = {
  name: "With actions",
  args: {
    actions: (
      <>
        <EventPillAction onClick={fn()}>Continue</EventPillAction>
        <EventPillAction onClick={fn()}>Add a reason</EventPillAction>
      </>
    ),
  },
};
export const Waiting: Story = {
  args: {
    waiting: true,
    mark: <Icon name="waiting" size={14} />,
    children: "Ada asks to connect Acme's calendar",
    actions: (
      <>
        <EventPillAction primary onClick={fn()}>
          Connect
        </EventPillAction>
        <EventPillAction onClick={fn()}>Not now</EventPillAction>
      </>
    ),
  },
};
export const Failed: Story = {
  args: {
    mark: <Icon name="alert" size={14} />,
    children: "Lodi could not reach the server",
    actions: <EventPillAction onClick={fn()}>Try again</EventPillAction>,
  },
};
export const NoMark: Story = {
  name: "No mark",
  args: { mark: undefined, children: "Lodi ⇄ Atlas" },
};
export const MoreClosed: Story = {
  name: "Show more, closed",
  args: {
    actions: (
      <EventPillMore open={false} onClick={fn()}>
        Show
      </EventPillMore>
    ),
  },
};
export const MoreOpen: Story = {
  name: "Show more, open",
  args: {
    actions: (
      <EventPillMore open onClick={fn()}>
        Hide
      </EventPillMore>
    ),
    below: <p style={{ textAlign: "center", margin: "8px 0 0" }}>Walter stopped Ada while she was writing to Acme.</p>,
  },
};
export const LongText: Story = {
  name: "Long text",
  args: {
    waiting: true,
    children:
      "Routine “Weekly Acme report for the whole leadership team” delivered a report that Ada and Atlas wrote together with João's notes",
    actions: (
      <>
        <EventPillAction primary onClick={fn()}>
          Continue now
        </EventPillAction>
        <EventPillAction onClick={fn()}>Add a reason</EventPillAction>
        <EventPillMore open={false} onClick={fn()}>
          See details
        </EventPillMore>
      </>
    ),
  },
};
