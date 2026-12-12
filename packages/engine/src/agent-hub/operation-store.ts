import { and, type Database, eq, schema, sql } from "@agenteschat/db";
import { recordAudit } from "../audit";
import { ConflictError } from "../errors";
import { enqueue } from "../outbox";

export const OPERATION_EXPIRY = "agent_hub.expire";
export const APPROVAL_DECISION = "agent_hub.decision";
const operations = schema.agentHubOperations;
export type Operation = typeof operations.$inferSelect;
type Key = Pick<Operation, "orgId" | "agentId" | "operationId">;
export const matchesOperation = (key: Key) =>
  and(
    eq(operations.orgId, key.orgId),
    eq(operations.agentId, key.agentId),
    eq(operations.operationId, key.operationId),
  );
export async function lockOperation(db: Database, key: Key) {
  const [row] = await db.select().from(operations).where(matchesOperation(key)).for("update");
  return row;
}
export const unavailable = () => new ConflictError("Operation unavailable", "operation_conflict");

export async function auditOperation(db: Database, row: Operation, person = false) {
  const policyVersion = Number(row.policyHash.split(":")[0]);
  await db.insert(schema.agentHubActivity).values({
    orgId: row.orgId,
    agentId: row.agentId,
    action: "operation",
    actorId: row.requesterId,
    bindingId: row.bindingId,
    decision: row.state,
    policyVersion,
  });
  await recordAudit(db, {
    orgId: row.orgId,
    actor: person ? { type: "person", id: row.requesterId } : { type: "agent", id: row.agentId },
    action: "agent_hub.operation",
    target: { type: "agent", id: row.agentId },
    details: {
      agentId: row.agentId,
      operationId: row.operationId,
      bindingId: row.bindingId,
      revision: row.revision,
      source: row.source,
      decision: row.state,
      policyVersion,
      policyHash: row.policyHash,
    },
  });
}

// The guarded write is the commit point for a decision or claim. A worker can
// wait on a message lock long enough for an otherwise valid approval to expire.
export async function changeOperation(
  db: Database,
  row: Operation,
  state: string,
  fields?: { claimId?: string; receiptId?: string },
) {
  const [updated] = await db
    .update(operations)
    .set({
      state,
      updatedAt: new Date(),
      ...fields,
      ...(state === "ready" ? {} : { payload: null }),
    })
    .where(
      and(
        matchesOperation(row),
        eq(operations.state, row.state),
        state === "expired"
          ? sql`${operations.expiresAt} <= clock_timestamp()`
          : state === "claimed" || state === "ready"
            ? sql`${operations.expiresAt} > clock_timestamp()`
            : undefined,
      ),
    )
    .returning();
  if (!updated) throw unavailable();
  const decision = row.state === "pending_approval";
  await auditOperation(db, updated, decision && (state === "ready" || state === "cancelled"));
  if (decision)
    await enqueue(db, {
      orgId: row.orgId,
      kind: APPROVAL_DECISION,
      payload: { agentId: row.agentId, operationId: row.operationId, state, id: crypto.randomUUID() },
    });
  return updated;
}
