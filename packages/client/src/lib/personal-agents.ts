import type { TFunction } from "i18next";
import type { AppNotification } from "../api/types";

/*
 * Personal agents in the apps (ADR 0283): the words of their notices. Their label is `agentDisplayName`
 * (`audience.ts`), and how a message names one is `mentionTarget` (`directory.ts`).
 */

/**
 * The line of a `personal_agent` row (ADR 0283): what happened to the person's own personal agent ("Your Dot is now
 * @dot-2: the workspace has an @dot", "An admin paused your Dot"). Null for any other row.
 */
export function personalAgentNoticeLine(t: TFunction, n: Pick<AppNotification, "kind" | "latest" | "source">) {
  if (n.kind !== "personal_agent") return null;
  const name = n.source.label ?? "";
  switch (n.latest.reason) {
    case "handle_ceded":
      return t("notifications.personalAgent.handleCeded", {
        name,
        handle: n.latest.title ?? "",
        old: n.latest.detail ?? "",
      });
    case "held":
      return t("notifications.personalAgent.held", { name });
    case "released":
      return t("notifications.personalAgent.released", { name });
    default:
      return t("notifications.personalAgent.deleted", { name });
  }
}
