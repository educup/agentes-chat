import { instanceQuery, useApi } from "@agenteschat/client";
import { CLOUD_SERVER, serverHost } from "@agenteschat/client/lib/server";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { accountLabel, setServer, useServer, useServerToReturn } from "@/lib/server";
import { AuthLink } from "./AuthLink";

/** Whether the phone's server now is the Cloud: what the server says, its host until it answered. */
export function useOnCloud(): boolean {
  const server = useServer();
  const cloud = useQuery(instanceQuery(useApi())).data?.cloud;
  return cloud ?? serverHost(server) === serverHost(CLOUD_SERVER);
}

/**
 * Signed in on another server (this one added from Workspaces): "Voltar para …" under the sign-in goes back to it,
 * still signed in there. Where this sign-in goes is the bar's button (`ServerMenu.tsx`).
 */
export function ReturnToServer() {
  const { t } = useTranslation();
  const back = useServerToReturn();
  if (!back) return null;
  return (
    <AuthLink
      label={t("mobile.auth.server.backTo", { host: accountLabel(back) ?? serverHost(back) })}
      onPress={() => void setServer(back)}
    />
  );
}
