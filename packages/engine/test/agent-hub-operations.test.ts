import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  authenticateExternalAgent,
  createExternalAgent,
  decideExternalApproval,
  postPersonMessage,
  recordWakes,
} from "../src";
import { APPROVAL_DECISION } from "../src/agent-hub/operation-store";
import { expireOperation, handleOperation } from "../src/agent-hub/operations";
import { claimApproval, finishApproval } from "../src/external-agents/approvals";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
async function fixture(decision: "approve" | "allow" = "approve") {
  f = await setup({ chatTools: true });
  const { db, pubsub, tools } = f;
  if (!tools) throw new Error("Missing gateway");
  const orgId = f.org.id,
    channelId = f.general.id,
    userId = f.owner.id;
  const made = await createExternalAgent(
    { db, keyWrappers: [f.keyWrapper], publicUrl: "https://chat.example.com" },
    userId,
    orgId,
    { name: "Case assistant", handle: "cases" },
  );
  const agentId = made.externalAgent.agent.id;
  const scope = { orgId, agentId };
  await db.insert(schema.channelMembers).values({ ...scope, channelId });
  await db.update(schema.channels).set({ visibility: "private" }).where(eq(schema.channels.id, channelId));
  const p = await authenticateExternalAgent(db, `Bearer ${made.token}`);
  if (!p) throw new Error("Missing principal");
  const { id: messageId } = await postPersonMessage({ db, pubsub }, userId, orgId, channelId, {
    body: "@cases prepare a reply",
  });
  const [wakeId] = await db.transaction((tx) =>
    recordWakes(tx, {
      ...scope,
      wakes: [{ messageId, channelId, threadRootId: null, reason: "mention" }],
      hop: 1,
      stretchId: null,
    }),
  );
  const [role] = await db.insert(schema.orgRoles).values({ orgId, name: "Reviewers" }).returning();
  if (!role || !wakeId) throw new Error("Missing fixture");
  const roleId = role.id;
  await db.insert(schema.organizationMemberRoles).values({ orgId, userId, roleId });
  await db.insert(schema.agentHubInstallations).values({ ...scope, enabled: true, policyVersion: 1, revision: 1 });
  const bindingId = crypto.randomUUID();
  await db.insert(schema.agentHubBindings).values({
    ...scope,
    id: bindingId,
    source: "agent",
    name: "cases.reply",
    title: "Reply",
    description: "Reply to the linked case",
    effect: "write",
    revision: 1,
    active: true,
    config: {},
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, to: { type: "string" } },
      required: ["text", "to"],
      additionalProperties: false,
    },
  });
  await db.insert(schema.agentHubRules).values({ ...scope, bindingId, roleId, decision, context: "any" });
  const key = { ...scope, operationId: crypto.randomUUID() };
  const input = {
    operation_id: key.operationId,
    wake_id: wakeId,
    message_id: messageId,
    binding_id: bindingId,
    revision: 1,
    tool: "cases.reply",
    arguments: { to: "case-1", text: "  Exact **reply**\nsecond line  " },
  };
  const deps = { db, pubsub, tools };
  const run = (action: Parameters<typeof handleOperation>[2], body: unknown = {}) =>
    handleOperation(deps, p, action, key.operationId, body);
  const create = (body: unknown = input) => run("create", body);
  const card = async () => {
    const [entry] = await db
      .select()
      .from(schema.externalApprovals)
      .where(eq(schema.externalApprovals.operationId, key.operationId));
    if (!entry) throw new Error("Missing approval");
    return entry;
  };
  const decide = async (decision: "approve" | "reject" = "approve", actor = userId) =>
    decideExternalApproval(deps, {
      orgId,
      channelId,
      userId: actor,
      messageId: (await card()).messageId,
      operation_id: key.operationId,
      decision,
    });
  return { db, p, run, create, card, decide, input, key, deps, roleId, channelId };
}

test("private approval binds the requester, exact text and destination, with one claim and an idempotent receipt", async () => {
  const { db, p, run, create, card, decide, input, key, deps } = await fixture();
  expect(await create()).toMatchObject({ status: 202, body: { state: "pending_approval" } });
  expect((await create({ ...input, arguments: { text: input.arguments.text, to: "case-1" } })).status).toBe(202);
  expect(await db.select().from(schema.externalApprovals)).toHaveLength(1);
  const approval = await card();
  const [message] = await db.select().from(schema.messages).where(eq(schema.messages.id, approval.messageId));
  if (!message) throw new Error("Missing card message");
  expect(JSON.parse((message.meta.approval as { preview: string }).preview)).toEqual({
    thread: input.message_id,
    source: "agent",
    arguments: input.arguments,
  });
  await expect(create({ ...input, arguments: { ...input.arguments, to: "case-2" } })).rejects.toThrow();
  await expect(create({ ...input, arguments: { ...input.arguments, text: "Changed" } })).rejects.toThrow();
  await expect(run("claim")).rejects.toThrow();
  await expect(decide("approve", "another-user")).rejects.toThrow();
  await decide();
  const decisions = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, APPROVAL_DECISION));
  expect(decisions).toHaveLength(1);
  expect(decisions[0]?.payload).toMatchObject({ operationId: key.operationId, state: "ready" });
  expect(await claimApproval(deps, p)).toEqual({ approval: null });
  await expect(run("execute")).rejects.toThrow();
  const claims = await Promise.allSettled([run("claim"), run("claim")]);
  const won = claims.filter((x) => x.status === "fulfilled");
  expect(won).toHaveLength(1);
  const claim_id = won[0]?.value.body.claim_id;
  expect(claim_id).toBeString();
  expect((await run("get")).body).toEqual({ operation_id: key.operationId, state: "claimed" });
  await expect(finishApproval(deps, p, key.operationId, "completed")).rejects.toThrow();
  const receipt = { claim_id, status: "unknown", receipt_id: "receipt_1" };
  await expect(run("finish", { ...receipt, claim_id: crypto.randomUUID() })).rejects.toThrow();
  const result = await run("finish", receipt);
  expect(result.body.state).toBe("unknown");
  expect(await run("finish", receipt)).toEqual(result);
  await expect(run("finish", { ...receipt, status: "completed" })).rejects.toThrow();
  await expect(run("claim")).rejects.toThrow();
  const [record] = await db.select().from(schema.agentHubOperations);
  expect(record?.payload).toBeNull();
  expect(JSON.stringify(await db.select().from(schema.auditLog))).not.toContain("Exact **reply**");
});

test("a role revoked after approval cannot execute", async () => {
  const { db, run, create, decide, roleId } = await fixture();
  await create();
  await decide();
  await db
    .delete(schema.organizationMemberRoles)
    .where(and(eq(schema.organizationMemberRoles.roleId, roleId), eq(schema.organizationMemberRoles.orgId, f.org.id)));
  await expect(run("claim")).rejects.toThrow();
  expect((await run("get")).body.state).toBe("denied");
});
test("cancel and expiry stop execution and erase retained arguments", async () => {
  const { db, run, create, decide, input, deps, key } = await fixture();
  await create();
  await decide("reject");
  expect((await run("get")).body.state).toBe("cancelled");
  await expect(run("claim")).rejects.toThrow();
  const operationId = crypto.randomUUID();
  await create({ ...input, operation_id: operationId });
  const expiresAt = new Date(Date.now() - 5000);
  await db
    .update(schema.agentHubOperations)
    .set({ expiresAt })
    .where(eq(schema.agentHubOperations.operationId, operationId));
  await db
    .update(schema.externalApprovals)
    .set({ expiresAt })
    .where(eq(schema.externalApprovals.operationId, operationId));
  await expireOperation(deps, { ...key, operationId });
  await expireOperation(deps, { ...key, operationId });
  expect((await db.select().from(schema.agentHubOperations)).map((r) => [r.state, r.payload]).sort()).toEqual([
    ["cancelled", null],
    ["expired", null],
  ]);
});
test("rejects invalid schema, forged request context, public previews and changed revisions", async () => {
  const { db, create, input, channelId } = await fixture();
  for (const change of [
    { wake_id: crypto.randomUUID() },
    { message_id: crypto.randomUUID() },
    { role_ids: [crypto.randomUUID()] },
    { arguments: { text: 2 } },
    { revision: 2 },
    { tool: "other" },
  ])
    await expect(create({ ...input, ...change })).rejects.toThrow();
  await db.update(schema.channels).set({ visibility: "public" }).where(eq(schema.channels.id, channelId));
  expect((await create()).body.state).toBe("denied");
  expect(await db.select().from(schema.externalApprovals)).toHaveLength(0);
});
test("an allowed operation still checks version before claim", async () => {
  const { db, create, run } = await fixture("allow");
  expect((await create()).body.state).toBe("ready");
  await db.update(schema.agentHubInstallations).set({ policyVersion: 2 });
  await expect(run("claim")).rejects.toThrow();
});

test("workspace operations stay inside the gateway even if the connector outcome is unknown", async () => {
  const { db, create, run, deps } = await fixture("allow");
  await db.update(schema.agentHubBindings).set({
    source: "workspace",
    effect: "read",
    config: { connectionId: crypto.randomUUID(), name: "cases.reply", revisionHash: "v1", requiresApproval: false },
  });
  let count = 0;
  deps.tools.workspace.execute = async (_db, request) => {
    count++;
    expect(request.arguments.to).toBe("case-1");
    return { status: "unknown", receipt_id: "provider_1" };
  };
  expect((await create()).body.state).toBe("ready");
  await expect(run("claim")).rejects.toThrow();
  expect((await run("execute")).body).toMatchObject({ state: "unknown", receipt_id: "provider_1" });
  await expect(run("execute")).rejects.toThrow();
  expect(count).toBe(1);
});
test("a newer policy invalidates the pending decision itself", async () => {
  const { db, create, decide } = await fixture();
  await create();
  await db.update(schema.agentHubInstallations).set({ policyVersion: 2 });
  await expect(decide()).rejects.toThrow();
  expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, APPROVAL_DECISION))).toHaveLength(0);
});
