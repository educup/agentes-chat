import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Avatar } from "../src/components/Avatar";
import { Button } from "../src/components/Button";
import { Switch } from "../src/components/Checkbox";
import { Section, SettingNote, SettingRow, SettingRows } from "../src/components/Settings";
import { Card } from "../src/components/Surfaces";

const meta = {
  title: "Kit/Layout/Settings",
  component: SettingRow,
  subcomponents: { Section, SettingNote, SettingRows },
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 560 }}>
        <Story />
      </div>
    ),
  ],
  args: { title: "Email notifications", sub: undefined },
} satisfies Meta<typeof SettingRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Plain: Story = {};
export const WithSwitch: Story = {
  name: "With switch",
  args: { children: <Switch checked onCheckedChange={fn()} aria-label="Email notifications" /> },
};
export const SwitchOff: Story = {
  name: "Switch off",
  args: { children: <Switch checked={false} onCheckedChange={fn()} aria-label="Email notifications" /> },
};
export const SwitchDisabled: Story = {
  name: "Switch disabled with status",
  args: {
    status: "Only an owner can change this.",
    children: <Switch checked disabled onCheckedChange={fn()} aria-label="Email notifications" />,
  },
};
export const WithSub: Story = {
  name: "With a line under",
  render: () => <SettingRow title="Email notifications" sub="Sent at 9 am to walter@example.com." />,
};
export const WithHint: Story = {
  name: "With hint",
  render: () => (
    <SettingRow title="Email notifications" hint="Atlas writes one email a day with what changed.">
      <Button size="sm">Edit</Button>
    </SettingRow>
  ),
};
export const WithValue: Story = {
  name: "With value",
  args: { value: "Pro plan", children: <Button size="sm">Change</Button> },
};
export const WithLead: Story = {
  name: "With lead",
  render: () => (
    <SettingRow title="Ada" lead={<Avatar kind="agent" name="Ada" size="xs" />} sub="Support agent">
      <Button size="sm">Open</Button>
    </SettingRow>
  ),
};
export const Opens: Story = { name: "Opens something", args: { onOpen: fn(), value: "English" } };
export const Under: Story = {
  args: {
    under: <p style={{ margin: 0 }}>João and Walter get a copy of every email.</p>,
    children: <Switch checked onCheckedChange={fn()} aria-label="Email notifications" />,
  },
};
export const Nested: Story = {
  render: () => (
    <Card>
      <SettingRows>
        <SettingRow title="Digest">
          <Switch checked onCheckedChange={fn()} aria-label="Digest" />
        </SettingRow>
        <SettingRow title="Include drafts" nested>
          <Switch checked={false} onCheckedChange={fn()} aria-label="Include drafts" />
        </SettingRow>
      </SettingRows>
    </Card>
  ),
};
export const LongText: Story = {
  name: "Long text",
  render: () => (
    <SettingRow
      title="Send an email to every person in the Acme workspace whenever Atlas, Ada or Lodi finish a task"
      sub="A very long explanation that keeps going and never says anything shorter than it needs to be, so the row wraps."
      value="averyveryverylongunbrokenvaluethatnevercanwrap"
    >
      <Button size="sm">Change</Button>
    </SettingRow>
  ),
};
export const InACard: Story = {
  name: "Section with rows and note",
  render: () => (
    <Section
      title="Notifications"
      info={{ name: "About notifications", text: "Who hears what, and when." }}
      action={<Button size="sm">Add</Button>}
      divider
    >
      <Card>
        <SettingRows>
          <SettingRow title="Email">
            <Switch checked onCheckedChange={fn()} aria-label="Email" />
          </SettingRow>
          <SettingRow title="Phone push" value="Walter's phone">
            <Button size="sm">Manage</Button>
          </SettingRow>
          <SettingRow title="Language" onOpen={fn()} value="English" />
        </SettingRows>
      </Card>
      <SettingNote icon="info">Changes apply to everyone in Acme.</SettingNote>
    </Section>
  ),
};
export const Notes: Story = {
  render: () => (
    <div>
      <SettingNote icon="info">A rule that always holds.</SettingNote>
      <SettingNote icon="info" quiet>
        3 of 10 seats used
      </SettingNote>
      <SettingNote icon="info" live>
        Lodi will reply in English.
      </SettingNote>
      <SettingNote icon="info" action={<Button size="sm">Upgrade</Button>}>
        You reached the limit of the free plan for the Acme workspace and every new agent waits.
      </SettingNote>
    </div>
  ),
};
export const SectionPlain: Story = {
  name: "Section without title",
  render: () => (
    <Section>
      <SettingRow title="Only row" />
    </Section>
  ),
};
