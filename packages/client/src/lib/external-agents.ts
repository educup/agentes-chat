import type { TFunction } from "i18next";
import type { ExternalAgent, ExternalTestWakeResult, ExternalWebhookAuth } from "../api/types";
import { relativeTime } from "./format";
import { webSettingsUrl } from "./server";

/** Mirror of `EXTERNAL_LIMITS` (packages/engine/src/external-agents/manage.ts). */
export const EXTERNAL_WEBHOOK_URL_MAX = 2048;
export const EXTERNAL_WEBHOOK_KEY_MAX = 512;
export const EXTERNAL_HEADER_NAME_MAX = 64;
/** Mirror of `WAKE_BODY_MAX` and `WAKE_BODY_PLACEHOLDERS` (packages/engine/src/external-agents/templates.ts). */
export const EXTERNAL_WAKE_BODY_MAX = 4096;
export const EXTERNAL_WAKE_PLACEHOLDERS = ["agent", "wake_id", "message_id", "snippet", "mcp_url", "instructions"];
export const EXTERNAL_WEBHOOK_AUTHS: readonly ExternalWebhookAuth[] = ["bearer", "hmac", "header"];

/** How its webhook authenticates; an older server's is always `bearer`. */
export const webhookAuthOf = (x: ExternalAgent): ExternalWebhookAuth => x.webhook?.auth ?? "bearer";

/** What a row of an external agent offers (web and phone): a test wake needs somewhere to send it. */
export type ExternalAgentAction = "webhook" | "testWake" | "rotateSecret" | "newToken" | "revoke";

export function externalAgentActions(x: ExternalAgent): ExternalAgentAction[] {
  return [
    "webhook",
    ...(x.webhook || x.subscriptions.length > 0 ? (["testWake"] as const) : []),
    ...(x.webhook && webhookAuthOf(x) === "hmac" ? (["rotateSecret"] as const) : []),
    "newToken",
    ...(x.tokenHint ? (["revoke"] as const) : []),
  ];
}

const deliveryErrors = {
  address_refused: "address",
  body_invalid: "invalidBody",
  body_too_large: "largeBody",
  changed: "changed",
  challenge_failed: "challenge",
  connection_refused: "connection",
  held: "held",
  http_4xx: "httpClient",
  http_5xx: "httpServer",
  network: "network",
  no_secret: "secret",
  rate_limited: "rateLimit",
  timeout: "timeout",
  tls_error: "tls",
} as const;

function deliveryErrorText(t: TFunction, error: string, status: number | null = null): string {
  const httpStatus = /^http_([1-5][0-9]{2})$/.exec(error)?.[1];
  if (httpStatus || (status !== null && (error === "http_4xx" || error === "http_5xx"))) {
    return t("externalAgents.deliveryError.httpStatus", { status: status ?? httpStatus });
  }
  const key = Object.hasOwn(deliveryErrors, error) ? deliveryErrors[error as keyof typeof deliveryErrors] : "unknown";
  return t(`externalAgents.deliveryError.${key}`);
}

/** One line of a test wake's outcome: where it went and how it was taken, never the receiver's answer. */
export function testWakeLine(t: TFunction, r: ExternalTestWakeResult): string {
  const where = t(r.via === "webhook" ? "externalAgents.test.webhook" : "externalAgents.test.event", { host: r.host });
  if (!r.error) return `${where}: ${t("externalAgents.test.ok", { status: r.status ?? "" })}`;
  const why = deliveryErrorText(t, r.error, r.status);
  return `${where}: ${t("externalAgents.test.failed", { why })}`;
}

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
    failing ? t("externalAgents.facts.failing", { why: deliveryErrorText(t, failing) }) : null,
    x.lastSeenAt ? t("externalAgents.facts.seen", { when: when(x.lastSeenAt) }) : null,
    x.lastWakeAt ? t("externalAgents.facts.woken", { when: when(x.lastWakeAt) }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Settings › External agents on the web, where one is made and its webhook set (the phone links there). */
export const externalAgentsSettingsUrl = (serverUrl: string, orgId: string) =>
  webSettingsUrl(serverUrl, orgId, "external");
