import { newReportId } from "@agenteschat/adapters/error-reports";
import type { ErrorReportsConfig } from "@agenteschat/client";
import { noAnswer } from "@agenteschat/client/lib/errors";
import { FORK_PRIVACY } from "@agenteschat/client/lib/fork-privacy";
import { isNotFound, isRedirect } from "@tanstack/react-router";
import { buildNumber, loadedBuild, reloadingForNewVersion } from "./app-version";
import { desktopVersion } from "./desktop";

/** Who and where, for the reports from now on: internal ids and the route's pattern (`/org/$orgId/c/$channelId`). */
export interface ErrorScope {
  route?: string;
  orgId?: string;
  userId?: string;
}

/** The reporting SDK once loaded (`error-sdk.ts`). */
export interface ErrorSdk {
  capture(error: unknown, eventId: string): void;
  scope(scope: ErrorScope): void;
}

export { shortErrorId } from "@agenteschat/adapters/error-reports";

/** Where the app's own files are served: `/assets/` on the page's origin. */
export const appFiles = () => `${location.origin}/assets/`;

/**
 * Whether a report's stack runs only through code this app doesn't serve: it has frames, and none in the app's own
 * files (`/assets/` on the page's origin). A browser extension's scripts run in the page and fail into its handlers
 * too, and so do the ones an extension injects into it, whose frames name the page's own address (`/org/…/drive`). A
 * report with no stack (a rejection with a string) still goes. Frames in `sdk`, the reporting SDK's own file, say
 * nothing either way: once started, the SDK runs every callback given to a timer or a listener through a wrapper of
 * its own, whose frame it drops only by a name the build minifies.
 */
export function foreignStack(
  event: { exception?: { values?: { stacktrace?: { frames?: { filename?: string }[] } }[] } },
  sdk?: string,
): boolean {
  const own = appFiles();
  const files = (event.exception?.values ?? []).flatMap((value) =>
    (value.stacktrace?.frames ?? []).flatMap(({ filename }) =>
      filename && filename !== "<anonymous>" && filename !== "[native code]" && filename !== sdk ? [filename] : [],
    ),
  );
  return files.length > 0 && !files.some((file) => file.startsWith(own));
}

/** Errors kept while the server hasn't said yet where reports go, at most. */
const MAX_WAITING = 20;

let sdk: ErrorSdk | null = null;
let off = false;
let waiting: { error: unknown; id: string }[] = [];
let scope: ErrorScope = {};
let release: string | null = null;
const sent = new WeakMap<object, string>();
/** Reports the SDK took past its own dedupe, by id: a code support can find. */
const taken = new Set<string>();
const listeners = new Set<() => void>();

function markTaken(id: string) {
  taken.add(id);
  for (const listener of listeners) listener();
}

/** Whether the report `id` is on its way: the error screen gives its code only then. */
export const reportTaken = (id: string | undefined) => id !== undefined && taken.has(id);

/** `listener` hears each report taken (`useSyncExternalStore`). */
export function onReportTaken(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Reports an error the app caught (ADR 0104), once however often it is reported. Returns the report's id, or
 * undefined when this server takes no reports. The router's not-found and redirects are no errors, and neither is a
 * request that got no answer (the network, a restart: nothing to fix) or a page's file from before a deploy while the
 * app reloads into the new version.
 */
export function reportError(error: unknown): string | undefined {
  if (off || reloadingForNewVersion() || noAnswer(error) || isNotFound(error) || isRedirect(error)) return undefined;
  const key = typeof error === "object" && error !== null ? error : null;
  const known = key && sent.get(key);
  if (known) return known;
  const id = newReportId();
  if (key) sent.set(key, id);
  if (sdk) sdk.capture(error, id);
  else if (waiting.length < MAX_WAITING) waiting.push({ error, id });
  return id;
}

/** The server's release the reports go under (`2026.11.28.3`), once it said where they go; null before or without. */
export const reportRelease = () => release;

/**
 * What the error screen says this app is: the desktop app's version, then the server's release and this page's build
 * ("1.4.0 · 2026.11.28.3 (20261128.2221)"). Empty in a dev server with no reports.
 */
export function appVersionText(): string {
  const build = loadedBuild();
  const page = [release, build && `(${buildNumber(build)})`].filter(Boolean).join(" ");
  return [desktopVersion(), page].filter(Boolean).join(" · ");
}

export function setErrorScope(next: ErrorScope) {
  scope = next;
  sdk?.scope(next);
}

const early = (event: ErrorEvent | PromiseRejectionEvent) =>
  void reportError("reason" in event ? event.reason : (event.error ?? event.message));

/** The page's own errors until the SDK's handlers take over (or none will): they wait for the first report. */
export function catchEarlyErrors() {
  window.addEventListener("error", early);
  window.addEventListener("unhandledrejection", early);
}

/**
 * Reports go where this server says (`auth-config`'s `errorReports`), with the SDK loaded only then; null: nowhere,
 * and the errors kept so far are dropped.
 */
export async function startErrorReports(config: ErrorReportsConfig | null, load = () => import("./error-sdk")) {
  if (FORK_PRIVACY) config = null;
  sdk = null;
  off = !config;
  release = config?.release || null;
  try {
    if (config) sdk = (await load()).startSdk(config, markTaken);
  } catch {
    off = true;
  }
  window.removeEventListener("error", early);
  window.removeEventListener("unhandledrejection", early);
  const kept = waiting;
  waiting = [];
  if (!sdk) return;
  sdk.scope(scope);
  for (const { error, id } of kept) sdk.capture(error, id);
}
