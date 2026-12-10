import { type BlobStoreResolver, chatActivityTopic, type PubSub } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, or, schema, sql } from "@agenteschat/db";
import { redactQuotedPassages } from "@agenteschat/ui/markdown";
import { ARTIFACT_TRASH_DAYS, purgeMessageArtifacts } from "./artifacts";
import { recordAudit } from "./audit";
import { UUID } from "./authority";
import { managesChannel, requireChannelAccess } from "./channels";
import { isConfidential } from "./confidential";
import { personAgentDmKey } from "./dms";
import { ForbiddenError, NotFoundError } from "./errors";
import { publishChannelEvent, publishListChanged, publishUserEvent } from "./events";
import { readableBody, voiceOf } from "./message-preview";
import { fileIdsOf, getMessage, type Message, messageView, type QuoteRef } from "./messages";
import { notificationSnippet, notificationView } from "./notifications";
import { can } from "./organizations";
import { enqueue, enqueueBatch } from "./outbox";
import { personalAgentOwners, personalInternalCard, requirePersonalCardRead } from "./personal-agents/activity";
import { redactEndedMessageRuns } from "./run-message-sources";
import { autoThreadTitle } from "./threads";
import { dropMessageVoice } from "./voice";

const { messages, artifacts, artifactVersions, contextItems, contextProposals, searchDocuments, threads } = schema;

export const MESSAGE_CLEANUP_JOB = "message.cleanup";

/**
 * Files created here by the sender and only attached to this message. A file with another live attachment, a
 * separate sharing audience, a folder or newer versions belongs to the Drive as well and keeps its own lifecycle.
 */
async function removeAttachments(tx: Executor, m: Message, now: Date): Promise<string[]> {
  const ids = fileIdsOf(m.meta).filter((id) => UUID.test(id));
  if (!ids.length) return [];
  const owned =
    m.authorType === "person" && m.authorUserId
      ? and(eq(artifacts.createdByType, "person"), eq(artifacts.createdById, m.authorUserId))
      : m.authorType === "agent" && m.authorAgentId && m.agentRunId
        ? and(
            eq(artifacts.createdByType, "agent"),
            eq(artifacts.createdById, m.authorAgentId),
            sql`exists (select 1 from ${artifactVersions} v where v.org_id = ${artifacts.orgId}
              and v.artifact_id = ${artifacts.id} and v.version = 1 and v.run_id = ${m.agentRunId}::uuid)`,
          )
        : null;
  if (!owned) return [];
  const gone = await tx
    .update(artifacts)
    .set({
      deletedAt: new Date(now.getTime() - ARTIFACT_TRASH_DAYS * 86_400_000 - 1000),
      title: "",
      excerpt: "",
    })
    .where(
      and(
        eq(artifacts.orgId, m.orgId),
        eq(artifacts.channelId, m.channelId),
        inArray(artifacts.id, ids),
        owned,
        eq(artifacts.share, "conversation"),
        isNull(artifacts.folderId),
        isNull(artifacts.conversationChannelId),
        isNull(artifacts.deletedAt),
        eq(artifacts.currentVersion, 1),
        or(eq(artifacts.kind, "file"), eq(artifacts.inDrive, false)),
        sql`not exists (select 1 from ${messages} other
          where other.org_id = ${m.orgId}::uuid and other.id <> ${m.id}::uuid and other.deleted_at is null
          and other.meta->'artifacts' @> jsonb_build_array(jsonb_build_object('id', ${artifacts.id}::text)))`,
      ),
    )
    .returning({ id: artifacts.id });
  return gone.map((row) => row.id);
}

/** Deletes one message for everyone who can read the conversation, with no age limit. */
export async function deleteMessage(deps: { db: Database; pubsub: PubSub }, userId: string, orgId: string, id: string) {
  const { db, pubsub } = deps;
  const found = await getMessage(db, orgId, id);
  if (!found) throw new NotFoundError("Message not found");
  const { channel, membership } = await requireChannelAccess(db, userId, orgId, found.channelId);
  // A personal agent's private card exists only for its owner (ADR 0283): others can neither find nor delete it.
  await requirePersonalCardRead(db, orgId, found, userId);
  const privateCard =
    !!found.authorAgentId &&
    personalInternalCard(found.meta) &&
    (await personalAgentOwners(db, orgId, [found.authorAgentId])).has(found.authorAgentId);
  if (
    found.authorUserId !== userId &&
    !can(membership, "administrator") &&
    !(channel.kind === "channel" && (await managesChannel(db, membership, userId, channel))) &&
    // Personal-agent owner rights in a human DM are a separate policy from this direct conversation.
    !(channel.kind === "dm" && found.authorAgentId && channel.dmKey === personAgentDmKey(userId, found.authorAgentId))
  ) {
    throw new ForbiddenError();
  }

  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const attachments = fileIdsOf(found.meta).filter((file) => UUID.test(file));
    if (attachments.length) {
      await tx
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, attachments)))
        .orderBy(artifacts.id)
        .for("update");
    }
    const rootId = found.threadId ?? id;
    if (found.threadId) {
      // Thread assessment locks its sources in this order before writing an inferred title.
      await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), inArray(messages.id, [id, rootId])))
        .orderBy(messages.id)
        .for("update");
    }
    const [deleted] = await tx
      .update(messages)
      .set({
        deletedAt: now,
        body: "",
        meta: { messageDeleted: true, ...(privateCard ? { personalCardDeleted: true } : {}) },
        mentionedUserIds: [],
        mentionedAgentIds: [],
      })
      .where(and(eq(messages.orgId, orgId), eq(messages.id, id), isNull(messages.deletedAt)))
      .returning();
    if (!deleted) {
      const current = await getMessage(tx, orgId, id);
      if (!current) throw new NotFoundError("Message not found");
      return { message: messageView(current), files: [], users: [], rangeRoots: [], notifications: [] };
    }

    const files = await removeAttachments(tx, found, now);
    const voiceId = voiceOf(found.meta)?.clipId;
    const clipId = voiceId && UUID.test(voiceId) ? voiceId : undefined;
    if (clipId) {
      await tx
        .update(schema.voiceClips)
        .set({ text: null, status: "dropped", peaks: [] })
        .where(and(eq(schema.voiceClips.orgId, orgId), eq(schema.voiceClips.id, clipId)));
    }

    // Remove stored excerpts in quotes. The reply's own words and the rest of its sources still belong to its author.
    const citations = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.channelId, found.channelId),
          isNull(messages.deletedAt),
          sql`(${messages.meta}->'replyTo'->>'messageId' = ${id} or ${messages.meta}->'quotes' @> jsonb_build_array(
          jsonb_build_object('source', jsonb_build_object('messageId', ${id}::text))))`,
        ),
      )
      .orderBy(messages.id)
      .for("update");
    const revisedSnippets = new Map<string, string>();
    for (const reply of citations) {
      const { quotes, replyTo, ...meta } = reply.meta;
      const fromDeleted = (q: QuoteRef) => q?.source?.kind === "message" && q.source.messageId === id;
      const list = Array.isArray(quotes) ? (quotes as QuoteRef[]) : [];
      const keep = (q: QuoteRef) => !fromDeleted(q);
      const redacted = redactQuotedPassages(
        typeof meta.sealedBody === "string" ? meta.sealedBody : reply.body,
        list,
        keep,
      );
      const body = typeof meta.sealedBody === "string" ? reply.body : redacted.body;
      if (body !== reply.body) meta.quotesRedacted = true;
      if (body !== reply.body)
        revisedSnippets.set(reply.id, isConfidential(meta) ? "" : notificationSnippet(readableBody(body, meta)));
      if (typeof meta.sealedBody === "string") meta.sealedBody = redacted.body;
      if (Array.isArray(quotes)) meta.quotes = redacted.quotes;
      if (replyTo && (replyTo as { messageId?: string }).messageId !== id) meta.replyTo = replyTo;
      await tx
        .update(messages)
        .set({
          body,
          meta,
          editedAt: sql`greatest(clock_timestamp(), ${messages.editedAt} + interval '1 millisecond')`,
        })
        .where(and(eq(messages.orgId, orgId), eq(messages.id, reply.id)));
    }

    const items = await tx
      .delete(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          or(
            sql`${id}::uuid = any(${contextItems.sourceIds})`,
            sql`${contextItems.evidence} @> jsonb_build_array(jsonb_build_object('ref', ${id}::text))`,
            and(
              eq(contextItems.kind, "thread_summary"),
              eq(contextItems.scopeType, "thread"),
              eq(contextItems.scopeId, found.threadId ?? id),
            ),
            and(
              eq(contextItems.kind, "period_summary"),
              sql`${found.channelId}::uuid = any(${contextItems.channelIds})`,
            ),
          ),
        ),
      )
      .returning({ id: contextItems.id });
    const itemIds = items.map((item) => item.id);
    if (itemIds.length) {
      await tx
        .update(contextProposals)
        .set({ status: "stale", proposedText: "", diff: "", rationale: "" })
        .where(
          and(
            eq(contextProposals.orgId, orgId),
            eq(contextProposals.status, "pending"),
            sql`${contextProposals.itemIds} && ${`{${itemIds.join(",")}}`}::uuid[]`,
          ),
        );
    }
    // An inferred title can repeat any line of its thread. A name explicitly chosen by a person is a separate edit.
    const [thread] = await tx
      .update(threads)
      .set({
        title: sql`case when ${threads.titleAuto} then null else ${threads.title} end`,
        resolvedSuggestedAt: null,
      })
      .where(and(eq(threads.orgId, orgId), eq(threads.rootMessageId, rootId)))
      .returning({ titleAuto: threads.titleAuto });
    if (found.threadId && thread?.titleAuto) {
      await tx
        .update(messages)
        .set({ meta: sql`${messages.meta} #- '{threadStart,title}'` })
        .where(and(eq(messages.orgId, orgId), eq(messages.id, rootId), sql`${messages.meta} ? 'threadStart'`));
    }

    // A range thread's marker can also have copied its first source into its own message body.
    // Older markers have no provenance field, so recognize the exact generated excerpt at the range boundary.
    const rangeRoots = await tx
      .update(messages)
      .set({
        body: "",
        meta: sql`case when ${threads.titleAuto}
          then ${messages.meta} #- '{threadStart,title}' else ${messages.meta} end`,
      })
      .from(threads)
      .where(
        and(
          eq(threads.orgId, orgId),
          eq(messages.orgId, orgId),
          eq(messages.id, threads.rootMessageId),
          isNull(messages.deletedAt),
          or(
            sql`${messages.meta}->'threadStart'->>'autoTitleSourceId' = ${id}`,
            and(
              eq(threads.titleAuto, true),
              eq(threads.contextFirstMessageId, id),
              sql`${messages.meta} ? 'threadStart' and not (${messages.meta}->'threadStart' ? 'autoTitleSourceId')`,
              eq(messages.body, autoThreadTitle(readableBody(found.body, found.meta))),
            ),
          ),
        ),
      )
      .returning({ id: messages.id, channelId: messages.channelId });
    if (rangeRoots.length) {
      await tx
        .update(threads)
        .set({ title: null, resolvedSuggestedAt: null })
        .where(
          and(
            eq(threads.orgId, orgId),
            eq(threads.titleAuto, true),
            inArray(
              threads.rootMessageId,
              rangeRoots.map((root) => root.id),
            ),
          ),
        );
    }

    await tx
      .delete(schema.messagePins)
      .where(and(eq(schema.messagePins.orgId, orgId), eq(schema.messagePins.messageId, id)));
    await tx
      .delete(schema.messageReactions)
      .where(and(eq(schema.messageReactions.orgId, orgId), eq(schema.messageReactions.messageId, id)));
    const scrubbedLabels = [rootId, ...revisedSnippets.keys(), ...rangeRoots.map((root) => root.id)];
    const users = await tx
      .delete(schema.notifications)
      .where(
        and(
          eq(schema.notifications.orgId, orgId),
          or(
            sql`${schema.notifications.source}->>'messageId' = ${id}`,
            sql`${schema.notifications.latest}->>'messageId' = ${id}`,
          ),
        ),
      )
      .returning({ id: schema.notifications.id, userId: schema.notifications.userId });
    const notifications = await tx
      .update(schema.notifications)
      .set({ source: sql`${schema.notifications.source} - 'label'`, updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.notifications.orgId, orgId),
          sql`${schema.notifications.source} ? 'label'`,
          or(
            inArray(sql<string>`${schema.notifications.source}->>'labelMessageId'`, scrubbedLabels),
            and(
              inArray(schema.notifications.kind, ["mention", "thread_reply"]),
              inArray(sql<string>`${schema.notifications.source}->>'threadId'`, scrubbedLabels),
            ),
          ),
        ),
      )
      .returning();
    for (const root of rangeRoots) revisedSnippets.set(root.id, "");
    for (const [messageId, snippet] of revisedSnippets) {
      const updated = await tx
        .update(schema.notifications)
        .set({
          latest: sql`(${schema.notifications.latest} - 'meta')
            || case when ${schema.notifications.latest} ? 'text' then jsonb_build_object('text', ${snippet}::text) else '{}'::jsonb end
            || case when ${schema.notifications.latest} ? 'quote' then jsonb_build_object('quote', left(${snippet}::text, 140)) else '{}'::jsonb end`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(schema.notifications.orgId, orgId),
            sql`coalesce(${schema.notifications.latest}->>'messageId', ${schema.notifications.source}->>'messageId') = ${messageId}`,
            sql`(${schema.notifications.latest} ? 'text' or ${schema.notifications.latest} ? 'quote')`,
          ),
        )
        .returning();
      notifications.push(...updated);
    }

    const refs = [
      { kind: "message", sourceId: id },
      ...citations.map((reply) => ({ kind: "message", sourceId: reply.id })),
      ...rangeRoots.map((root) => ({ kind: "message", sourceId: root.id })),
      ...files.map((sourceId) => ({ kind: "file", sourceId })),
      ...itemIds.map((sourceId) => ({ kind: "context_item", sourceId })),
    ];
    await tx.delete(searchDocuments).where(
      and(
        eq(searchDocuments.orgId, orgId),
        inArray(
          searchDocuments.sourceId,
          refs.map((ref) => ref.sourceId),
        ),
      ),
    );
    await enqueueBatch(
      tx,
      refs.map((payload) => ({ kind: "search.index", orgId, payload })),
    );
    await enqueue(tx, {
      kind: MESSAGE_CLEANUP_JOB,
      orgId,
      payload: { id, files, ...(clipId ? { clipId } : {}) },
      maxAttempts: 240,
    });
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: userId },
      action: "message.deleted",
      target: { type: "message", id },
      channelId: found.channelId,
      // A private card's run keeps its deletion in the owner's audit only (`personalAuditVisibleSql`).
      ...(privateCard && found.agentRunId ? { runId: found.agentRunId } : {}),
      details: { files: files.length },
    });
    return { message: messageView(deleted), files, users, rangeRoots, notifications };
  });

  await publishChannelEvent(pubsub, { type: "message.deleted", channelId: found.channelId, message: result.message });
  for (const root of result.rangeRoots) {
    await publishChannelEvent(pubsub, {
      type: "thread.updated",
      channelId: root.channelId,
      threadId: root.id,
      change: "context",
    });
  }
  // The app may still hold this conversation's last line even without an open channel subscription.
  await pubsub
    .publish(chatActivityTopic, {
      type: "channel.message_deleted",
      channelId: found.channelId,
      threadId: found.threadId,
      // The socket layer sends a private card's placeholder to its owner alone (`privateCardAudience`).
      authorAgentId: found.authorAgentId,
      messageId: id,
      deletedMessage: result.message,
    })
    .catch(() => undefined);
  for (const artifactId of result.files) {
    await publishChannelEvent(pubsub, { type: "artifact.deleted", channelId: found.channelId, artifactId });
  }
  if (result.files.length) await publishListChanged(pubsub, orgId, "artifacts");
  // Each person's inbox is private, even to the other readers of the conversation.
  for (const user of result.users)
    await publishUserEvent(pubsub, orgId, user.userId, { type: "notification.removed", id: user.id, deleted: true });
  for (const notification of new Map(result.notifications.map((n) => [n.id, n])).values())
    await publishUserEvent(pubsub, orgId, notification.userId, {
      type: "notification.upserted",
      notification: notificationView(notification),
      alert: false,
    });
  await publishListChanged(pubsub, orgId, "memory");
  return result.message;
}

/** External blob deletion retries from the outbox. Database read paths are closed before the worker runs. */
export async function cleanDeletedMessage(
  deps: { db: Database; pubsub?: PubSub; blobs?: BlobStoreResolver },
  orgId: string,
  input: { id: string; files: string[]; clipId?: string },
) {
  const m = await getMessage(deps.db, orgId, input.id);
  if (!m?.deletedAt) return;
  await redactEndedMessageRuns(deps.db, orgId, { ...m, deletedAt: m.deletedAt });
  if (!input.files.length && !input.clipId) return;
  if (!deps.blobs) throw new Error("Message storage cleanup is unavailable");
  const storage = { db: deps.db, blobs: deps.blobs };
  await purgeMessageArtifacts(storage, orgId, input.files);
  if (input.clipId) await dropMessageVoice(storage, orgId, input.clipId);
}
