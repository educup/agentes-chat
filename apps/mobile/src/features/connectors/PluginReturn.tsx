import { useFinishXSignIn } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { pluginErrorText } from "@agenteschat/client/lib/plugins";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useColors, useOrgId } from "../shared/hooks";
import { errorHaptic, goBack, successHaptic } from "../shared/parts";
import { isFinishing } from "./logic";

/**
 * X's sign-in for a plugin (ADR 0280) that came back to the app through its link (Android opens the app with it; iOS
 * hands it to the open sheet). When the install's sheet is still finishing it, this screen just steps aside; otherwise
 * (the app was closed meanwhile) it finishes it here with the app's own session and lands on Conectores, where the
 * install goes on in its group. A refusal on X's page comes back too: the server says why the install stopped.
 */
export function PluginSignInReturn() {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const toast = useToast();
  const finish = useFinishXSignIn(orgId);
  const { state, code, error } = useLocalSearchParams<{ state?: string; code?: string; error?: string }>();
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    if (state && isFinishing(state)) return goBack("/connectors");
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({ state, code, error })) if (value) query.set(key, value);
    finish.mutate(`?${query.toString()}`, {
      onSuccess: (install) => {
        const stopped = install.status === "failed" || install.status === "broken";
        if (stopped) errorHaptic();
        else successHaptic();
        toast(
          stopped
            ? { title: pluginErrorText(t, (key) => i18n.exists(key), install), icon: "x" }
            : { title: t("plugins.flow.step.check"), icon: "clock" },
        );
        router.replace("/connectors");
      },
      onError: (failed) => {
        errorHaptic();
        toast({ title: errorText(t, failed, i18n.language), icon: "x" });
        router.replace("/connectors");
      },
    });
  }, [state, code, error, finish, toast, t, i18n]);
  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <ActivityIndicator color={c.muted} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignItems: "center", justifyContent: "center" },
});
