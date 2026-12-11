import type { KeyWrapper } from "@agenteschat/adapters";
import { and, asc, type Database, type Executor, eq, gte, inArray, isNull, lt, schema, sql } from "@agenteschat/db";
import { isKnownProvider, PROVIDERS, type ProviderId } from "@agenteschat/providers";
import { recordAudit } from "../audit";
import { caches } from "../cache";
import {
  assertKeysOpen,
  type CredentialSummary,
  checkProviderKey,
  cleanKeyOptions,
  cleanKeyWorkspaceId,
  credentialAad,
  credentialSummary,
  type KeyCheckState,
  type KeyVerifier,
  passedKeyCheck,
  savedKeyCopies,
} from "../credentials";
import { sealSecret } from "../crypto";
import { ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import type { ModelGateway } from "../gateway";
import { requireActiveMembership } from "../organizations";
import { monthStartUtc } from "../usage";
import { personalAgentSettings } from "./manage";

/*
 * A person's own API keys (ADR 0283 §8): any member adds one for themselves, with no role key; it serves only their
 * personal agents. Only its owner lists, rotates or removes it: anyone else, admins included, finds no such key. The
 * Model Gateway opens it only for a call made for a personal agent of the same owner (`personalKey` in gateway.ts).
 */

const { providerCredentials, agents } = schema;

/** A person's key as its owner sees it: the workspace's view of a key, with the personal agents that think with it. */
export type PersonalKey = CredentialSummary & { owned: true };

/** Test calls of one person's keys an hour (ADR 0283 §8, abuse limits): a save, a rotation or a check each make one. */
export const PERSONAL_KEY_CHECKS_PER_HOUR = 10;
const checks = new Map<string, number[]>();

/** One more test call for this person, or `TooManyError` past `PERSONAL_KEY_CHECKS_PER_HOUR`. In this process. */
function countCheck(orgId: string, personId: string, now = Date.now()) {
  const key = `${orgId}:${personId}`;
  const recent = (checks.get(key) ?? []).filter((at) => now - at < 3_600_000);
  if (recent.length >= PERSONAL_KEY_CHECKS_PER_HOUR) {
    checks.set(key, recent);
    throw new TooManyError("Too many key checks in the last hour. Try again later.", "personal_key.checks");
  }
  checks.set(key, [...recent, now]);
}

/** Forgets the checks counted (tests). */
export function resetPersonalKeyChecks() {
  checks.clear();
}

/**
 * A key's audit row (ADR 0283 §8): only its owner reads it (`keyOwner`, `personalAuditVisibleSql`), and it names the
 * provider alone, never the key's name or its last characters.
 */
function auditPersonalKey(
  db: Executor,
  orgId: string,
  actorId: string,
  action: string,
  row: { id: string; provider: string; ownerUserId: string | null },
) {
  return recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action,
    target: { type: "credential", id: row.id },
    details: { keyOwner: row.ownerUserId, provider: row.provider },
  });
}

/** Members may hold keys of their own while the workspace has personal agents on (ADR 0283 §2). */
async function requireKeyHolder(db: Database, actorId: string, orgId: string) {
  await requireActiveMembership(db, actorId, orgId);
  if (!(await personalAgentSettings(db, orgId)).enabled) {
    throw new ForbiddenError("Personal agents are off in this workspace", "personal_agent.disabled");
  }
}

/** The person's live key `credentialId`, or `NotFoundError` (someone else's, the workspace's, or none). */
async function ownKey(db: Executor, actorId: string, orgId: string, credentialId: string) {
  const [row] = await db
    .select()
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.id, credentialId),
        eq(providerCredentials.orgId, orgId),
        eq(providerCredentials.ownerUserId, actorId),
        isNull(providerCredentials.revokedAt),
      ),
    );
  if (!row) throw new NotFoundError("Credential not found");
  return row;
}

/** Their personal agents that think with each of these keys ("Usada por"). */
async function usedBy(db: Executor, orgId: string, ownerId: string, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; name: string }[]>();
  const rows = await db
    .select({ id: agents.id, name: agents.name, credentialId: agents.credentialId })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, ownerId),
        isNull(agents.archivedAt),
        inArray(agents.credentialId, [...ids]),
      ),
    );
  const out = new Map<string, { id: string; name: string }[]>();
  for (const r of rows) {
    if (!r.credentialId) continue;
    out.set(r.credentialId, [...(out.get(r.credentialId) ?? []), { id: r.id, name: r.name }]);
  }
  return out;
}

/** "Suas chaves": the person's own live keys, oldest first, with what thinks with each. Theirs alone. */
export async function listPersonalKeys(db: Database, actorId: string, orgId: string): Promise<PersonalKey[]> {
  await requireActiveMembership(db, actorId, orgId);
  const rows = await db
    .select()
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.orgId, orgId),
        eq(providerCredentials.ownerUserId, actorId),
        isNull(providerCredentials.revokedAt),
      ),
    )
    .orderBy(asc(providerCredentials.createdAt));
  const users = await usedBy(
    db,
    orgId,
    actorId,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({ ...credentialSummary(r), owned: true, usedBy: users.get(r.id) ?? [] }));
}

/**
 * Adds a key of the person's own (ADR 0283 §8): any member, no `manage_credentials`. Checked as a workspace key is (the
 * provider's check, one real test call), sealed with the workspace's key-encryption key and its owner in the associated
 * data. The same key saved again by its owner is that row again. Never an endpoint (ADR 0146), never a default.
 */
export async function createPersonalKey(
  db: Database,
  keyWrapper: KeyWrapper,
  actorId: string,
  orgId: string,
  input: {
    provider: ProviderId;
    label: string;
    apiKey: string;
    workspaceId?: string | null;
    organization?: string | null;
    project?: string | null;
  },
  opts: { fetch?: typeof fetch; verify?: KeyVerifier; keyWrappers?: KeyWrapper[] } = {},
): Promise<PersonalKey & { check: KeyCheckState }> {
  await requireKeyHolder(db, actorId, orgId);
  await assertKeysOpen(db, orgId);
  if (!isKnownProvider(input.provider)) throw new ValidationError(`Unknown provider ${input.provider}`);
  if (input.provider === "custom")
    throw new ValidationError("A personal key is a provider's API key, not an endpoint", "personal_key.provider");
  const label = input.label.trim() || PROVIDERS[input.provider].label;
  if (label.length > 80) throw new ValidationError("label is too long");
  const apiKey = input.apiKey.trim();
  if (apiKey.length < 8) throw new ValidationError("apiKey looks too short");
  const options = cleanKeyOptions(input);
  const workspaceId = cleanKeyWorkspaceId(input.workspaceId);
  const fresh = { provider: input.provider, keyHint: apiKey.slice(-4), workspaceId, options };
  const [same] = await savedKeyCopies(db, opts.keyWrappers ?? [keyWrapper], orgId, fresh, apiKey, actorId);
  if (same) {
    const [row] = await db
      .update(providerCredentials)
      .set({ label })
      .where(and(eq(providerCredentials.id, same.id), eq(providerCredentials.ownerUserId, actorId)))
      .returning();
    caches.credentials.delete(`${orgId}:${same.id}`);
    const used = await usedBy(db, orgId, actorId, [same.id]);
    return {
      ...credentialSummary(row ?? same),
      owned: true,
      usedBy: used.get(same.id) ?? [],
      check: "unchecked",
      reused: true,
    };
  }
  countCheck(orgId, actorId);
  await checkProviderKey(input.provider, apiKey, opts.fetch);
  const passed = passedKeyCheck(
    input.provider,
    await opts.verify?.({
      orgId,
      provider: input.provider,
      key: { apiKey, ...(workspaceId ? { workspaceId } : {}), ...options },
    }),
  );
  const row = await db.transaction(async (tx) => {
    const id = crypto.randomUUID();
    const sealed = await sealSecret(keyWrapper, apiKey, credentialAad(orgId, id, actorId));
    const [r] = await tx
      .insert(providerCredentials)
      .values({
        id,
        orgId,
        label,
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        ...fresh,
        createdByUserId: actorId,
        ownerUserId: actorId,
      })
      .returning();
    if (r) await auditPersonalKey(tx, orgId, actorId, "credential.added", r);
    return r;
  });
  if (!row) throw new Error("credential insert returned nothing");
  await passed?.record(row.id, actorId);
  return { ...credentialSummary(row), owned: true, usedBy: [], check: passed ? "ok" : "unchecked" };
}

/** Replaces the secret of one of the person's keys, keeping its id (their agents keep pointing at it). */
export async function rotatePersonalKey(
  db: Database,
  keyWrapper: KeyWrapper,
  actorId: string,
  orgId: string,
  credentialId: string,
  input: { apiKey: string; label?: string },
  opts: { fetch?: typeof fetch; verify?: KeyVerifier } = {},
): Promise<PersonalKey & { check: KeyCheckState }> {
  await requireActiveMembership(db, actorId, orgId);
  await assertKeysOpen(db, orgId);
  const apiKey = input.apiKey.trim();
  if (apiKey.length < 8) throw new ValidationError("apiKey looks too short");
  const label = input.label?.trim();
  if (label && label.length > 80) throw new ValidationError("label is too long");
  const current = await ownKey(db, actorId, orgId, credentialId);
  countCheck(orgId, actorId);
  await checkProviderKey(current.provider, apiKey, opts.fetch);
  const passed = passedKeyCheck(
    current.provider,
    await opts.verify?.({
      orgId,
      provider: current.provider,
      key: {
        apiKey,
        ...(current.workspaceId ? { workspaceId: current.workspaceId } : {}),
        ...cleanKeyOptions(current.options),
      },
    }),
  );
  const sealed = await sealSecret(keyWrapper, apiKey, credentialAad(orgId, credentialId, actorId));
  const row = await db.transaction(async (tx) => {
    const [r] = await tx
      .update(providerCredentials)
      .set({
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        keyHint: apiKey.slice(-4),
        ...(label ? { label } : {}),
      })
      .where(
        and(
          eq(providerCredentials.id, credentialId),
          eq(providerCredentials.orgId, orgId),
          eq(providerCredentials.ownerUserId, actorId),
          isNull(providerCredentials.revokedAt),
        ),
      )
      .returning();
    if (r) await auditPersonalKey(tx, orgId, actorId, "credential.key_changed", r);
    return r;
  });
  if (!row) throw new NotFoundError("Credential not found");
  caches.credentials.delete(`${orgId}:${credentialId}`);
  await passed?.record(row.id, actorId);
  const used = await usedBy(db, orgId, actorId, [row.id]);
  return { ...credentialSummary(row), owned: true, usedBy: used.get(row.id) ?? [], check: passed ? "ok" : "unchecked" };
}

/** One real test call with one of the person's stored keys, before they point an agent at it. */
export async function checkPersonalKey(
  db: Database,
  gateway: Pick<ModelGateway, "verifyStoredKey">,
  actorId: string,
  orgId: string,
  credentialId: string,
): Promise<KeyCheckState> {
  await requireActiveMembership(db, actorId, orgId);
  await ownKey(db, actorId, orgId, credentialId);
  countCheck(orgId, actorId);
  const stored = await gateway.verifyStoredKey(orgId, credentialId, actorId);
  if (!stored) throw new NotFoundError("Credential not found");
  const passed = passedKeyCheck(stored.provider, stored.result);
  await passed?.record(credentialId, actorId);
  return passed ? "ok" : "unchecked";
}

/**
 * Removes one of the person's keys: revoked, and its sealed secret gone for good (ADR 0283 §6, §8). The row stays for
 * the usage that names it. Their personal agents on it are left with no AI until they pick another.
 */
export async function removePersonalKey(db: Database, actorId: string, orgId: string, credentialId: string) {
  await requireActiveMembership(db, actorId, orgId);
  const gone = await db.transaction(async (tx) => {
    const rows = await destroyKeys(tx, orgId, actorId, [credentialId]);
    for (const r of rows) await auditPersonalKey(tx, orgId, actorId, "credential.revoked", r);
    return rows;
  });
  if (gone.length === 0) throw new NotFoundError("Credential not found");
  forget(orgId, gone);
}

/** Revokes `ids` of `ownerId` (every live one with none), wiping their sealed secrets, in the caller's transaction. */
async function destroyKeys(tx: Executor, orgId: string, ownerId: string, ids?: readonly string[]) {
  return tx
    .update(providerCredentials)
    .set({ revokedAt: sql`now()`, secretCiphertext: "", wrappedDataKey: "" })
    .where(
      and(
        eq(providerCredentials.orgId, orgId),
        eq(providerCredentials.ownerUserId, ownerId),
        isNull(providerCredentials.revokedAt),
        ids ? inArray(providerCredentials.id, [...ids]) : undefined,
      ),
    )
    .returning({
      id: providerCredentials.id,
      provider: providerCredentials.provider,
      ownerUserId: providerCredentials.ownerUserId,
    });
}

function forget(orgId: string, rows: readonly { id: string }[]) {
  for (const r of rows) caches.credentials.delete(`${orgId}:${r.id}`);
}

/**
 * Every key of a person who leaves the workspace or deletes their account (ADR 0283 §6, `archivePersonalAgentsOf`):
 * revoked and their sealed secrets deleted, in the caller's transaction. Returns how many.
 */
export async function revokePersonalKeysOf(tx: Executor, orgId: string, ownerId: string, actorId: string | null) {
  const rows = await destroyKeys(tx, orgId, ownerId);
  for (const r of rows)
    await recordAudit(tx, {
      orgId,
      actor: actorId ? { type: "person", id: actorId } : { type: "system", id: null },
      action: "credential.revoked",
      target: { type: "credential", id: r.id },
      details: { keyOwner: ownerId, provider: r.provider, reason: "owner_left" },
    });
  forget(orgId, rows);
  return rows.length;
}

/** Usage paid by the person's own keys this month, including keys they have since revoked. */
export async function personalKeyUsage(db: Database, actorId: string, orgId: string, now = new Date()) {
  await requireActiveMembership(db, actorId, orgId);
  const { usageRecords } = schema;
  const [row] = await db
    .select({
      costNanoUsd: sql<number>`coalesce(sum(${usageRecords.costNanoUsd}), 0)`.mapWith(Number),
      tokens:
        sql<number>`coalesce(sum(${usageRecords.inputTokens} + ${usageRecords.outputTokens} + ${usageRecords.cacheReadTokens} + ${usageRecords.cacheWriteTokens}), 0)`.mapWith(
          Number,
        ),
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        eq(usageRecords.personId, actorId),
        eq(usageRecords.billedTo, "person"),
        gte(usageRecords.createdAt, monthStartUtc(now)),
        lt(usageRecords.createdAt, now),
      ),
    );
  return row ?? { costNanoUsd: 0, tokens: 0 };
}
