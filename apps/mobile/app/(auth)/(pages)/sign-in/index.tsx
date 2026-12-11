import { useLocalSearchParams } from "expo-router";
import { SignInScreen } from "@/features/auth/SignInScreen";

/**
 * Sign in: the first screen (the team, Criar conta, the e-mail and the providers' marks), the e-mail, the password and
 * the name on one screen. Come with an e-mail (an invitation's link, "Already have an account? Sign in", a request that
 * ended), it opens on that e-mail, looked up at once, straight to the password.
 */
export default function SignIn() {
  const params = useLocalSearchParams<{ email?: string }>();
  if (typeof params.email === "string") return <SignInScreen start="in" email={params.email} />;
  return <SignInScreen />;
}
