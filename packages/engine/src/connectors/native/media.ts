import { timingSafeEqual } from "node:crypto";
import { reachableFromInternet } from "../../apps/urls";
import { type ArtifactDeps, storedFileById } from "../../artifacts";
import { connectorMediaSignature } from "../../crypto";
import type { ResolveHost } from "../../net-guard";
import { fileHeldLocked } from "../../personal-agents/files";

/** How long a vendor may fetch a file from its link (ADR 0170 §4). */
export const MEDIA_LINK_SECONDS = 3600;
export const MEDIA_LINK_PATH = "/api/connector-media/";

/**
 * Links a vendor fetches a Drive file from (Threads' and TikTok's media come by URL): `{PUBLIC_URL}/api/connector-media/
 * {payload}.{signature}`, good for an hour, only on a server the internet reaches (null elsewhere). The tool makes one
 * only for a file the agent may read (`NativeCall.file` first).
 */
export function connectorMediaLinks(deps: { secret: string; publicUrl: string; resolveHost?: ResolveHost }) {
  return async (orgId: string, artifactId: string, version: number, now = Date.now()) => {
    if (!(await reachableFromInternet(deps.publicUrl, deps.resolveHost).catch(() => false))) return null;
    const payload = Buffer.from(
      JSON.stringify({ o: orgId, a: artifactId, v: version, e: Math.floor(now / 1000) + MEDIA_LINK_SECONDS }),
    ).toString("base64url");
    return `${deps.publicUrl.replace(/\/$/, "")}${MEDIA_LINK_PATH}${payload}.${connectorMediaSignature(deps.secret, payload)}`;
  };
}

/** The file a media link names, while it is good and its signature ours; null otherwise. */
export async function openConnectorMedia(deps: ArtifactDeps & { secret: string }, token: string, now = Date.now()) {
  return respondConnectorMedia(deps, token, async (file) => file, now);
}

/**
 * What a media link answers (`respond`, the vendor's download), decided with it (ADR 0283 R6, twenty-first round): under
 * the file's and its producers' share locks (`fileHeldLocked`), in the transaction that opens the version the link was
 * made for, so no held run's write or reach lands between the decision and the blob being opened. Null: not good, or
 * held now.
 */
export async function respondConnectorMedia<T>(
  deps: ArtifactDeps & { secret: string },
  token: string,
  respond: (file: NonNullable<Awaited<ReturnType<typeof storedFileById>>>) => Promise<T>,
  now = Date.now(),
): Promise<T | null> {
  const [payload = "", signature = ""] = token.split(".");
  const expected = connectorMediaSignature(deps.secret, payload);
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return null;
  }
  let claims: { o?: unknown; a?: unknown; v?: unknown; e?: unknown };
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
  const { o: orgId, a: artifactId, v: version, e: expires } = claims;
  if (typeof orgId !== "string" || typeof artifactId !== "string" || typeof expires !== "number") return null;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) return null;
  if (expires * 1000 < now) return null;
  if (!/^[0-9a-f-]{36}$/i.test(artifactId)) return null;
  // The version it was made for, and only while no held run wrote the file (ADR 0283, sixteenth round).
  return deps.db
    .transaction(async (tx) => {
      if (await fileHeldLocked(tx, artifactId)) return null;
      const file = await storedFileById({ ...deps, db: tx }, orgId, artifactId, version);
      return file ? respond(file) : null;
    })
    .catch(() => null);
}
