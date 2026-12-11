import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Button } from "../src/components/Button";
import { Chip } from "../src/components/Chip";
import { CloseButton } from "../src/components/CloseButton";
import { DetailsDialog, DetailsSection } from "../src/components/DetailsDialog";
import { MenuItem, MoreMenu } from "../src/components/Menu";
import { Icon } from "../src/icons/Icon";

const body = (
  <>
    <DetailsSection title="Origin">
      <p>Created by Walter from the Acme channel on 12 March.</p>
    </DetailsSection>
    <DetailsSection title="People" count={3} actions={<Button size="sm">Add</Button>}>
      <p>Walter, João and Ada.</p>
    </DetailsSection>
    <DetailsSection title="Versions" count={12}>
      <p>Twelve saved versions, the latest from today.</p>
    </DetailsSection>
  </>
);

const meta = {
  title: "Kit/Overlays/DetailsDialog",
  component: DetailsDialog,
  subcomponents: { DetailsSection },
  parameters: { layout: "fullscreen" },
  args: {
    open: true,
    onOpenChange: fn(),
    title: "Quarterly report for Acme",
    subtitle: "In #finance · updated by Ada 2 hours ago",
    page: { label: "Open on its own page", onOpen: fn() },
    children: body,
  },
} satisfies Meta<typeof DetailsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithEyebrow: Story = {
  name: "With eyebrow and icon",
  args: { eyebrow: <Chip>Routine</Chip>, icon: <Icon name="check" size={20} /> },
};
export const WithActions: Story = {
  name: "With actions and a more menu",
  args: {
    actions: (
      <>
        <Button size="sm">Download</Button>
        <Button size="sm">Edit</Button>
      </>
    ),
    more: (
      <MoreMenu label="More actions">
        <MenuItem onSelect={fn()}>Duplicate</MenuItem>
      </MoreMenu>
    ),
  },
};
export const Large: Story = { args: { size: "lg" } };
export const ExtraLarge: Story = { name: "Extra large", args: { size: "xl" } };
export const Fill: Story = { args: { fill: true } };
export const WithFooter: Story = {
  name: "With a footer",
  args: {
    footer: (
      <>
        <Button>Cancel</Button>
        <Button variant="primary">Save</Button>
      </>
    ),
  },
};
/** The side column brings its own close at the top right, as a task's conversation does. */
export const WithSide: Story = {
  name: "With a side column",
  args: {
    size: "lg",
    side: (
      <div style={{ padding: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong>Conversation</strong>
          <CloseButton label="Close the conversation" onClick={fn()} />
        </div>
        <p>Ada: I added the Acme totals.</p>
        <p>Walter: Thanks, checking.</p>
      </div>
    ),
  },
};
export const TitleHidden: Story = {
  name: "Title drawn by the content",
  args: { eyebrow: <Chip>#42</Chip>, titleHidden: true, children: <h2 style={{ margin: 0 }}>Edited in place</h2> },
};
export const Unsaved: Story = {
  name: "Unsaved edits (Esc asks)",
  args: { unsaved: true },
  play: async () => {
    await userEvent.keyboard("{Escape}");
    await expect(await within(document.body).findByRole("alert")).toBeVisible();
  },
};
export const LongTitle: Story = {
  name: "Long title and subtitle",
  args: {
    title:
      "Averyveryveryverylongtitlewithnospacesthatneverbreaksanywhere and then a very long sentence about Acme's onboarding",
    subtitle:
      "In #finance-and-operations-for-the-whole-leadership-team · updated by Ada, Atlas and Lodi together with João and Walter 2 hours ago",
    eyebrow: <Chip>Routine</Chip>,
    actions: (
      <>
        <Button size="sm">Download</Button>
        <Button size="sm">Edit</Button>
        <Button size="sm">Duplicate</Button>
      </>
    ),
  },
};
export const Empty: Story = { name: "Empty body", args: { children: null } };
