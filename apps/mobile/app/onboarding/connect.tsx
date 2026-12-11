import { useLocalSearchParams } from "expo-router";
import type { ConnectFormParams } from "@/features/connectors/ConnectForm";
import { FirstRunConnectForm } from "@/features/onboarding/OnboardingFlow";

/**
 * What connecting an app in the first run can't assume (a key, a server's question), pushed over its step: `org` the
 * workspace being set up, `agent` the one it connects for, the rest as the connectors' form.
 */
export default function FirstRunConnectRoute() {
  const params = useLocalSearchParams<Record<keyof ConnectFormParams | "org" | "agent", string>>();
  return <FirstRunConnectForm params={params} />;
}
