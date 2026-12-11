import { AuthFlow } from "@/features/auth/AuthFlow";

/** "Continue with e-mail", pushed over the first screen: the e-mail, then the one step the server says it needs. */
export default function SignInEmail() {
  return <AuthFlow start="in" pushed />;
}
