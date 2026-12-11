import { EmailCodeStep } from "@/features/auth/SignInSteps";

/** The code emailed to an account with no password, typed on its own screen. */
export default function SignInEmailCode() {
  return <EmailCodeStep />;
}
