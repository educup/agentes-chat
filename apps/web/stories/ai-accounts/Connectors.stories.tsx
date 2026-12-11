import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";
import { keyFocus, onPage } from "../plays";

const meta = {
  title: "Web/AI accounts/Connectors",
  parameters: {
    covers: {
      route: "/org/$orgId/connectors",
      files: [
        "components/ConnectorStore.tsx",
        "components/ConnectorCatalog.tsx",
        "components/Connectors.tsx",
        "components/ConnectFlow.tsx",
        "components/ConnectorDialog.tsx",
        "components/ConnectedRow.tsx",
        "components/ReconnectPill.tsx",
        "pages/settings-sections.ts",
      ],
    },
  },
} satisfies Meta;
export default meta;

const STORE = `/org/${ORG_ID}/connectors`;
const SETTINGS = `/org/${ORG_ID}/settings/connectors`;

/** The seeded GitHub connection's dialog, over Settings' list. */
const GITHUB = `${SETTINGS}?service=on:conn-gh`;

/** The store: featured services, the categories, what is already connected. */
export const Store: StoryObj = screen(STORE, {});

/** A category reached by Tab: its ring whole inside the strip, which scrolls sideways and clips what it holds. */
export const StoreCategoryFocused: StoryObj = screen(STORE, {
  play: async () => {
    await keyFocus(await onPage(".store-cats button"));
  },
});

/** A connected service's dialog: its account, who uses it, what agents can do with it, its routine. */
export const ServicePage: StoryObj = screen(GITHUB, {});

/** A connected service as the store shows it. */
export const StoreServiceConnected: StoryObj = screen(`${STORE}?service=github`, {});

/** A service not connected yet: its page offers the connect button. */
export const ServicePageNotConnected: StoryObj = screen(`${STORE}?service=sentry`, {});

/** A connection whose sign-in ended: it asks to be reconnected. */
export const NeedsReconnect: StoryObj = screen(GITHUB, {
  state: (s: FakeState) => {
    const github = s.connections[0];
    if (github) github.status = "needs_reconnect";
    return s;
  },
});

/** A connection with a name that does not fit. */
export const LongName: StoryObj = {
  ...screen(SETTINGS, {
    state: (s) => {
      const github = s.connections[0];
      if (github)
        github.label = "Engineering repositories for the whole company, including every archived and forked project";
      return s;
    },
  }),
  tags: ["long-text"],
};

/** Settings, Connectors, with nothing connected. */
export const SettingsEmpty: StoryObj = screen(SETTINGS, {
  state: (s) => {
    s.connections = [];
    s.scopes = {};
    return s;
  },
});

const openMenu = async () => {
  const page = within(document.body);
  await userEvent.click(await page.findByRole("button", { name: "More for GitHub" }, { timeout: 5000 }));
  return page.findByRole("menu", {}, { timeout: 5000 });
};

/** A connection's menu, open. */
export const ConnectionMenu: StoryObj = screen(GITHUB, {
  play: async () => {
    await openMenu();
  },
});

/** Renaming a connection. */
export const Rename: StoryObj = screen(GITHUB, {
  play: async () => {
    await userEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Rename" }));
    await expect(await within(document.body).findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** Disconnecting a connection asks first: the faces of the agents that lose it, then the sentence naming them. */
export const Disconnect: StoryObj = screen(GITHUB, {
  play: async () => {
    await userEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Disconnect" }));
    await expect(
      await within(document.body).findByRole("dialog", { name: "Disconnect GitHub?" }, { timeout: 5000 }),
    ).toBeVisible();
  },
});

/** A row of the connection's dialog, opened: its own page in the dialog. */
const openRow = (name: RegExp) => async () => {
  const page = within(document.body);
  await userEvent.click(await page.findByRole("button", { name }, { timeout: 5000 }));
  await page.findByRole("button", { name: "Back" }, { timeout: 5000 });
};

/** "Who uses it": a check per agent, and all of them at once. */
export const WhoUsesIt: StoryObj = screen(GITHUB, { play: openRow(/^Who uses it/) });

/** "What they can do": the tools by the level they work at, each group with its count. */
export const WhatTheyCanDo: StoryObj = screen(GITHUB, { play: openRow(/^What they can do/) });

/** Connecting a server by its address: the address, with the advanced settings under their button. */
export const ConnectByAddress: StoryObj = screen(STORE, {
  play: async () => {
    const page = within(document.body);
    await userEvent.click(await page.findByRole("button", { name: "Connect by address" }, { timeout: 5000 }));
    await page.findByRole("dialog", { name: /Connect by address/ }, { timeout: 5000 });
  },
});

/** The same, its advanced settings open: name, for whom, how to sign in, request headers. */
export const ConnectByAddressAdvanced: StoryObj = screen(STORE, {
  play: async () => {
    const page = within(document.body);
    await userEvent.click(await page.findByRole("button", { name: "Connect by address" }, { timeout: 5000 }));
    await userEvent.click(await page.findByRole("button", { name: "Advanced settings" }, { timeout: 5000 }));
    await page.findByRole("button", { name: "Hide advanced settings" }, { timeout: 5000 });
  },
});
