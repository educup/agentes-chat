import type { SignInProvider } from "@agenteschat/client";

/**
 * The providers the first screen offers, of the ones this phone signs in with: Apple's and Google's. GitHub's waits
 * for an account that signs in with it, on its own step (`SocialStep`), so the first screen holds three ways in at most.
 */
export const coverProviders = (providers: readonly SignInProvider[]): SignInProvider[] =>
  providers.filter((p) => p !== "github");
