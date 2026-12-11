/**
 * Short-lived tokens a plugin's program asks us for (ADR 0280 §4). The person's key stays in the Vault; the computer
 * holds only the install's own credential (`agp_<install id>_<secret>`, its SHA-256 on the row), sealed to it at the
 * install's `configure` step, and each call gets a token that lasts minutes. Removing the install, or deleting its
 * agent, takes the credential back at once; a held agent or a paused workspace gets none.
 *
 * App Store Connect's is the one today: an ES256 JWT for its API, which Apple takes for 20 minutes at most, asked for
 * by `asc` itself through `ASC_BEARER_TOKEN_COMMAND`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { pemToDer } from "@agenteschat/adapters";
import { and, type Database, eq, inArray, isNull, schema } from "@agenteschat/db";
import { sha256Hex } from "../machines";
import { placeName } from "../places";
import { standingRefusal } from "../standing";
import type { VaultDeps } from "../vault";
import { openItemValue } from "../vault/seal";
import { isPluginId, pluginRecipe } from "./catalog";

const { agentPlugins, agents, vaultItems } = schema;

const CREDENTIAL = /^agp_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

/** A new credential for one install: the value goes to its computer once, sealed; only its hash stays here. */
export function newPluginCredential(installId: string): { value: string; hash: string } {
  const secret = randomBytes(32).toString("base64url");
  return { value: `agp_${installId}_${secret}`, hash: sha256Hex(secret) };
}

/** How long a token lasts: under Apple's 20 minutes, so a computer whose clock runs a little ahead is still in time. */
export const ASC_TOKEN_SECONDS = 19 * 60;

/** The installs whose program may ask: one mid-way (its `configure` and `check` steps ask) or set up. */
const ASKING = new Set(["installing", "ready", "broken"]);

export type PluginTokenResult = { ok: true; token: string } | { ok: false; status: 401 | 403 | 409; reason: string };

export interface PluginTokenDeps {
  db: Database;
  vault?: Pick<VaultDeps, "keyWrappers">;
  now?: () => Date;
}

/** A token for the install the credential belongs to, or why not, in words the computer's log shows. */
export async function signPluginToken(deps: PluginTokenDeps, credential: string): Promise<PluginTokenResult> {
  const refused = { ok: false as const, status: 401 as const, reason: "This plugin's credential isn't valid." };
  const match = CREDENTIAL.exec(credential.trim());
  if (!match) return refused;
  const [, installId = "", secret = ""] = match;
  const [row] = await deps.db.select().from(agentPlugins).where(eq(agentPlugins.id, installId));
  if (!row?.tokenHash || !sameHash(sha256Hex(secret), row.tokenHash)) return refused;
  const recipe = isPluginId(row.plugin) ? pluginRecipe(row.plugin) : null;
  if (recipe?.id !== "app-store-connect" || !recipe.serverToken) return refused;
  if (!ASKING.has(row.status)) {
    return { ok: false, status: 403, reason: `This plugin stopped. Connect it again from ${placeName("connectors")}.` };
  }
  const [agent] = await deps.db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.id, row.agentId), eq(agents.orgId, row.orgId), isNull(agents.deletedAt)));
  if (!agent || agent.archivedAt) return { ok: false, status: 403, reason: "This plugin's agent is archived." };
  const paused = await standingRefusal(deps.db, row.orgId, row.agentId);
  if (paused) return { ok: false, status: 403, reason: paused.message };
  if (!deps.vault) return { ok: false, status: 409, reason: "The Vault isn't available on this server." };

  const keys = (row.detail.keys ?? {}) as Record<string, string>;
  const items =
    row.vaultItemIds.length > 0
      ? await deps.db
          .select()
          .from(vaultItems)
          .where(and(eq(vaultItems.orgId, row.orgId), inArray(vaultItems.id, row.vaultItemIds)))
      : [];
  const value = async (fieldId: string) => {
    const item = items.find((i) => i.keyName === keys[fieldId]);
    return item && deps.vault ? openItemValue(deps.vault, item) : null;
  };
  const [issuerId, keyId, privateKey] = await Promise.all([value("issuerId"), value("keyId"), value("privateKey")]);
  if (!issuerId || !keyId || !privateKey) {
    return { ok: false, status: 409, reason: "The App Store Connect key is gone from the Vault." };
  }
  const token = await ascToken({ issuerId, keyId, privateKey }, (deps.now?.() ?? new Date()).getTime()).catch(
    () => null,
  );
  if (!token) return { ok: false, status: 409, reason: "The App Store Connect key in the Vault can't sign." };
  return { ok: true, token };
}

/** Both hex SHA-256 digests, compared in constant time. */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const b64u = (data: string | Uint8Array) => Buffer.from(data).toString("base64url");

/**
 * App Store Connect's API token (Apple's "Generating tokens for API requests"): `{ alg: ES256, kid, typ }` and
 * `{ iss, iat, exp, aud: appstoreconnect-v1 }`, signed with the team's `.p8` key.
 */
export async function ascToken(
  key: { issuerId: string; keyId: string; privateKey: string },
  now = Date.now(),
): Promise<string> {
  const iat = Math.floor(now / 1000);
  const input = `${b64u(JSON.stringify({ alg: "ES256", kid: key.keyId, typ: "JWT" }))}.${b64u(
    JSON.stringify({ iss: key.issuerId, iat, exp: iat + ASC_TOKEN_SECONDS, aud: "appstoreconnect-v1" }),
  )}`;
  const signingKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(key.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // WebCrypto's ECDSA signature is already JWS's form (r ‖ s, 64 bytes).
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64u(new Uint8Array(signature))}`;
}
