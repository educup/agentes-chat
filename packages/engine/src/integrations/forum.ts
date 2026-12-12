import { createHash } from "node:crypto";
import { and, type Database, eq, isNull, schema } from "@agenteschat/db";
import type { z } from "zod";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishMessageCreated } from "../events";
import { forumRules, lockForumPost, newForumPost, saveForumPost } from "../forum";
import type { ForumImportSchema, ForumPost } from "../forum-schema";
import { insertMessageWithRuns, type MessageView } from "../messages";
import { INTEGRATION_LIMITS, type IntegrationPrincipal } from "./apps";
import { appAuthorOf } from "./author";
import { announceAppPost, consumeIntegration, HIDDEN_TEXT, INTEGRATION_RATE, type TrafficDeps } from "./traffic";

const { forumImports: keys, channels } = schema;
type Source = z.infer<typeof ForumImportSchema>;
type Reply = { content: string; idempotency_key: string };

// The insert claims a key, a concurrent retry waits, then reads the committed message id.
// Never recreate a root deleted by a moderator. Its durable claim survives deletion.
async function claim(db: Database, p: IntegrationPrincipal, channelId: string, externalId: string, replyKey?: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([externalId, replyKey ?? null]))
    .digest("hex");
  const row = { orgId: p.orgId, appId: p.appId, channelId, digest };
  const where = and(
    eq(keys.orgId, p.orgId),
    eq(keys.appId, p.appId),
    eq(keys.channelId, channelId),
    eq(keys.digest, digest),
  );
  await db.insert(keys).values(row).onConflictDoNothing();
  const [found] = await db.select().from(keys).where(where).for("update");
  if (!found) throw new NotFoundError();
  return { id: found.messageId, finish: (messageId: string) => db.update(keys).set({ messageId }).where(where) };
}
export async function importForum(
  deps: TrafficDeps,
  p: IntegrationPrincipal,
  channelId: string,
  externalId: string,
  input: Source | Reply,
) {
  if (!p.channels.get(channelId)?.canPost) throw new ForbiddenError();
  const orgId = p.orgId;
  const scope = { orgId, channelId };
  const body = input.content.replace(HIDDEN_TEXT, "").trim();
  if (!body || body.length > INTEGRATION_LIMITS.text) throw new ValidationError("Invalid message length");
  // A retry must not undo local triage or rerun AI when a rule changed the imported tags or priority.
  const sourceDigest =
    "title" in input
      ? createHash("sha256")
          .update(JSON.stringify([input.title, body, input.tags, input.priority, input.status, input.external_url]))
          .digest("hex")
      : undefined;
  const posted: Awaited<ReturnType<typeof insertMessageWithRuns>>[] = [];
  let updated: MessageView | undefined;
  const result = await deps.db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.orgId, orgId),
          eq(channels.id, channelId),
          eq(channels.layout, "forum"),
          eq(channels.kind, "channel"),
          isNull(channels.archivedAt),
        ),
      );
    if (!channel) throw new NotFoundError();
    const rootKey = await claim(tx, p, channelId, externalId);
    const insert = async (text: string, threadId: string | null, forumAgents: string[], forum?: ForumPost) => {
      await consumeIntegration(deps.rateLimiter, p.appId, [
        ["pm", INTEGRATION_RATE.postsMinute],
        ["pd", INTEGRATION_RATE.postsDay],
      ]);
      const saved = await insertMessageWithRuns(
        tx,
        {
          ...scope,
          threadId,
          author: { type: "app", appId: p.appId },
          origin: "integration",
          body: text,
          forumAgents,
          meta: { app: { id: p.appId, name: p.name, color: p.color }, readOutside: true, ...(forum ? { forum } : {}) },
        },
        { startRuns: true },
      );
      posted.push(saved);
      return saved.message.id;
    };
    if (!rootKey.id) {
      if (!("title" in input)) throw new NotFoundError();
      const post = {
        ...newForumPost(input),
        externalId,
        sourceDigest,
        externalUrl: input.external_url,
        status: input.status,
        resolvePending: false,
      };
      const ai = await forumRules(tx, scope, post, "created");
      const id = await insert(body, null, ai, post);
      await rootKey.finish(id);
      return { channel_id: channelId, post_id: id };
    }
    const id = rootKey.id;
    const { root, post } = await lockForumPost(tx, scope, id);
    if (root.authorType !== "app" || appAuthorOf(root.meta)?.id !== p.appId || post.externalId !== externalId)
      throw new NotFoundError();
    const result = { channel_id: channelId, post_id: id };
    if ("idempotency_key" in input) {
      const reply = await claim(tx, p, channelId, externalId, input.idempotency_key);
      if (reply.id) return { ...result, reply_id: reply.id };
      const ai = await forumRules(tx, scope, post, "replied");
      const replyId = await insert(body, id, ai);
      await reply.finish(replyId);
      if (JSON.stringify(post) !== JSON.stringify(root.meta.forum)) updated = await saveForumPost(tx, scope, id, post);
      return { ...result, reply_id: replyId };
    }
    if (post.sourceDigest === sourceDigest) return result;
    post.sourceDigest = sourceDigest;
    const before = post.status;
    post.title = input.title;
    post.tags = [...new Set(input.tags)];
    post.priority = input.priority;
    post.externalUrl = input.external_url;
    post.status = input.status === "open" && before === "in_progress" ? before : input.status;
    if (input.status === "resolved") {
      post.resolvePending = false;
      delete post.requestId;
    }
    if (before === "resolved" && input.status === "open") post.solutionId = null;

    const event = before !== "resolved" && post.status === "resolved" ? "resolved" : "updated";
    const ai = await forumRules(tx, scope, post, event);
    updated = await saveForumPost(tx, scope, id, post, body);
    if (ai.length) await insert(`Forum automation (${event})`, id, ai);
    return result;
  });
  if (updated) await publishMessageCreated(deps.pubsub, updated, { activity: false });
  for (const item of posted) await announceAppPost(deps, p, item);
  return result;
}
