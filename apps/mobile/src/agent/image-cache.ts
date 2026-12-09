import { parseAgentImageAddress } from "@agenteschat/tokens/look";

/**
 * The phone keeps agents' own images (ADR 0282) in memory only, keyed to the session that loaded them: another
 * account signed in on the phone never gets the bytes this one was served. The key holds a digest of the session's
 * cookie, never the cookie.
 */
export function agentImageCacheKey(uri: string, cookie: string): string {
  let h = 2166136261;
  for (const ch of cookie) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
  return `${uri}#${h.toString(36)}`;
}

/**
 * Whether the image may show for who is signed in: an address of a workspace they are in, once their workspaces are
 * known. Removed from one, its agents' images stop showing at once, whatever the memory still holds.
 */
export function mayShowAgentImage(image: string, orgIds: readonly string[] | undefined): boolean {
  const at = parseAgentImageAddress(image);
  return !at || orgIds === undefined || orgIds.includes(at.orgId);
}

/** Whether a workspace the person was in is gone from their list: what was kept in memory for it goes. */
export function leftAWorkspace(before: readonly string[] | null, now: readonly string[]): boolean {
  return before?.some((id) => !now.includes(id)) ?? false;
}

/**
 * The workspaces the memory's images were kept for, followed list after list (`undefined`: not known yet, nothing
 * changes): true when one is gone from it, and the memory is to empty.
 */
export function workspacesLeft() {
  let kept: readonly string[] | null = null;
  return (now: readonly string[] | undefined) => {
    if (now === undefined) return false;
    const left = leftAWorkspace(kept, now);
    kept = now;
    return left;
  };
}
