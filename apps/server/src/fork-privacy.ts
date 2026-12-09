import { type Config, loadConfig } from "@agenteschat/config";

/** EducUp's runtime policy, applied before boot constructs any outbound adapters. */
export const FORK_PRIVACY = true;

export function loadServerConfig(env?: Record<string, string | undefined>): Config {
  if (!FORK_PRIVACY) return loadConfig(env);
  return loadConfig({
    ...(env ?? process.env),
    TELEMETRY: "off",
    TELEMETRY_URL: undefined,
    PROBLEM_REPORT_URL: "off",
    ANALYTICS_API_URL: undefined,
    ANALYTICS_API_KEY: undefined,
    ANALYTICS_COOKIE_DOMAIN: undefined,
    ANALYTICS_COOKIE_PREFIX: undefined,
    SENTRY_DSN: undefined,
    SENTRY_WEB_DSN: undefined,
    SENTRY_DESKTOP_DSN: undefined,
    SENTRY_MOBILE_DSN: undefined,
    FEEDBACK_RELAY: "false",
    FEEDBACK_URL: undefined,
  });
}
