import { useLocalSearchParams } from "expo-router";
import { AuthFlow } from "@/features/auth/AuthFlow";
import { SignInCover } from "@/features/auth/SignInCover";

/**
 * Sign in: the first screen (the team, Apple's and Google's ways in and the e-mail's), or, come with an e-mail (an
 * invitation's link, "Already have an account? Sign in", a request that ended), that e-mail's step at once, straight
 * to the password.
 */
export default function SignIn() {
  const params = useLocalSearchParams<{ email?: string }>();
  if (typeof params.email === "string") return <AuthFlow start="in" email={params.email} />;
  return <SignInCover />;
}
