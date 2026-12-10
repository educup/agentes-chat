import { createHash } from "node:crypto";
import type { BlobStore, PubSub, RateLimiter } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, isNull, schema, sql } from "@agenteschat/db";
import { parseAgentImageAddress } from "@agenteschat/tokens/look";
import type { Agent } from "./agents";
import { DEFAULT_LOOK } from "./appearance";
import { ownsOrManagesAgent, REACH_COLUMNS } from "./audience";
import { recordAudit } from "./audit";
import { readImage } from "./avatars";
import { caches } from "./cache";
import { ForbiddenError, NotFoundError, TooManyError, ValidationError } from "./errors";
import { publishAgentsChanged } from "./events";
import { getMembership, requirePermission } from "./organizations";
import { enqueue } from "./outbox";

const { agents } = schema;

/**
 * An agent's own image (ADR 0282): kept as one square-ish WebP at most `side` pixels on its longer side, the largest
 * face the apps draw (the 112 px hero) at three times the screen's density with room to spare. A picture with more than
 * `maxPixels` is refused before it is decoded (a small file that claims a huge canvas). `changesPerHour`: the changes
 * of one agent's image (set, removed, imported) an hour, whoever makes them. `base64Chars`: the most an upload's base64
 * may be (2 MB of picture, with room for a `data:` prefix).
 */
export const AGENT_IMAGE = { side: 512, maxPixels: 40_000_000, changesPerHour: 20, base64Chars: 3_000_000 } as const;

/**
 * Job `agent.images.clean` (`cleanAgentImages`): the files under an agent's image folder that its look no longer
 * names leave the store. Queued with every change in the same transaction, so the file a change replaced goes even
 * when deleting it right away didn't; and, for a new image, once more before its file is written, committed on its
 * own and due `AGENT_IMAGE_CLEAN_AFTER_MS` later: a file whose change never committed (it failed, or the server
 * stopped between the store and the commit) goes too.
 */
export const AGENT_IMAGES_CLEAN_JOB = "agent.images.clean";

/** How long after a new image's file is written its own clean comes: far past any change of a look still running. */
export const AGENT_IMAGE_CLEAN_AFTER_MS = 15 * 60_000;

/** A canonical id, as Postgres writes one: an address or a key built from anything else names no agent. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMAGE_FILE = /^[0-9a-f]{16}\.webp$/;

/** Where an agent's image files are kept, from ids a row gave: never from a request's text. */
const folderOf = (orgId: string, agentId: string) => `agent-images/${orgId}/${agentId}/`;
const addressOf = (orgId: string, agentId: string, file: string) => `/api/app/agent-images/${orgId}/${agentId}/${file}`;

/** Whether `url` is an agent image's address as this server writes it: the only image a look may carry. */
export const isAgentImageUrl = (url: unknown): url is string => parseAgentImageAddress(url) !== null;

/** The file of an agent's current image, read from its look: only an address this server wrote for this very agent. */
function storedFile(row: { id: string; orgId: string; appearance: Agent["appearance"] }) {
  const at = parseAgentImageAddress(row.appearance?.image);
  return at && at.orgId === row.orgId && at.agentId === row.id ? at.file : null;
}

/** The look without its image: what a removal, or a deleted agent's tombstone, keeps. */
export function withoutImage(look: Agent["appearance"]): Agent["appearance"] {
  if (!look) return look;
  const { image: _, ...drawn } = look;
  return drawn;
}

/**
 * The uploaded image as the server keeps it: checked by its bytes (JPEG, PNG or WebP up to 2 MB, `readImage`), then
 * decoded and drawn again, no larger than `AGENT_IMAGE.side`, as WebP. Drawing it again keeps only its pixels: no EXIF,
 * XMP, comments or anything else that rode along. Named by a hash of what is kept.
 */
export async function agentImageBytes(input: { imageBase64: string; contentType: string }) {
  const { body } = readImage(input, "agent_image");
  let out: Uint8Array;
  try {
    out = await new Bun.Image(body, { maxPixels: AGENT_IMAGE.maxPixels })
      .resize(AGENT_IMAGE.side, AGENT_IMAGE.side, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 90 })
      .bytes();
  } catch {
    // A broken picture, or more pixels than we draw.
    throw new ValidationError("The image can't be read", "agent_image.unreadable");
  }
  return { body: out, file: imageFileOf(out) };
}

/** An image's file name: a hash of its bytes, which an export checks them against (`agentImageData`). */
const imageFileOf = (bytes: Uint8Array) => `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.webp`;

/** Equal bytes, compared without copying them. */
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b));

/**
 * Stores an image's file under its content's name. The same picture again is already there whole: its file is left as
 * it is, never written over itself. One there with other bytes (cut short by an older write) is written again.
 */
async function storeImageFile(blobs: BlobStore, key: string, body: Uint8Array) {
  const there = await blobs.get(key).catch(() => null);
  if (there && sameBytes(there.body, body)) return;
  await blobs.put(key, body, { contentType: "image/webp" });
}

/**
 * The agent as it is, for who may change its look: its owner or who manages it (`ownsOrManagesAgent`). Its id as the
 * row has it, whatever case the request spelled it in: what the budget and the files are keyed by.
 */
async function lookTarget(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const id = agentId.toLowerCase();
  if (!ID.test(id)) throw new NotFoundError("Agent not found");
  const [agent] = await db
    .select({ id: agents.id, orgId: agents.orgId, archivedAt: agents.archivedAt, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, id), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  if (!ownsOrManagesAgent(agent, actorId, membership))
    throw new ForbiddenError("Only the agent's owner or an admin can change its look");
  return agent;
}

/** One change of an agent's image from its hourly budget, taken only once the caller may make it. */
async function spendChange(limiter: RateLimiter | undefined, orgId: string, agentId: string) {
  if (!limiter) return;
  const rule = { limit: AGENT_IMAGE.changesPerHour, windowMs: 3600_000 };
  if (!(await limiter.consume(`agent-image:${orgId}:${agentId}`, rule)).allowed)
    throw new TooManyError("Too many image changes. Try again later.", "rate_limited");
}

/**
 * The agent's look, locked until the transaction ends: every change of its look (the image's calls, the drawn look's
 * `setAgentAppearance`) reads it this way, so two never write over each other's part.
 */
export const lockLook = (tx: Executor, orgId: string, agentId: string) =>
  tx
    .select({ id: agents.id, orgId: agents.orgId, appearance: agents.appearance })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt), isNull(agents.archivedAt)))
    .for("update");

/**
 * Queues the clean of an agent's image folder (`AGENT_IMAGES_CLEAN_JOB`), in the change's own transaction (or, with
 * `runAt`, before it). `agentId` is the row's own: the clean takes canonical ids only.
 */
export const queueImagesClean = (db: Executor, orgId: string, agentId: string, runAt?: Date) =>
  enqueue(db, { orgId, kind: AGENT_IMAGES_CLEAN_JOB, payload: { agentId }, ...(runAt ? { runAt } : {}) });

/**
 * The store as a transaction uses it: on the transaction's own connection where the store keeps its bytes in the
 * database (Postgres, `BlobStore.bound`), so they commit or roll back with the look and never wait for a second
 * connection while it holds the look's lock; any other store as it is.
 */
const storeIn = (blobs: BlobStore, tx: Executor) => blobs.bound?.(tx) ?? blobs;

type ImageDeps = { db: Database; blobs: BlobStore; pubsub?: PubSub; limiter?: RateLimiter };

/** A change of the image, in one transaction with its audit and its clean's job; the clean is also tried at once. */
async function changeImage(
  deps: ImageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  next: (row: { appearance: Agent["appearance"] }, blobs: BlobStore) => Promise<Agent["appearance"] | undefined>,
): Promise<Agent | null> {
  const updated = await deps.db.transaction(async (tx) => {
    const [row] = await lockLook(tx, orgId, agentId);
    if (!row) throw new NotFoundError("Agent not found");
    const to = await next(row, storeIn(deps.blobs, tx));
    if (to === undefined) return null;
    const [saved] = await tx
      .update(agents)
      .set({ appearance: to, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)))
      .returning();
    if (!saved) throw new NotFoundError("Agent not found");
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.appearance_changed",
      target: { type: "agent", id: agentId },
      details: { from: row.appearance, to },
    });
    await queueImagesClean(tx, orgId, agentId);
    return saved;
  });
  if (!updated) return null;
  caches.agents.delete(`${orgId}:${agentId}`);
  await cleanAgentImages(deps, orgId, agentId).catch(() => undefined);
  await publishAgentsChanged(deps.pubsub, orgId, updated);
  return updated;
}

/**
 * Sets an agent's image (`PUT …/agents/{agentId}/image`, ADR 0282): who may change its look (its owner or who manages
 * it, the workspace's right hand included), the bytes in the platform's blob store, its address in the look
 * (`appearance.image`), beside the drawn look it keeps for what only draws one (its stickers, the emails). Audited as a
 * change of look, with the change. The file it replaces leaves the store (`cleanAgentImages`). One of
 * `AGENT_IMAGE.changesPerHour`, counted once the caller may make it.
 */
export async function setAgentImage(
  deps: ImageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  input: { imageBase64: string; contentType: string },
): Promise<Agent> {
  const agent = await lookTarget(deps.db, actorId, orgId, agentId);
  await spendChange(deps.limiter, agent.orgId, agent.id);
  const { body, file } = await agentImageBytes(input);
  // The file's clean is kept before the file is: whatever happens to this change, nothing is left that no look names.
  await queueImagesClean(deps.db, agent.orgId, agent.id, new Date(Date.now() + AGENT_IMAGE_CLEAN_AFTER_MS));
  const updated = await changeImage(deps, actorId, agent.orgId, agent.id, async (row, blobs) => {
    // Stored under the look's lock: a clean of this folder never runs between the file and the look naming it.
    await storeImageFile(blobs, `${folderOf(agent.orgId, agent.id)}${file}`, body);
    return { ...(withoutImage(row.appearance) ?? DEFAULT_LOOK), image: addressOf(agent.orgId, agent.id, file) };
  });
  return updated as Agent;
}

/**
 * Removes an agent's image (`DELETE …/agents/{agentId}/image`): back to its drawn look. Audited; nothing to remove is
 * no change. Counted in the same budget as a new image.
 */
export async function removeAgentImage(
  deps: ImageDeps,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<Agent> {
  const agent = await lookTarget(deps.db, actorId, orgId, agentId);
  await spendChange(deps.limiter, agent.orgId, agent.id);
  const updated = await changeImage(deps, actorId, agent.orgId, agent.id, async (row) =>
    row.appearance?.image ? withoutImage(row.appearance) : undefined,
  );
  if (updated) return updated;
  const [same] = await deps.db.select().from(agents).where(eq(agents.id, agent.id));
  if (!same) throw new NotFoundError("Agent not found");
  return same;
}

/**
 * Job `agent.images.clean`: every file in an agent's image folder but the one its look names leaves the store (all of
 * them for a deleted agent, whose tombstone keeps no image). Under the look's lock, which a new image's file is stored
 * under too: it never takes a file a change is about to name. A Postgres store works on the lock's own transaction.
 * Idempotent.
 */
export async function cleanAgentImages(deps: { db: Database; blobs: BlobStore }, orgId: string, agentId: string) {
  if (!ID.test(orgId) || !ID.test(agentId)) return;
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: agents.id, orgId: agents.orgId, appearance: agents.appearance })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)))
      .for("update");
    const folder = folderOf(orgId, agentId);
    const keep = row ? storedFile(row) : null;
    const blobs = storeIn(deps.blobs, tx);
    for (;;) {
      const keys = await blobs.list(folder, 1000);
      const stale = keys.filter((key) => key !== `${folder}${keep}`);
      for (const key of stale) await blobs.delete(key);
      if (keys.length < 1000 || stale.length === 0) return;
    }
  });
}

/**
 * Who may read `GET /api/app/agent-images/{orgId}/{agentId}/{file}`: the workspace's members, as its logo (everyone in
 * it sees its agents' faces), and only the agent's current image. Both ids must be canonical and the agent this
 * workspace's: the key is built from its row, never from the request. `etag`: the file's content hash.
 */
export async function agentImageAccess(
  db: Database,
  viewerId: string,
  orgId: string,
  agentId: string,
  file: string,
): Promise<{ key: string; etag: string }> {
  if (!IMAGE_FILE.test(file) || !ID.test(orgId) || !ID.test(agentId)) throw new NotFoundError("Not found");
  if (!(await getMembership(db, viewerId, orgId))) throw new NotFoundError("Not found");
  const [row] = await db
    .select({ id: agents.id, orgId: agents.orgId, appearance: agents.appearance })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)));
  if (!row || storedFile(row) !== file) throw new NotFoundError("Not found");
  return { key: `${folderOf(row.orgId, row.id)}${file}`, etag: `"${file.slice(0, 16)}"` };
}

/** The stored image for `GET /api/app/agent-images/…`, after `agentImageAccess`. */
export async function agentImageFile(
  deps: { db: Database; blobs: BlobStore },
  viewerId: string,
  orgId: string,
  agentId: string,
  file: string,
) {
  const { key } = await agentImageAccess(deps.db, viewerId, orgId, agentId, file);
  const object = await deps.blobs.get(key);
  if (!object) throw new NotFoundError("Not found");
  return object;
}

/**
 * An agent's current image as bytes, for an export (`exportBundle`): null without one, or when its file is gone. Bytes
 * that are not the ones its name hashes (a file cut short or changed on the disk) throw, as a file that can't be read.
 */
export async function agentImageData(
  blobs: BlobStore,
  agent: { id: string; orgId: string; appearance: Agent["appearance"] },
) {
  const file = storedFile(agent);
  if (!file) return null;
  const object = await blobs.get(`${folderOf(agent.orgId, agent.id)}${file}`);
  if (!object) return null;
  if (imageFileOf(object.body) !== file) throw new Error(`agent image ${file} doesn't hold the bytes its name hashes`);
  return object.body;
}

/** The look as SQL with its image taken out, for an update that keeps the rest as it is (a tombstone). */
export const appearanceWithoutImage = sql`${agents.appearance} - 'image'`;
