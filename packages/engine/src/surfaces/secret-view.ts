import type { PubSub } from "@agenteschat/adapters";
import type { Database, Executor } from "@agenteschat/db";
import { ForbiddenError } from "../errors";
import { publishVaultChanged } from "../events";
import type { SandboxDeps } from "../sandbox";
import { declineSecret, deliverSecret } from "../secrets";
import { createVaultItem, keyWithName, sameLogin, updateVaultItem } from "../vault/items";
import { saveSecretRequestToVault } from "../vault/requests";
import type { VaultDeps, VaultScope } from "../vault/service";
import { tellSurfaceSecretSaved } from "./deliveries";
import { endSurfaceView, type SecretDraft, type SurfaceViewSession, viewGone } from "./views";

/**
 * What a secret view's page (ADR 0187 §12) does with the value typed there: it goes into the Vault, sealed as every
 * value there is, or to the agent's computer that asked for it, sealed in the browser. Either way the value is in one
 * request's body and nowhere else: no message, tool result, prompt, job, audit line or event carries it. Each call
 * ends the page's session, so a page takes one answer. Apart from `views.ts`, which loads neither the Vault nor the
 * computers' code.
 */

const notAllowed = () => new ForbiddenError("This page takes no such answer", "view.not_allowed");

export interface ViewSecretInput {
  value: string;
  /** A login's username as the page shows it ("" for none). Absent: the one asked for. */
  username?: string;
  /** Absent: the one asked for. */
  scope?: VaultScope;
}

/**
 * The built-in item a draft names in a scope, which saving replaces: the key of the same name, or the login for the
 * same site and username.
 */
export const draftItem = (
  db: Executor,
  orgId: string,
  ownerUserId: string | null,
  draft: SecretDraft,
  username: string | null,
) =>
  draft.kind === "key"
    ? keyWithName(db, orgId, ownerUserId, draft.keyName ?? "")
    : sameLogin(db, orgId, ownerUserId, draft.website ?? "", username);

/** Saves the value typed on a page asked for the Vault, as the login or key its draft names. Never returns it. */
export async function saveViewSecret(
  deps: VaultDeps,
  secret: string,
  session: SurfaceViewSession,
  input: ViewSecretInput,
): Promise<{ title: string; keyHint: string | null }> {
  const { draft } = session;
  if (!draft) throw notAllowed();
  const { userId, orgId } = session;
  const scope = input.scope ?? draft.scope;
  const ownerUserId = scope === "personal" ? userId : null;
  const username = input.username !== undefined ? input.username.trim() || null : draft.username;
  const item = await deps.db.transaction(async (tx) => {
    if (!(await endSurfaceView(tx, secret))) throw viewGone();
    // Published once committed, below: a client told sooner could read the Vault as it was.
    const d = { ...deps, db: tx, pubsub: undefined };
    const existing = await draftItem(tx, orgId, ownerUserId, draft, username);
    // Replacing a saved value keeps who may use it: the page says it replaces, and grants nobody new.
    if (existing) return updateVaultItem(d, userId, orgId, existing.id, { secret: input.value });
    return createVaultItem(d, userId, orgId, {
      kind: draft.kind,
      scope,
      title: draft.title,
      ...(draft.website ? { website: draft.website } : {}),
      ...(username ? { username } : {}),
      ...(draft.keyName ? { keyName: draft.keyName } : {}),
      secret: input.value,
      access: { everyone: scope === "team", roleIds: [], userIds: [], allAgents: false, agentIds: draft.agentIds },
    });
  });
  await publishVaultChanged(deps.pubsub, orgId);
  await tellSurfaceSecretSaved(deps, orgId, { id: session.linkId, userId }, item.title);
  return { title: item.title, keyHint: item.keyHint };
}

export interface ViewAnswerDeps {
  vault: VaultDeps;
  sandbox: SandboxDeps & { pubsub?: PubSub };
}

/**
 * Answers an agent's request from its page: the box sealed in the browser goes to the agent's computer and its run
 * goes on, as from the app's card. With `keep`, the value is also kept in the Vault for that agent; a save that fails
 * leaves the delivery as it was and says so in `saved`.
 */
export async function answerViewSecret(
  deps: ViewAnswerDeps,
  secret: string,
  session: SurfaceViewSession,
  input: { box: unknown; keep?: ViewSecretInput },
): Promise<{ saved: boolean }> {
  if (session.draft || session.subject.kind !== "secret") throw notAllowed();
  const { userId, orgId, targetId } = session;
  const request = await deliverSecret(deps.sandbox, userId, orgId, targetId, input.box);
  await endSurfaceView(deps.sandbox.db, secret);
  if (!input.keep) return { saved: false };
  const { value, username, scope = "personal" } = input.keep;
  const saved = await saveSecretRequestToVault(deps.vault, userId, orgId, targetId, {
    value,
    ...(username !== undefined ? { username } : {}),
    scope,
    allAgents: false,
    agentIds: [request.agentId],
  }).then(
    () => true,
    () => false,
  );
  return { saved };
}

/** "Not now": a request's agent goes on without it; a page for the Vault just closes. */
export async function declineViewSecret(
  deps: { db: Database; pubsub?: PubSub; sandbox?: SandboxDeps | null },
  secret: string,
  session: SurfaceViewSession,
): Promise<void> {
  if (session.subject.kind !== "secret") throw notAllowed();
  if (!session.draft) await declineSecret(deps, session.userId, session.orgId, session.targetId);
  await endSurfaceView(deps.db, secret);
}
