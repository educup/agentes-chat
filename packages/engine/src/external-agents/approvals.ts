import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, eq, isNull, schema, sql } from "@agenteschat/db";
import { z } from "zod";
import { canTalkTo, speakerOf } from "../audience";
import { isChannelMember, requireChannelAccess } from "../channels";
import { sha256 } from "../crypto";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { publishMessageCreated } from "../events";
import { messageView } from "../messages";
import { can } from "../organizations";
import { enqueue } from "../outbox";
import { heldMessageSql } from "../personal-agents/admit";
import { standingRefusal } from "../standing";
import { redactCredentials } from "../tool-detail";
import { principalStillLive } from "./events";
import type { ExternalAgentPrincipal } from "./principal";
import { externalReadable, externalReadsSql } from "./reach";

const { externalApprovals: approvals, messages, agents } = schema;
type Row = typeof approvals.$inferSelect;
type Scope = Pick<Row, "orgId" | "agentId">;
type Deps = { db: Database; pubsub: PubSub };
export const EXPIRE_EXTERNAL_APPROVAL = "external_agent.expire_approval";
export const operationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const plain = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !!s.trim() && !s.includes("\0") && redactCredentials(s) === s);
export const approvalSchema = z.strictObject({
  operation_id: operationIdSchema,
  title: plain(120),
  preview: plain(5000),
  role_ids: z.array(z.uuid().toLowerCase()).min(1).max(32),
});
export type Proposal = z.infer<typeof approvalSchema>;
const operation = (p: Scope, id: string) =>
  and(eq(approvals.orgId, p.orgId), eq(approvals.agentId, p.agentId), eq(approvals.operationId, id));
const conflict = () => new ConflictError("This action is no longer available. Prepare a new action.");
async function live(db: Database, p: ExternalAgentPrincipal) {
  if (!p.scopes.includes("write") || !(await principalStillLive(db, p))) throw new ForbiddenError();
}
async function readable(db: Database, p: Scope, id: string, requester: string | null = null) {
  const [m] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, id),
        eq(messages.orgId, p.orgId),
        externalReadable(p.agentId, requester),
        sql`not ${heldMessageSql(sql`${messages}`)}`,
        externalReadsSql(sql`${p.agentId}::uuid`, sql`${messages.channelId}`),
      ),
    )
    .for("update");
  if (!m) throw new NotFoundError();
  return m;
}
async function request(db: Database, p: Scope, id: string, roles?: string[]) {
  const source = await readable(db, p, id);
  const actor = source.authorUserId;
  if (!actor || source.authorType !== "person" || source.origin !== "app" || source.meta.readOutside === true)
    throw new ForbiddenError();
  const { membership, channel } = await requireChannelAccess(db, actor, p.orgId, source.channelId);
  const privateChannel = channel.kind === "dm" || (channel.kind === "channel" && channel.visibility === "private");
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, p.agentId),
        eq(agents.orgId, p.orgId),
        eq(agents.external, true),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        isNull(agents.adminHoldAt),
      ),
    );
  if (
    !agent ||
    !can(membership, "post") ||
    !can(membership, "talk_to_agents") ||
    !canTalkTo(agent, actor, speakerOf(membership)) ||
    !(await isChannelMember(db, p.orgId, channel.id, actor)) ||
    (await standingRefusal(db, p.orgId, p.agentId, { fresh: true }))
  )
    throw new ForbiddenError();
  if (roles && (!privateChannel || !roles.some((id) => membership.roleIds.includes(id)) || source.editedAt))
    throw new ForbiddenError();
  const root = source.threadId ? await readable(db, p, source.threadId) : source;
  if (root.threadId || root.channelId !== source.channelId) throw new ForbiddenError();
  return {
    access: { actor_id: actor, role_ids: membership.roleIds, channel_id: channel.id, private: privateChannel },
    postId: root.id,
    threadId: source.threadId ?? (channel.kind === "dm" ? null : source.id),
  };
}
export async function getRequestAccess(db: Database, p: ExternalAgentPrincipal, id: string) {
  return db.transaction(async (tx) => (await request(tx as Database, p, id)).access);
}

// Keep the preview on the message alone so deleting it erases the words.
const digest = (title: string, preview: string) => sha256(JSON.stringify([title, preview]));
export async function prepareApproval(
  db: Database,
  p: ExternalAgentPrincipal,
  sourceMessageId: string,
  channelId: string,
  threadId: string | null,
  input: Proposal,
) {
  await live(db, p);
  const { access, postId, threadId: expected } = await request(db, p, sourceMessageId, input.role_ids);
  if (channelId !== access.channel_id || threadId !== expected) throw conflict();
  const { operation_id, title, preview, role_ids } = input;
  const [prior] = await db.select().from(approvals).where(operation(p, operation_id));
  const hash = digest(title, preview);
  if (prior) {
    if (
      prior.sourceMessageId !== sourceMessageId ||
      prior.channelId !== channelId ||
      prior.postId !== postId ||
      prior.requesterId !== access.actor_id ||
      prior.digest !== hash ||
      prior.roleIds.join() !== role_ids.join()
    )
      throw conflict();
    return { duplicate: prior.messageId, requester: prior.requesterId } as const;
  }
  const expiresAt = new Date(Date.now() + 900_000);
  return {
    meta: {
      operation_id,
      title,
      preview,
      requester_id: access.actor_id,
      expires_at: expiresAt.toISOString(),
      status: "pending",
    },
    async save(messageId: string) {
      await db.insert(approvals).values({
        orgId: p.orgId,
        agentId: p.agentId,
        channelId,
        postId,
        sourceMessageId,
        messageId,
        requesterId: access.actor_id,
        roleIds: role_ids,
        digest: hash,
        operationId: operation_id,
        expiresAt,
      });
      await enqueue(db, { orgId: p.orgId, kind: EXPIRE_EXTERNAL_APPROVAL, payload: { messageId }, runAt: expiresAt });
    },
  } as const;
}

async function validate(db: Database, row: Row) {
  const { access, postId, threadId } = await request(db, row, row.sourceMessageId, row.roleIds);
  const reply = await readable(db, row, row.messageId, row.requesterId);
  const card = reply.meta.approval as Record<string, unknown> | undefined;
  if (
    access.actor_id !== row.requesterId ||
    access.channel_id !== row.channelId ||
    postId !== row.postId ||
    reply.channelId !== row.channelId ||
    reply.threadId !== threadId ||
    reply.authorAgentId !== row.agentId ||
    reply.editedAt ||
    card?.operation_id !== row.operationId ||
    card.requester_id !== row.requesterId ||
    card.status !== row.status ||
    card.expires_at !== row.expiresAt.toISOString() ||
    typeof card.title !== "string" ||
    typeof card.preview !== "string" ||
    digest(card.title, card.preview) !== row.digest
  )
    throw new ForbiddenError();
  return { role_ids: access.role_ids, title: card.title, preview: card.preview };
}

// Every transition holds the operation lock. Check the deadline again after waiting for message locks.
async function transition(
  db: Database,
  row: Row,
  status: "expired" | "approved" | "rejected" | "claimed" | "completed" | "failed" | "unknown",
) {
  const [changed] = await db
    .update(approvals)
    .set({
      status,
      ...(status === "expired"
        ? {}
        : status === "claimed"
          ? { claimedAt: new Date() }
          : row.status === "pending"
            ? { decidedBy: row.requesterId, decidedAt: new Date() }
            : { finishedAt: new Date() }),
    })
    .where(
      and(
        operation(row, row.operationId),
        eq(approvals.status, row.status),
        row.status === "claimed"
          ? undefined
          : status === "expired"
            ? sql`${approvals.expiresAt} <= clock_timestamp()`
            : sql`${approvals.expiresAt} > clock_timestamp()`,
      ),
    )
    .returning({ id: approvals.messageId });
  if (!changed) throw conflict();
  const [message] = await db
    .update(messages)
    .set({ meta: sql`jsonb_set(${messages.meta},'{approval,status}',to_jsonb(${status}::text))` })
    .where(
      and(
        eq(messages.orgId, row.orgId),
        eq(messages.channelId, row.channelId),
        eq(messages.id, row.messageId),
        eq(messages.authorAgentId, row.agentId),
        isNull(messages.deletedAt),
        sql`${messages.meta}->'approval'->>'operation_id' = ${row.operationId}`,
      ),
    )
    .returning();
  return message ? messageView(message) : null;
}
async function publish(deps: Deps, message: ReturnType<typeof messageView> | null) {
  if (message) await publishMessageCreated(deps.pubsub, message, { activity: false });
}
export async function expireExternalApproval(deps: Deps, orgId: string, messageId: string) {
  const message = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.orgId, orgId), eq(approvals.messageId, messageId)))
      .for("update");
    if (!row || !["pending", "approved"].includes(row.status)) return null;
    return transition(tx as Database, row, "expired");
  });
  await publish(deps, message);
}
export async function decideExternalApproval(
  deps: Deps,
  input: {
    orgId: string;
    channelId: string;
    messageId: string;
    userId: string;
    operation_id: string;
    decision: "approve" | "reject";
  },
) {
  const status = input.decision === "approve" ? "approved" : "rejected";
  const message = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, input.orgId),
          eq(approvals.channelId, input.channelId),
          eq(approvals.messageId, input.messageId),
          eq(approvals.operationId, input.operation_id),
          eq(approvals.requesterId, input.userId),
        ),
      )
      .for("update");
    if (!row) throw new NotFoundError();
    if (row.status !== "pending") throw conflict();
    await validate(tx as Database, row);
    return transition(tx as Database, row, status);
  });
  await publish(deps, message);
  return { status };
}
export async function claimApproval(deps: Deps, p: ExternalAgentPrincipal) {
  const claimed = await deps.db.transaction(async (tx) => {
    const db = tx as Database;
    await live(db, p);
    const candidates = await db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, p.orgId),
          eq(approvals.agentId, p.agentId),
          eq(approvals.status, "approved"),
          sql`${approvals.expiresAt}>clock_timestamp()`,
        ),
      )
      .orderBy(approvals.decidedAt)
      .for("update", { skipLocked: true });
    for (const row of candidates) {
      if (row.decidedBy !== row.requesterId) continue;
      try {
        const content = await validate(db, row);
        const message = await transition(db, row, "claimed");
        return {
          message,
          approval: {
            operation_id: row.operationId,
            requester_id: row.requesterId,
            approver_id: row.decidedBy,
            channel_id: row.channelId,
            post_id: row.postId,
            message_id: row.messageId,
            source_message_id: row.sourceMessageId,
            ...content,
          },
        };
      } catch (error) {
        if (!(error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof ConflictError))
          throw error;
      }
    }
    return null;
  });
  if (claimed) await publish(deps, claimed.message);
  return { approval: claimed?.approval ?? null };
}
export async function finishApproval(
  deps: Deps,
  p: ExternalAgentPrincipal,
  id: string,
  status: "completed" | "failed" | "unknown",
) {
  const message = await deps.db.transaction(async (tx) => {
    await live(tx as Database, p);
    const [row] = await tx.select().from(approvals).where(operation(p, id)).for("update");
    if (!row) throw new NotFoundError();
    if (row.status === status) return null;
    if (row.status !== "claimed") throw conflict();
    return transition(tx as Database, row, status);
  });
  await publish(deps, message);
  return { status };
}
