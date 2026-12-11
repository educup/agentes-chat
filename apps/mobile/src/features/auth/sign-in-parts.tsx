import { invitationQuery, useApi } from "@agenteschat/client";
import { looksLikePassword } from "@agenteschat/client/lib/text";
import { useQuery } from "@tanstack/react-query";
import { openBrowserAsync } from "expo-web-browser";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, View } from "react-native";
import { AuthLink } from "@/ui/auth/AuthLink";
import { CENTER } from "@/ui/auth/AuthScaffold";
import { Text } from "@/ui/Text";
import { pendingInvite } from "./invite";
import { signInPurpose } from "./links";

/** The e-mail this phone last signed in with: the next sign-in starts with it (kept on signing out). */
export const LAST_EMAIL = "last-email";

/**
 * Where this sign-in leads, in place of the general line: the invitation opened before it (its workspace, by its
 * token), as the web's sign-in says it. Null for none.
 */
export function useSignInPurpose(): string | null {
  const { t } = useTranslation();
  const api = useApi();
  const [waiting] = useState(pendingInvite);
  const invitation = useQuery({ ...invitationQuery(api, waiting?.token ?? ""), enabled: waiting !== null });
  const goal = signInPurpose(invitation.data);
  return goal ? t(goal.key, { org: goal.org }) : null;
}

/** Under a name step's field: a soft line, never a block, when what's typed there looks like a password. */
export function NameHint({ name }: { name: string }) {
  const { t } = useTranslation();
  if (!looksLikePassword(name)) return null;
  return (
    <Text variant="small" tone="muted" accessibilityLiveRegion="polite" style={CENTER}>
      {t("auth.flow.nameLooksLikePassword")}
    </Text>
  );
}

/** A quiet text link under the main answer ("Esqueci a senha"). */
export function Quiet({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <View style={{ alignItems: "center", marginTop: 4 }}>
      <AuthLink label={label} onPress={onPress} />
    </View>
  );
}

/** "Ao continuar, você aceita os Termos e a Política de privacidade." */
export function Terms({ termsUrl, privacyUrl }: { termsUrl: string; privacyUrl: string }) {
  const { t } = useTranslation();
  const link = (label: string, url: string): ReactNode => (
    <Text
      variant="caption"
      tone="muted"
      style={{ textDecorationLine: "underline" }}
      // In a sheet over the app (Safari's view), not out to Safari: the sign-up stays where it was.
      onPress={() => void openBrowserAsync(url).catch(() => Linking.openURL(url))}
    >
      {label}
    </Text>
  );
  return (
    <Text variant="caption" tone="muted" style={{ textAlign: "center" }}>
      {t("auth.termsBefore")}
      {link(t("auth.terms"), termsUrl)}
      {t("auth.termsMiddle")}
      {link(t("auth.privacy"), privacyUrl)}
      {t("auth.termsAfter")}
    </Text>
  );
}
