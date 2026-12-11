import { earlyAccessToken } from "@agenteschat/client/lib/guards";
import { useLocalSearchParams } from "expo-router";
import { SignInScreen } from "@/features/auth/SignInScreen";

/** Criar conta: the sign-in's screen on its e-mail, with a welcome for new people. `access`: an early-access link's token. */
export default function SignUp() {
  const params = useLocalSearchParams<{ email?: string; access?: string }>();
  return (
    <SignInScreen
      start="up"
      email={typeof params.email === "string" ? params.email : undefined}
      access={earlyAccessToken(params.access)}
    />
  );
}
