import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { ChipField, type ChipFieldOption } from "../src/components/ChipField";
import { Field } from "../src/components/Field";

const options: ChipFieldOption[] = [
  { value: "ada", label: "Ada", description: "Support", group: "Agents", picked: true },
  { value: "atlas", label: "Atlas", description: "Reports", group: "Agents" },
  { value: "lodi", label: "Lodi", description: "Coordinator", group: "Agents", goes: true },
  { value: "walter", label: "Walter", description: "Not on this plan", group: "People", disabled: true },
  { value: "joao", label: "João", group: "People" },
];

const meta = {
  title: "Kit/Forms/ChipField",
  component: ChipField,
  parameters: { layout: "padded" },
  args: {
    tokens: [],
    onRemove: fn(),
    placeholder: "Add emails",
    morePlaceholder: "More emails…",
    draft: "",
    onDraftChange: fn(),
    onCommit: fn(),
  },
  decorators: [
    (Story) => (
      <div style={{ width: 420, maxWidth: "100%", minHeight: 340 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ChipField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};
export const WithTokens: Story = {
  name: "With tokens",
  args: {
    tokens: [
      { key: "walter@example.com", label: "walter@example.com" },
      { key: "joao@example.com", label: "joao@example.com" },
    ],
  },
};
export const TokenStates: Story = {
  name: "Token states",
  args: {
    tokens: [
      { key: "a", label: "walter@example.com" },
      { key: "b", label: "walter.example.com", state: "invalid", note: "check it" },
      { key: "c", label: "joao@example.com", state: "soft", note: "already invited" },
      { key: "d", label: "ada@example.com", state: "done", note: "sent" },
      { key: "e", label: "atlas@example.com", fixed: true, tip: "The workspace owner always stays" },
    ],
  },
};
export const Draft: Story = { name: "Typed, not a token yet", args: { draft: "lodi@exam" } };
export const Invalid: Story = {
  name: "Inside a Field, invalid",
  render: (args) => (
    <Field label="To" error="One address has no @: write it as walter@example.com.">
      <ChipField {...args} aria-invalid tokens={[{ key: "x", label: "walter.example.com", state: "invalid" }]} />
    </Field>
  ),
};
export const Disabled: Story = {
  args: { disabled: true, tokens: [{ key: "a", label: "walter@example.com" }] },
};
export const ManyTokens: Story = {
  name: "Many tokens, long labels",
  args: {
    tokens: [
      "averyveryverylongaddressthatnevergetsashortbreakpoint@example.com",
      "ada@example.com",
      "atlas@example.com",
      "lodi@example.com",
      "walter.with.a.long.name@example.com",
      "joao@example.com",
      "acme-billing-department@example.com",
    ].map((label) => ({ key: label, label })),
  },
};
export const WithList: Story = {
  name: "With a list, closed",
  args: {
    placeholder: "Add agents",
    onCommit: undefined,
    options,
    listLabel: "Agents",
    empty: (q) => `No agent named “${q}”`,
  },
};
export const ListOpen: Story = {
  name: "List open",
  args: { ...WithList.args, tokens: [{ key: "ada", label: "Ada" }] },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("combobox"));
    await expect(await within(document.body).findByRole("listbox")).toBeVisible();
  },
};
export const ListEmpty: Story = {
  name: "List with no match",
  args: { ...WithList.args, draft: "zzz" },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("combobox"));
    await expect(await within(document.body).findByText("No agent named “zzz”")).toBeVisible();
  },
};
