import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Avatar } from "../src/components/Avatar";
import { Button } from "../src/components/Button";
import { Dialog, DialogBody, DialogFooter, DialogSearchList, DialogSections } from "../src/components/Dialog";
import { Field, Input } from "../src/components/Field";
import { OptionList } from "../src/components/OptionList";

const footer = (
  <DialogFooter>
    <Button>Cancel</Button>
    <Button variant="primary">Save</Button>
  </DialogFooter>
);

const meta = {
  title: "Kit/Overlays/Dialog",
  component: Dialog,
  subcomponents: { DialogBody, DialogFooter, DialogSearchList, DialogSections },
  parameters: { layout: "fullscreen" },
  args: {
    open: true,
    onOpenChange: fn(),
    title: "Monthly budget",
    description: "Ada stops and tells you when the month's budget runs out.",
    children: (
      <>
        <DialogBody>
          <Field label="Limit (US$)">
            <Input defaultValue="40" />
          </Field>
        </DialogBody>
        {footer}
      </>
    ),
  },
} satisfies Meta<typeof Dialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
export const Small: Story = { args: { size: "sm" } };
export const Medium: Story = { args: { size: "md" } };
export const Large: Story = { args: { size: "lg" } };
export const Full: Story = { args: { size: "full" } };
export const FooterNote: Story = {
  name: "Footer with a note",
  args: {
    children: (
      <DialogFooter note="Saved as a draft">
        <Button variant="primary">Publish</Button>
      </DialogFooter>
    ),
  },
};
/** On a phone the buttons go under the note, each as wide as the sheet, the main one on top. */
export const FooterNoteTwo: Story = {
  name: "Footer with a note and two buttons",
  args: {
    children: (
      <DialogFooter note="Saved as a draft">
        <Button>Cancel</Button>
        <Button variant="primary">Publish</Button>
      </DialogFooter>
    ),
  },
};
export const ThreeButtons: Story = {
  name: "Three buttons",
  args: {
    title: "Ada is still working",
    description: "Stop it now, or let it finish before the thread closes.",
    children: (
      <DialogFooter>
        <Button>Cancel</Button>
        <Button variant="danger">Stop and close</Button>
        <Button variant="primary">Let it finish and close</Button>
      </DialogFooter>
    ),
  },
};
export const LongTitle: Story = {
  name: "Long title",
  args: {
    title: "Connect the shared mailbox of the Acme support team to Atlas, Ada and Lodi at the same time",
  },
};
export const LongBody: Story = {
  name: "Long body",
  args: {
    children: (
      <>
        <DialogBody>
          {Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: Walter and João read this first.`).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </DialogBody>
        {footer}
      </>
    ),
  },
};
export const BusyFooter: Story = {
  name: "Footer busy",
  args: {
    children: (
      <>
        <DialogBody>
          <Field label="Database address">
            <Input defaultValue="db.example.com" />
          </Field>
        </DialogBody>
        <DialogFooter note="Not tested yet" busyNote="Testing the connection…">
          <Button>Cancel</Button>
          <Button variant="primary" loading>
            Connect
          </Button>
        </DialogFooter>
      </>
    ),
  },
};
export const WithSubtitleAndLeading: Story = {
  name: "Subtitle and actions",
  args: {
    subtitle: "3 of 5 steps done",
    actions: <Button size="sm">Help</Button>,
    size: "sm",
  },
};
export const Bare: Story = { args: { bare: true } };
export const Unsaved: Story = {
  args: { unsaved: true },
  play: async () => {
    await userEvent.keyboard("{Escape}");
    await expect(await within(document.body).findByRole("alert")).toBeVisible();
  },
};

const people = ["Walter", "João", "Ada", "Atlas", "Lodi"].map((name) => ({
  value: name,
  title: name,
  leading: <Avatar name={name} size="sm" />,
}));

export const SearchList: Story = {
  name: "Search list",
  args: {
    title: "Add people",
    children: (
      <DialogSearchList
        query=""
        onQueryChange={fn()}
        searchLabel="Search people"
        searchPlaceholder="Search people"
        emptyText="Nobody matches."
        isEmpty={false}
        listLabel="People"
      >
        <OptionList layout="list" aria-label="People" value="Ada" onValueChange={fn()} options={people} />
      </DialogSearchList>
    ),
  },
};
export const SearchListEmpty: Story = {
  name: "Search list empty",
  args: {
    title: "Add people",
    children: (
      <DialogSearchList
        query="Zed"
        onQueryChange={fn()}
        searchLabel="Search people"
        emptyText="Nobody matches “Zed”."
        isEmpty
      >
        {null}
      </DialogSearchList>
    ),
  },
};
export const SearchListNoSearch: Story = {
  name: "Search list without search",
  args: {
    title: "Pick a role",
    children: (
      <DialogSearchList
        query=""
        onQueryChange={fn()}
        searchLabel="Search roles"
        emptyText="No roles."
        isEmpty={false}
        search={false}
      >
        <OptionList
          layout="list"
          aria-label="Roles"
          value="Member"
          onValueChange={fn()}
          options={["Owner", "Admin", "Member"].map((role) => ({ value: role, title: role }))}
        />
      </DialogSearchList>
    ),
  },
};
export const Sections: Story = {
  args: {
    size: "lg",
    title: "Settings",
    description: null,
    children: (
      <DialogSections
        label="Settings"
        value="general"
        onValueChange={fn()}
        sections={[
          { value: "general", label: "General" },
          { value: "members", label: "Members" },
          { value: "billing", label: "Billing and a very long section name that keeps going" },
        ]}
      >
        <Field label="Workspace name">
          <Input defaultValue="Acme" />
        </Field>
      </DialogSections>
    ),
  },
};
