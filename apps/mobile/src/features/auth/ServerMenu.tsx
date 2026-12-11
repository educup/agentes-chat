import { CLOUD_SERVER, serverHost } from "@agenteschat/client/lib/server";
import { useTranslation } from "react-i18next";
import { accountLabel, setServer, useServer, useServerToReturn } from "@/lib/server";
import { useOnCloud } from "@/ui/auth/ServerLine";
import type { HeaderAction, HeaderMenuItem } from "@/ui/headerActions";
import { router } from "@/ui/navigation";

/**
 * Where the sign-in goes, as the first screen's bar button: "Cloud", or the host of the team's own server, its menu
 * the other places (the system's menu on iOS, Material 3's on Android). The Cloud, checked where it is; "My server…",
 * which opens the address screen (it also scans); the QR code a team's computer shows; signed in on another server
 * already, the way back to it; and, apart, how to have a server of one's own ("Onde fica o seu workspace?" open on
 * that part).
 */
export function useServerMenu(): HeaderAction {
  const { t } = useTranslation();
  const server = useServer();
  const onCloud = useOnCloud();
  const back = useServerToReturn();
  const host = serverHost(server);
  const menu: HeaderMenuItem[] = [
    {
      label: t("mobile.auth.server.menuCloudRow"),
      icon: "cloud",
      sf: "cloud",
      checked: onCloud,
      onPress: () => {
        if (!onCloud) void setServer(CLOUD_SERVER);
      },
    },
    {
      label: onCloud ? t("mobile.auth.server.menuOwn") : host,
      sub: onCloud ? t("mobile.auth.server.menuOwnSub") : undefined,
      icon: "server",
      sf: "server.rack",
      checked: !onCloud,
      onPress: () => router.push("/server"),
    },
    {
      label: t("mobile.auth.server.scan"),
      icon: "camera",
      sf: "qrcode.viewfinder",
      onPress: () => router.push("/scan"),
    },
    ...(back
      ? [
          {
            label: t("mobile.auth.server.backTo", { host: accountLabel(back) ?? serverHost(back) }),
            icon: "back" as const,
            sf: "arrow.uturn.backward" as const,
            onPress: () => void setServer(back),
          },
        ]
      : []),
    {
      label: t("mobile.auth.server.menuGet"),
      sub: t("mobile.auth.server.menuGetSub"),
      icon: "help",
      sf: "questionmark.circle",
      section: "get",
      onPress: () => router.push({ pathname: "/where", params: { get: "1" } }),
    },
  ];
  // The places before "get" are one section of their own, so the system draws its line between the two.
  for (const item of menu) item.section ??= "where";
  return {
    icon: onCloud ? "cloud" : "server",
    sf: onCloud ? "cloud" : "server.rack",
    label: onCloud ? t("mobile.auth.server.menuCloud") : host,
    accessibilityLabel: onCloud ? t("mobile.auth.server.footCloud") : t("mobile.auth.server.footOn", { host }),
    text: true,
    menu,
    menuTitle: t("mobile.auth.server.menuTitle"),
    onPress: () => undefined,
  };
}
