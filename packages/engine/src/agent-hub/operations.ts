import { maskSecretFields, type PubSub } from "@agenteschat/adapters";
import { and, type Database, eq, schema } from "@agenteschat/db";
import { z } from "zod";
import { sha256 } from "../crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishMessageCreated } from "../events";
import {
  approvalRequest,
  approvalSchema,
  operationIdSchema,
  prepareApproval,
  transitionApproval,
  validateApproval,
} from "../external-agents/approvals";
import type { ExternalAgentPrincipal } from "../external-agents/principal";
import { wakeById } from "../external-agents/wakes";
import { insertMessage, type MessageView, messageView } from "../messages";
import { enqueue } from "../outbox";
import { redactCredentials } from "../tool-detail";
import type { ToolGateway } from "../tools/gateway";
import { canonicalJson as canonical } from "../tools/json-schema";
import { checkPrincipal } from "./catalog";
import { authorizeBinding, validArguments } from "./core";
import { executeWorkspace } from "./gateway";
import {
  auditOperation,
  changeOperation,
  lockOperation,
  OPERATION_EXPIRY,
  type Operation,
  unavailable,
} from "./operation-store";

const {
  agentHubOperations: operations,
  externalApprovals: cards,
  agentHubInstallations: installations,
  agents,
} = schema;
type Deps = { db: Database; pubsub: PubSub; tools: ToolGateway };
type Action = "create" | "get" | "claim" | "execute" | "finish";
type Scope = Pick<Operation, "orgId" | "agentId" | "operationId">;
const proposal = z.strictObject({
  operation_id: operationIdSchema,
  wake_id: z.uuid(),
  message_id: z.uuid(),
  binding_id: z.uuid(),
  revision: z.int().positive().max(2147483647),
  tool: z.string().min(1).max(256),
  arguments: z.record(z.string(), z.unknown()),
});
type Proposal = z.infer<typeof proposal>;
const receipt = z.strictObject({
  claim_id: z.uuid(),
  status: z.enum(["completed", "failed", "unknown"]),
  receipt_id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,256}$/),
});
type Receipt = z.infer<typeof receipt>;
const invalid = () => new ValidationError("Invalid operation", "invalid_operation");

function checkPayload(value: unknown, depth = 0): void {
  if (
    depth > 48 ||
    (typeof value === "number" && !Number.isFinite(value)) ||
    (typeof value === "string" && value.includes("\0"))
  )
    throw invalid();
  if (value && typeof value === "object")
    for (const [key, v] of Object.entries(value)) {
      if (key.includes("\0") || key === "__proto__") throw invalid();
      checkPayload(v, depth + 1);
    }
}
function fromRow(row: Operation): Proposal {
  if (!row.payload) throw unavailable();
  const input = {
    operation_id: row.operationId,
    wake_id: row.wakeId,
    message_id: row.messageId,
    binding_id: row.bindingId,
    revision: row.revision,
    tool: row.tool,
    arguments: row.payload,
  };
  if (sha256(canonical(input)) !== row.digest) throw unavailable();
  return input;
}
function response(row: Operation) {
  const pending = row.state === "pending_approval";
  return {
    status: pending ? 202 : 200,
    body: {
      operation_id: row.operationId,
      state: row.state,
      ...(pending ? { expires_in: Math.max(0, Math.ceil((row.expiresAt.getTime() - Date.now()) / 1000)) } : {}),
      ...(row.receiptId ? { receipt_id: row.receiptId } : {}),
    },
  };
}
async function cardFor(db: Database, key: Scope) {
  const [row] = await db
    .select()
    .from(cards)
    .where(and(eq(cards.orgId, key.orgId), eq(cards.agentId, key.agentId), eq(cards.operationId, key.operationId)))
    .for("update");
  return row;
}
async function authorize(db: Database, p: Pick<Operation, "orgId" | "agentId">, input: Proposal) {
  const wake = await wakeById(db, input.wake_id);
  if (
    !wake ||
    wake.orgId !== p.orgId ||
    wake.agentId !== p.agentId ||
    wake.view.message_id !== input.message_id ||
    wake.view.author.type !== "person"
  )
    throw new NotFoundError();
  const { access, postId, threadId } = await approvalRequest(db, p, input.message_id, undefined, true);
  const requesterId = access.actor_id,
    channelId = access.channel_id;
  if (
    wake.view.author.id !== requesterId ||
    wake.view.conversation_id !== channelId ||
    (wake.view.thread_root_id ?? input.message_id) !== postId
  )
    throw new ForbiddenError();
  const binding = await authorizeBinding(
    db,
    p,
    { userId: requesterId, channelId, messageId: input.message_id },
    input.binding_id,
  );
  if (!binding) return { requesterId, binding: null };
  if (
    !binding.active ||
    binding.revision !== input.revision ||
    binding.name !== input.tool ||
    binding.bindingId !== input.binding_id
  )
    throw unavailable();
  if (!validArguments(binding.inputSchema, input.arguments)) throw invalid();
  const ownerRequired =
    binding.source === "workspace" && (binding.effect !== "read" || binding.config.requiresApproval === true);
  if (ownerRequired) {
    const [owner] = await db
      .select({ id: agents.ownerUserId })
      .from(agents)
      .where(and(eq(agents.orgId, p.orgId), eq(agents.id, p.agentId)))
      .for("share");
    if (owner?.id !== requesterId) throw new ForbiddenError();
  }
  const approval = ownerRequired || binding.decision === "approve";
  if (approval && !access.private) throw new ForbiddenError();
  const roleIds = [...binding.roleIds].sort();
  const policyHash =
    binding.policyVersion +
    ":" +
    sha256(
      canonical({
        approval,
        roleIds,
        requesterId,
        channelId,
        postId,
        source: binding.source,
        config: binding.config,
        revision: binding.revision,
      }),
    );
  return { binding, requesterId, channelId, threadId, postId, approval, roleIds, policyHash };
}
export async function revalidateDecision(db: Database, row: Operation) {
  const auth = await authorize(db, row, fromRow(row));
  if (!auth.binding || !auth.approval || auth.policyHash !== row.policyHash || auth.requesterId !== row.requesterId)
    throw unavailable();
}

function cardInput(input: Proposal, postId: string, roleIds: string[], source: string) {
  const parsed = approvalSchema.safeParse({
    operation_id: input.operation_id,
    title: input.tool,
    preview: JSON.stringify({ source, thread: postId, arguments: input.arguments }, null, 2),
    role_ids: roleIds,
  });
  if (!parsed.success) throw invalid();
  return parsed.data;
}
async function create(
  db: Database,
  p: ExternalAgentPrincipal,
  input: Proposal,
  digest: string,
  principal: string,
  version: number,
) {
  const auth = await authorize(db, p, input);
  const expiresAt = new Date(Date.now() + 900_000);
  const { binding, requesterId } = auth;
  const state = !binding ? "denied" : auth.approval ? "pending_approval" : "ready";
  const [row] = await db
    .insert(operations)
    .values({
      orgId: p.orgId,
      agentId: p.agentId,
      operationId: input.operation_id,
      principal,
      wakeId: input.wake_id,
      messageId: input.message_id,
      bindingId: input.binding_id,
      revision: input.revision,
      tool: input.tool,
      source: binding?.source ?? "unknown",
      requesterId,
      digest,
      payload: binding ? input.arguments : null,
      policyHash: auth.policyHash ?? String(version),
      state,
      expiresAt,
    })
    .returning();
  if (!row) throw unavailable();
  let message: MessageView | undefined;
  if (binding && auth.approval) {
    const card = await prepareApproval(
      db,
      p,
      input.message_id,
      auth.channelId,
      auth.threadId,
      cardInput(input, auth.postId, auth.roleIds, binding.source),
      expiresAt,
    );
    if (!card.save || card.meta?.requester_id !== requesterId) throw unavailable();
    const posted = await insertMessage(db, {
      orgId: p.orgId,
      channelId: auth.channelId,
      threadId: auth.threadId,
      author: { type: "agent", agentId: p.agentId, runId: null, hop: 1, stretchId: null },
      body: "Review this operation",
      meta: { approval: card.meta, external: {} },
    });
    await card.save(posted.id);
    message = messageView(posted);
  }
  if (binding)
    await enqueue(db, {
      orgId: p.orgId,
      kind: OPERATION_EXPIRY,
      payload: { agentId: p.agentId, operationId: input.operation_id },
      runAt: expiresAt,
    });
  await auditOperation(db, row);
  return { row, message };
}
async function expire(db: Database, row: Operation) {
  const card = await cardFor(db, row);
  const message =
    card?.managed && ["pending", "approved"].includes(card.status)
      ? await transitionApproval(db, card, "expired")
      : null;
  return { row: await changeOperation(db, row, "expired"), message };
}
export async function expireOperation(deps: Pick<Deps, "db" | "pubsub">, key: Scope) {
  const message = await deps.db.transaction(async (tx) => {
    const db = tx as Database;
    const row = await lockOperation(db, key);
    if (!row || !["pending_approval", "ready"].includes(row.state)) return null;
    return (await expire(db, row)).message;
  });
  if (message) await publishMessageCreated(deps.pubsub, message, { activity: false });
}
async function finish(db: Database, row: Operation, r: Receipt) {
  if (!row.claimId || row.claimId !== r.claim_id) throw unavailable();
  if (row.state === r.status && row.receiptId === r.receipt_id) return { row, message: null };
  if (row.state !== "claimed") throw unavailable();
  const card = await cardFor(db, row);
  const message = card?.managed && card.status === "claimed" ? await transitionApproval(db, card, r.status) : null;
  return { row: await changeOperation(db, row, r.status, { receiptId: r.receipt_id }), message };
}

const workspaceConfig = z.object({
  connectionId: z.string().min(1),
  name: z.string().min(1),
  revisionHash: z.string().min(1),
});
type Work = Parameters<typeof executeWorkspace>[2];
type Result = { row: Operation; message?: MessageView | null; work?: Work; claimed?: boolean; error?: Error };
async function claim(db: Database, p: ExternalAgentPrincipal, row: Operation, action: Action): Promise<Result> {
  if (row.state !== "ready" || row.source !== (action === "execute" ? "workspace" : "agent")) throw unavailable();
  const input = fromRow(row);
  const card = await cardFor(db, row);
  const auth = await authorize(db, p, input);
  if (
    !auth.binding ||
    auth.policyHash !== row.policyHash ||
    auth.requesterId !== row.requesterId ||
    auth.binding.source !== row.source
  ) {
    const message = card?.managed && card.status === "approved" ? await transitionApproval(db, card, "rejected") : null;
    return { row: await changeOperation(db, row, "denied"), message, error: unavailable() };
  }
  if (auth.approval) {
    if (
      !card?.managed ||
      card.status !== "approved" ||
      card.decidedBy !== row.requesterId ||
      card.sourceMessageId !== row.messageId
    )
      throw unavailable();
    await validateApproval(db, card);
  } else if (card) throw unavailable();
  const work =
    action === "execute"
      ? {
          orgId: p.orgId,
          agentId: p.agentId,
          requesterId: row.requesterId,
          channelId: auth.channelId,
          threadRootId: auth.postId,
          messageId: row.messageId,
          ...workspaceConfig.parse(auth.binding.config),
          arguments: input.arguments,
          operationId: row.operationId,
          approved: auth.approval,
        }
      : undefined;
  const message = card ? await transitionApproval(db, card, "claimed") : null;
  return {
    row: await changeOperation(db, row, "claimed", { claimId: crypto.randomUUID() }),
    message,
    work,
    claimed: true,
  };
}

// Commit the claim before contacting a connector. Neither a lost HTTP reply
// nor a provider timeout ever returns an operation to the ready queue.
export async function handleOperation(
  deps: Deps,
  p: ExternalAgentPrincipal,
  action: Action,
  id: string | undefined,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const input = action === "create" ? proposal.parse(body) : undefined;
  const completion = action === "finish" ? receipt.parse(body) : undefined;
  if (action === "claim" || action === "execute") z.strictObject({}).parse(body);
  const key = { orgId: p.orgId, agentId: p.agentId, operationId: operationIdSchema.parse(input?.operation_id ?? id) };
  const principal = sha256(canonical([p.principal, p.grantGeneration]));
  if (input) checkPayload(input.arguments);
  const digest = input ? sha256(canonical(input)) : "";
  if (input && canonical(maskSecretFields(input.arguments, redactCredentials)) !== canonical(input.arguments))
    throw invalid();
  const result = await deps.db.transaction(async (tx): Promise<Result> => {
    const db = tx as Database;
    if (!p.scopes.includes("read")) throw new ForbiddenError();
    await checkPrincipal(db, p, action !== "get");
    const row = await lockOperation(db, key);
    if (!row) {
      if (!input) throw new NotFoundError();
      if (await cardFor(db, key)) throw unavailable();
      const [installation] = await db
        .select({ version: installations.policyVersion })
        .from(installations)
        .where(and(eq(installations.orgId, p.orgId), eq(installations.agentId, p.agentId)));
      if (!installation) throw new ForbiddenError();
      return create(db, p, input, digest, principal, installation.version);
    }
    if (row.principal !== principal) throw new NotFoundError();
    if (input && digest !== row.digest) throw unavailable();
    if (["pending_approval", "ready"].includes(row.state) && row.expiresAt.getTime() <= Date.now()) {
      return { ...(await expire(db, row)), error: input || action === "get" ? undefined : unavailable() };
    }
    if (input || action === "get") return { row };
    if (completion) {
      if (row.source !== "agent") throw unavailable();
      return finish(db, row, completion);
    }
    return claim(db, p, row, action);
  });
  const { row, message, work } = result;
  // A notification failure after commit must never strand a new claim.
  if (message) await publishMessageCreated(deps.pubsub, message, { activity: !!input }).catch(() => {});
  if (result.error) throw result.error;
  if (!result.claimed || !row.claimId) return action === "get" ? { ...response(row), status: 200 } : response(row);
  const remaining = Math.floor(
    (Math.min(row.expiresAt.getTime(), row.updatedAt.getTime() + 30_000) - Date.now()) / 1000,
  );
  if (!work) {
    if (remaining < 1) throw unavailable();
    return { status: 200, body: { ...response(row).body, claim_id: row.claimId, start_within: remaining } };
  }
  const claimId = row.claimId;
  let outcome: Receipt;
  try {
    if (remaining < 1) throw unavailable();
    const executed = await executeWorkspace(deps.db, deps.tools, work);
    outcome = receipt.parse({ claim_id: claimId, status: executed.status, receipt_id: executed.receipt_id });
  } catch {
    outcome = { claim_id: claimId, status: "unknown", receipt_id: crypto.randomUUID() };
  }
  const finished = await deps.db.transaction(async (tx) => {
    const db = tx as Database;
    const current = await lockOperation(db, key);
    if (!current) throw new NotFoundError();
    return finish(db, current, outcome);
  });
  if (finished.message) await publishMessageCreated(deps.pubsub, finished.message, { activity: false });
  return response(finished.row);
}
