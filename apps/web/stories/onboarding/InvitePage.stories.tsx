import type { InvitationPreview } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";
import { INVITED, LINK, out } from "./setup";

const meta = {
  title: "Web/Onboarding/Invitation page",
  parameters: {
    covers: {
      route: "/invite/$token",
      files: ["pages/InvitePage.tsx", "components/AuthLayout.tsx", "components/AgentAvatar.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const page = () => within(document.body);
const GOOD = { socialProviders: { google: true, github: true } };

/** An invitation page for a person with no session. */
const signedOut = (preview: Partial<InvitationPreview>, extra: Partial<FakeState> = {}, path = "/invite/inv") =>
  screen(path, { state: { ...out(undefined, GOOD), previews: { inv: { ...INVITED, ...preview } }, ...extra } });

/** The same page for Walter, who is signed in. `asInvitee`: the invitation is for his own address. */
const signedIn = (preview: Partial<InvitationPreview>, asInvitee: boolean) =>
  screen("/invite/inv", {
    state: (s) => {
      if (s.me) s.me.user.email = "walter@example.com";
      s.previews = { inv: { ...INVITED, ...(asInvitee ? { email: "walter@example.com" } : {}), ...preview } };
      return s;
    },
  });

/** A token the server no longer opens, and what it says happened to it. */
const dead = (states: FakeState["invitationStates"]) =>
  screen("/invite/inv", { state: { ...out(undefined, GOOD), ...(states ? { invitationStates: states } : {}) } });

export const EmailInvitationNewAccount: StoryObj = signedOut({});
export const EmailInvitationExistingAccount: StoryObj = signedOut({
  account: { exists: true, password: true, providers: [] },
});
export const EmailInvitationSocialAccount: StoryObj = signedOut({
  account: { exists: true, password: false, providers: ["github"] },
});
export const WithRolesAndYourAgents: StoryObj = signedOut({
  roles: [
    { name: "Support", color: "teal", icon: "headset" },
    { name: "Finance", color: "amber", icon: "coins" },
  ],
  yours: 1,
  moreAgents: 2,
});
export const NoAgentsYet: StoryObj = signedOut({ agents: [], invitedBy: null });
export const PersonalWorkspace: StoryObj = signedOut({ mode: "personal", orgName: "João's space" });
export const SeatsFull: StoryObj = signedOut({ full: true });
export const Closed: StoryObj = signedOut({ closed: true });

/** The person's own address, already signed in: one button to join. */
export const SignedInAsInvitee: StoryObj = signedIn({}, true);
export const SignedInWithAnotherAccount: StoryObj = signedIn({}, false);
/** The invited address that does not fit a line wraps whole on its button. */
export const AnotherAccountLongAddress: StoryObj = {
  ...signedIn({ email: "maria.fernanda.albuquerque.de.oliveira.santos.figueiredo@example.com" }, false),
  tags: ["long-text", "narrow"],
};

export const Expired: StoryObj = dead({
  inv: { state: "expired", orgName: "Acme", invitedBy: "João", at: "2026-10-10T12:00:00.000Z" },
});
export const AlreadyAccepted: StoryObj = dead({
  inv: { state: "accepted", orgId: ORG_ID, orgName: "Acme", at: "2026-10-10T12:00:00.000Z" },
});
export const Gone: StoryObj = dead(undefined);
export const FailedToLoad: StoryObj = signedOut({}, { previewFails: [new Error("network down")] });

/** A workspace's invitation link, asking to join. */
export const LinkAskToJoin: StoryObj = signedOut({ ...LINK, agents: INVITED.agents, moreAgents: 3 }, {});
export const LinkEmailStepTyped: StoryObj = screen("/invite/inv", {
  state: { ...out(undefined, GOOD), previews: { inv: { ...LINK, invitedBy: "João", agents: INVITED.agents } } },
  play: async () => {
    const field = await page().findByLabelText("Your email", {}, { timeout: 5000 });
    await userEvent.type(field, "rafael@example.com");
    await expect(field).toHaveValue("rafael@example.com");
  },
});
export const LinkClosed: StoryObj = signedOut({ ...LINK, closed: true });
export const LinkFull: StoryObj = signedOut({ ...LINK, full: true });
export const LinkSignedInNotYetAsked: StoryObj = signedIn(
  { ...LINK, you: { member: false, email: "walter@example.com", request: null } },
  false,
);
export const LinkRequestPending: StoryObj = signedIn(
  { ...LINK, you: { member: false, email: "walter@example.com", request: { status: "pending", reason: null } } },
  false,
);
export const LinkRequestDenied: StoryObj = signedIn(
  {
    ...LINK,
    you: {
      member: false,
      email: "walter@example.com",
      request: { status: "denied", reason: "Not a good fit right now." },
    },
  },
  false,
);

/** A workspace name, inviter, roles and an address that do not fit a line. */
export const WorstCase: StoryObj = {
  ...signedOut({
    orgName: "Cooperative of Agricultural Producers of the Upper River Valley and Surrounding Districts",
    email: "maria.fernanda.albuquerque.de.oliveira.santos.figueiredo@example.com",
    invitedBy: "Bartholomew Quillfeather-Ravensworth of Lower Ambledown",
    roles: [{ name: "Customer service coordination, southern region", color: "teal", icon: "headset" }],
  }),
  tags: ["long-text"],
};
