import { type Executor, eq, like, schema } from "@agenteschat/db";
import type { BlobStore } from "./blob";

const { blobs } = schema;
/** An org's files (`orgs/{orgId}/…`), its logo (`org-logos/{orgId}/…`) and its agents' own images (`agent-images/{orgId}/…`). */
const ORG_KEY = /^(?:orgs|org-logos|agent-images)\/([0-9a-f-]{36})\//i;
/** A person's photo (`avatars/{userId}/…`): theirs in every org, so it belongs to none. */
const PERSON_KEY = /^avatars\/[^/]+\//;
/**
 * A file added to a feedback (`feedback/{fileId}`): kept before any workspace is named, and removed by the
 * feedback's own purge and sweep, so it belongs to no org either.
 */
const FEEDBACK_KEY = /^feedback\/[0-9a-f-]{36}$/i;

/**
 * Platform storage in Postgres, for deployments without a bucket. A key
 * starts with `orgs/{orgId}/`, `org-logos/{orgId}/` or `agent-images/{orgId}/`
 * (the row carries that org and is deleted with it), `avatars/{userId}/` or is
 * `feedback/{fileId}` (no org); any other key is refused. Can't sign URLs:
 * downloads are streamed by the server after its checks. `bound(tx)` is the same
 * store on a transaction's connection: its writes commit or roll back with it,
 * and it never waits for a second connection the transaction's pool may not have.
 */
export function createPostgresBlobStore(db: Executor): BlobStore {
  const orgOf = (key: string) => {
    const orgId = ORG_KEY.exec(key)?.[1];
    if (orgId) return orgId;
    if (PERSON_KEY.test(key) || FEEDBACK_KEY.test(key)) return null;
    throw new Error(
      `blob key must start with orgs/{orgId}/, org-logos/{orgId}/ or avatars/{userId}/, or be feedback/{fileId}: ${key}`,
    );
  };
  return {
    kind: "postgres",
    async put(key, body, { contentType, signal }) {
      signal?.throwIfAborted();
      const row = {
        key,
        orgId: orgOf(key),
        contentType,
        size: body.byteLength,
        content: Buffer.from(body).toString("base64"),
      };
      await db
        .insert(blobs)
        .values(row)
        .onConflictDoUpdate({
          target: blobs.key,
          set: { contentType: row.contentType, size: row.size, content: row.content },
        });
    },
    async get(key) {
      const [row] = await db.select().from(blobs).where(eq(blobs.key, key));
      if (!row) return null;
      return { body: new Uint8Array(Buffer.from(row.content, "base64")), contentType: row.contentType };
    },
    async delete(key) {
      await db.delete(blobs).where(eq(blobs.key, key));
    },
    async list(prefix, limit = 1000) {
      const escaped = prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = await db
        .select({ key: blobs.key })
        .from(blobs)
        .where(like(blobs.key, `${escaped}%`))
        .orderBy(blobs.key)
        .limit(limit);
      return rows.map((r) => r.key);
    },
    async signedUrl() {
      return null;
    },
    bound(tx) {
      return createPostgresBlobStore(tx);
    },
  };
}
