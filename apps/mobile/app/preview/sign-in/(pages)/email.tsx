import { SignInScreen } from "@/features/auth/SignInScreen";

/** The e-mail, as a screen of its own over the first screen (on the app's first screen it comes in place). */
export default function PreviewSignInEmail() {
  return <SignInScreen start="in" />;
}
