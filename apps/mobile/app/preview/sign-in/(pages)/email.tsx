import { AuthFlow } from "@/features/auth/AuthFlow";

/** The e-mail's step, pushed over the first screen as "Continue with e-mail" pushes it. */
export default function PreviewSignInEmail() {
  return <AuthFlow start="in" pushed />;
}
