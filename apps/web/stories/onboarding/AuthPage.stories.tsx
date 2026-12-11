import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { screen } from "../app";
import { press } from "../plays";
import { continueWith } from "./plays";
import { HAS_PASSWORD, HAS_SOCIAL, INVITED, NEW_EMAIL, out, SIGN_UP_CLOSED } from "./setup";

const meta = {
  title: "Web/Onboarding/Sign in and sign up",
  parameters: {
    covers: {
      route: "/login",
      files: ["components/AuthLayout.tsx", "components/SocialButtons.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const BOTH = { socialProviders: { google: true, github: true } };
const page = () => within(document.body);

/** /login: the email first, then the server says how that address signs in. */
export const SignIn: StoryObj = screen("/login", { state: out(HAS_PASSWORD, BOTH) });

/** /signup: the same flow worded for someone new. */
export const SignUp: StoryObj = {
  ...screen("/signup", { state: out(NEW_EMAIL, BOTH) }),
  parameters: { layout: "fullscreen", covers: { route: "/signup" } },
};

export const EmailOnlyNoSocial: StoryObj = screen("/login", {
  state: out(HAS_PASSWORD, { socialProviders: { google: false, github: false } }),
});

export const PasswordStep: StoryObj = screen("/login", {
  state: out(HAS_PASSWORD, BOTH),
  play: () => continueWith("walter@example.com", "Good to see you again."),
});

export const ForgotPassword: StoryObj = screen("/login", {
  state: out(HAS_PASSWORD, { ...BOTH, passwordReset: true }),
  play: async () => {
    await continueWith("walter@example.com", "Good to see you again.");
    await press("Forgot my password");
    await expect(await page().findByRole("heading", { name: /link to create a new password/ })).toBeVisible();
  },
});

export const ResetLinkSent: StoryObj = screen("/login", {
  state: out(HAS_PASSWORD, { ...BOTH, passwordReset: true }),
  play: async () => {
    await continueWith("walter@example.com", "Good to see you again.");
    await press("Forgot my password");
    await press("Send link");
    await expect(await page().findByRole("heading", { name: /I sent the link/ }, { timeout: 5000 })).toBeVisible();
  },
});

export const SocialOnlyAccount: StoryObj = screen("/login", {
  state: out(HAS_SOCIAL, BOTH),
  play: () => continueWith("walter@example.com", "You sign in with GitHub."),
});

export const NewEmailAsksName: StoryObj = screen("/login", {
  state: out(NEW_EMAIL, BOTH),
  play: () => continueWith("ana@example.com", "Nice to meet you. This email is new here."),
});

export const NewAccountPassword: StoryObj = screen("/signup", {
  state: out(NEW_EMAIL, BOTH),
  play: async () => {
    await continueWith("ana@example.com", "Nice to meet you. This email is new here.");
    await userEvent.type(await page().findByLabelText("Your name"), "João");
    await userEvent.click(page().getByRole("button", { name: "Continue" }));
    await expect(await page().findByRole("heading", { name: /Now a password/ }, { timeout: 5000 })).toBeVisible();
  },
});

export const SignUpClosed: StoryObj = screen("/login", {
  state: out(SIGN_UP_CLOSED, { ...BOTH, signupOpen: false }),
  play: () => continueWith("stranger@example.com", "This email has no account yet."),
});

export const EarlyAccessExpired: StoryObj = screen("/signup", {
  state: out({ account: false, password: false, providers: [], canSignUp: false, accessExpired: true }, BOTH),
  play: () => continueWith("ana@example.com", "This invitation expired."),
});

/** Where a refused provider sign-in comes back to. */
export const ProviderRefused: StoryObj = screen("/login?error=account_already_linked_to_different_user", {
  state: out(HAS_PASSWORD, BOTH),
});

/** Cancelled at the provider by the person: the sign-in as it was, with no alert. */
export const ProviderCancelled: StoryObj = screen("/login?error=access_denied", { state: out(HAS_PASSWORD, BOTH) });

/** Another account beside the one signed in: "Add account". */
export const AddAccount: StoryObj = screen("/login?add=1", {
  state: { authConfig: BOTH, signInOptions: HAS_PASSWORD },
});

/** Sent here to sign in to an invitation: the page names the workspace. */
export const ToJoinAWorkspace: StoryObj = screen("/login?redirect=%2Finvite%2Finv&email=rafael%40example.com", {
  state: { ...out(HAS_PASSWORD, BOTH), previews: { inv: INVITED } },
});

/** A very long address in the field and a long name in the next step. */
export const LongAddress: StoryObj = {
  ...screen("/login", {
    state: out(HAS_PASSWORD, BOTH),
    // Finds no English words: the story's German picture runs it too.
    play: async () => {
      await continueWith(
        `${"a-very-long-mailbox-name-".repeat(5)}@a-subdomain.of-a-very-long-company-name.example.com`,
      );
      await waitFor(() => expect(document.querySelector('input[type="password"]')).not.toBeNull(), { timeout: 5000 });
    },
  }),
  tags: ["long-text"],
};

export const Terms: StoryObj = screen("/login", {
  state: out(HAS_PASSWORD, {
    ...BOTH,
    termsUrl: "https://example.com/terms",
    privacyUrl: "https://example.com/privacy",
  }),
});
