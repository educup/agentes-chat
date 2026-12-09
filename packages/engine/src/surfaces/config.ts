/**
 * The outside chat surface this server bridges to (ADR 0187), set once at boot from `SURFACE_*`.
 * Process-wide like the operator events switch: null means the bridge is off and nothing about it shows.
 */

/** Versioned because the service that calls it deploys apart from this server. */
export const SURFACE_PREFIX = "/api/surface/v1";

/**
 * What a linked person sends on the surface to see their workspaces and move to another. The service owns it and
 * answers it without the model (bridge `GET /senders/{externalId}/workspaces`, `PUT /links/{linkId}/workspace`); core
 * only tells the assistant its name, so it can point the person to it.
 */
export const SURFACE_SWITCH_COMMAND = "/workspaces";

/**
 * The right hand's tool that sends a link to a page of ours with its reply (`surfaces/views.ts`). Named here, where
 * nothing is imported, for the turn's instruction.
 */
export const SEND_VIEW_LINK_TOOL = "send_view_link";

/** The right hand's tool that undoes what it just did at once for the person on the surface (`surfaces/setup-words.ts`). */
export const SURFACE_UNDO_TOOL = "undo_last_change";

/**
 * The `workspace.changed` receipts (`params.action`) of what a surface turn made at once through a card's own flow:
 * a new agent from its proposal, and a team from its card (`after.messageId`). Only undone (`workspace-actions.ts`).
 */
export const CREATED_AGENT_ACTION = "create_agent";
export const CREATED_TEAM_ACTION = "create_team";

export interface SurfaceConfig {
  /** The lower-cased name: what rows and `meta.via` store. */
  id: string;
  name: string;
  /** Holds `{text}` once. */
  openUrl: string;
  /** Lower-cased emails that may link while the operator tries it; null: everyone. */
  only: string[] | null;
}

let current: SurfaceConfig | null = null;

export function setSurface(config: SurfaceConfig | null): void {
  current = config;
}

export function surfaceOn(): SurfaceConfig | null {
  return current;
}

export function surfaceAllowed(email: string): boolean {
  if (!current) return false;
  return current.only === null || current.only.includes(email.toLowerCase());
}

/** The surface from the server's config, or null without its token. */
export function surfaceFromConfig(config: {
  SURFACE_BRIDGE_TOKEN?: string;
  SURFACE_NAME?: string;
  SURFACE_OPEN_URL?: string;
  SURFACE_ONLY?: string[];
}): SurfaceConfig | null {
  if (!config.SURFACE_BRIDGE_TOKEN || !config.SURFACE_NAME || !config.SURFACE_OPEN_URL) return null;
  return {
    id: config.SURFACE_NAME.toLowerCase(),
    name: config.SURFACE_NAME,
    openUrl: config.SURFACE_OPEN_URL,
    only: config.SURFACE_ONLY?.length ? config.SURFACE_ONLY : null,
  };
}
