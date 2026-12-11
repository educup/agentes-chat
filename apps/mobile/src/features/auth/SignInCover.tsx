import { useAuthConfig } from "@agenteschat/client";
import { Stack } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Sky } from "@/sky/Sky";
import { CENTER } from "@/ui/auth/AuthScaffold";
import { LastUsed, lastSignIn, SocialButtons, useSocialProviders } from "@/ui/auth/SocialButtons";
import { Button } from "@/ui/Button";
import { useHeaderActionOptions } from "@/ui/headerActions";
import { Icon } from "@/ui/Icon";
import { router } from "@/ui/navigation";
import { Text } from "@/ui/Text";
import { useTheme } from "@/ui/theme";
import { Terms, useSignInPurpose } from "./AuthFlow";
import { coverProviders } from "./cover";
import { useServerMenu } from "./ServerMenu";
import { SignInTeam } from "./SignInTeam";

/** The sky's least height under the status bar, on the shortest phone; it takes whatever the screen has beyond that. */
const SKY_MIN = 200;
/** The team's feet over the sky's edge, as on the steps after it. */
const OVERLAP = 8;

/**
 * The first screen signed out: the team standing on a tall sky, what agentes.chat is in two lines, and the ways in
 * under them, a thumb's reach from the bottom: Apple's and Google's (where this phone signs in with them; GitHub waits
 * for an account that uses it, on its own step) and the e-mail, pushed as its own screen. Where the sign-in goes is the
 * bar's button ("Cloud", or a team's own server), its menu the other places. The terms close the screen.
 */
export function SignInCover() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const config = useAuthConfig().data;
  const providers = coverProviders(useSocialProviders());
  const purpose = useSignInPurpose();
  const [last] = useState(lastSignIn);
  const [error, setError] = useState<string | null>(null);
  const server = useServerMenu();
  const bar = useHeaderActionOptions({ right: [server] });
  const options = useMemo(() => ({ ...bar, title: "" }), [bar]);
  const social = providers.length > 0;
  const termsUrl = config?.termsUrl;
  const privacyUrl = config?.privacyUrl;
  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      <Stack.Screen options={options} />
      <View
        style={[styles.sky, { minHeight: insets.top + SKY_MIN }]}
        accessibilityLabel={t("mobile.auth.skyLabel")}
        accessibilityRole="image"
      >
        <Sky color="sky" depth={0.9} fade={0.55} style={StyleSheet.absoluteFill} />
        <View style={styles.ground}>
          <SignInTeam cover />
        </View>
      </View>
      <View style={[styles.body, { paddingBottom: insets.bottom + 16 }]}>
        <Text variant="display" accessibilityRole="header" style={CENTER}>
          {t("mobile.auth.cover.title")}
        </Text>
        <Text variant="subhead" tone="muted" style={[CENTER, styles.lead]}>
          {purpose ?? t("mobile.auth.cover.lead")}
        </Text>
        <View style={styles.ways}>
          {error ? (
            <Text variant="small" tone="danger" accessibilityLiveRegion="polite" style={CENTER}>
              {error}
            </Text>
          ) : null}
          {social ? <SocialButtons providers={providers} stacked onError={(message) => setError(message)} /> : null}
          <LastUsed on={last === "email"}>
            <Button
              // Alone (a phone with no provider to sign in with), the e-mail is the screen's one action.
              variant={social ? "secondary" : "primary"}
              wide
              leading={(color) => <Icon name="mail" size={18} color={color} />}
              label={t("mobile.auth.cover.email")}
              onPress={() => {
                setError(null);
                router.push("/sign-in/email");
              }}
            />
          </LastUsed>
        </View>
        {termsUrl && privacyUrl ? (
          <View style={styles.terms}>
            <Terms termsUrl={termsUrl} privacyUrl={privacyUrl} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  sky: { flexGrow: 1, flexShrink: 1, zIndex: 1 },
  ground: { flex: 1, alignItems: "center", justifyContent: "flex-end", marginBottom: -OVERLAP },
  body: { paddingHorizontal: 16, paddingTop: OVERLAP + 16 },
  lead: { marginTop: 8 },
  ways: { marginTop: 32, gap: 8 },
  terms: { marginTop: 16 },
});
