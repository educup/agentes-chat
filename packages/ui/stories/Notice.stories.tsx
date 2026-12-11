import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Button } from "../src/components/Button";
import { Notice } from "../src/components/Surfaces";

const meta = {
  title: "Kit/Feedback/Notice",
  component: Notice,
  args: { icon: "plug", title: "Ada has no AI yet." },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 620 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Notice>;

export default meta;
type Story = StoryObj<typeof meta>;

/** One line of words: the action beside them on a desktop, under them at the notice's width on a phone. */
export const WithAction: Story = {
  name: "With its action",
  args: {
    action: (
      <Button size="sm" onClick={fn()}>
        Connect
      </Button>
    ),
  },
};

/** A failure whose words take several lines: the action goes under them, the icon stays on the title's line. */
export const Failure: Story = {
  args: {
    tone: "danger",
    icon: "alert",
    title: "Ada couldn't open the project.",
    children:
      "This workspace has no access to acme/shop. Connect where it lives in Settings, or start the session on a folder of the computer.",
    action: (
      <Button size="sm" onClick={fn()}>
        Try again
      </Button>
    ),
  },
};

/** Something to redo before going on: the warm tone. */
export const Warning: Story = {
  args: {
    tone: "warn",
    icon: "info",
    title: "Changed since the test.",
    children: "Test again to see how it looks.",
    action: (
      <Button size="sm" icon="refresh" onClick={fn()}>
        Test again
      </Button>
    ),
  },
};

/** Two ways out: they stay together, under the words once they don't fit beside them. */
export const TwoActions: Story = {
  name: "Two actions",
  args: {
    icon: "alert",
    title: "Walter's AI account is on hold.",
    action: (
      <span className="ac-acts">
        <Button size="sm" onClick={fn()}>
          Appeal
        </Button>
        <Button size="sm" onClick={fn()}>
          Use another account
        </Button>
      </span>
    ),
  },
};

/** For someone who can't act on it: the words alone. */
export const NoAction: Story = { name: "No action" };

/** The one way out of two this person has (the other is the account owner's): as wide as the notice on a phone. */
export const OneOfTwoActions: Story = {
  name: "One of two actions",
  args: {
    icon: "alert",
    title: "João's AI account is on hold.",
    action: (
      <span className="ac-acts">
        <Button size="sm" onClick={fn()}>
          Use another account
        </Button>
      </span>
    ),
  },
};

/** Two ways out wider than a phone's notice: the second goes under the first, never past the notice's edge. */
export const TwoLongActions: Story = {
  name: "Two long actions",
  args: {
    icon: "alert",
    title: "Claude put walter@example.com on hold.",
    action: (
      <span className="ac-acts">
        <Button size="sm" onClick={fn()}>
          Appeal to the provider
        </Button>
        <Button size="sm" onClick={fn()}>
          Choose another account for Ada
        </Button>
      </span>
    ),
  },
};

/** A pill beside it says the state already: no icon, the action from the words' edge. */
export const NoIcon: Story = {
  name: "No icon",
  args: {
    tone: "warn",
    icon: undefined,
    title: undefined,
    children: "Developer Mode is off on Sam's iPhone 16.",
    action: (
      <Button size="sm" onClick={fn()}>
        Show me how
      </Button>
    ),
  },
};
