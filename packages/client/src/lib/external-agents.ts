import type { TFunction } from "i18next";
import type { ExternalAgent } from "../api/types";
import { relativeTime } from "./format";
import { webSettingsUrl } from "./server";

/** Mirror of `EXTERNAL_LIMITS` (packages/engine/src/external-agents/manage.ts). */
export const EXTERNAL_WEBHOOK_URL_MAX = 2048;
export const EXTERNAL_WEBHOOK_KEY_MAX = 512;

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** How an external agent's wakes reach it now: instantly (an event subscription or a webhook), or not at all. */
export type ExternalReach = "instant" | "failing" | "none";

export function externalReach(x: ExternalAgent): ExternalReach {
  const live = x.subscriptions.filter((s) => s.active && s.verified);
  const ok = live.some((s) => !s.lastError) || (x.webhook !== null && !x.webhook.lastError);
  if (ok) return "instant";
  if (live.length > 0 || x.webhook) return "failing";
  return "none";
}

/** Its line under its name: how it connects, how it is woken, when it was last seen and woken. */
export function externalAgentFacts(t: TFunction, locale: string, x: ExternalAgent, now = new Date()) {
  const when = (at: string) => relativeTime(t, locale, at, now);
  const failing = x.subscriptions.find((s) => s.lastError)?.lastError ?? x.webhook?.lastError ?? null;
  return [
    x.connections.length > 0
      ? t("externalAgents.facts.connected", { names: [...new Set(x.connections.map((c) => c.name))].join(", ") })
      : x.tokenHint
        ? t("externalAgents.facts.token", { hint: x.tokenHint })
        : t("externalAgents.facts.notConnected"),
    t(`externalAgents.reach.${externalReach(x)}`),
    x.subscriptions.length > 0
      ? t("externalAgents.facts.events", { hosts: [...new Set(x.subscriptions.map((s) => s.host))].join(", ") })
      : null,
    x.webhook ? t("externalAgents.facts.webhook", { host: hostOf(x.webhook.url) }) : null,
    failing ? t("externalAgents.facts.failing", { why: failing }) : null,
    x.lastSeenAt ? t("externalAgents.facts.seen", { when: when(x.lastSeenAt) }) : null,
    x.lastWakeAt ? t("externalAgents.facts.woken", { when: when(x.lastWakeAt) }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Settings › External agents on the web, where one is made and its webhook set (the phone links there). */
export const externalAgentsSettingsUrl = (serverUrl: string, orgId: string) =>
  webSettingsUrl(serverUrl, orgId, "external");
