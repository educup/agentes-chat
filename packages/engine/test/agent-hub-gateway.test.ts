import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { createToolGateway, postPersonMessage } from "../src";
import { executeWorkspace, workspaceCatalog } from "../src/agent-hub/gateway";
import { localToolPrompt } from "../src/local-mcp";
import type { ToolDefinition } from "../src/tools/types";
import { adminRoleId, type Fixture, makeAdmin, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

async function connected() {
  f = await setup();
  const { db, owner, org, agent, general } = f;
  const orgId = org.id,
    agentId = agent.id;
  const connectionId = crypto.randomUUID();
  await db.insert(schema.connectorConnections).values({
    id: connectionId,
    orgId,
    connector: "telegram",
    label: "Bot",
    serverUrl: "https://example.com",
    authType: "api_key",
    toolPrefix: "telegram",
  });
  await db
    .update(schema.agents)
    .set({ ownerUserId: owner.id, ownerRoleId: null, approvalsLevel: "never" })
    .where(eq(schema.agents.id, agentId));
  await db.insert(schema.agentScopes).values({ orgId, agentId, connectionId, scope: "connector:*" });
  const message = await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, orgId, general.id, {
    body: "Send a note",
  });
  const runId = crypto.randomUUID();
  const ctx = { orgId, agentId, runId, channelId: general.id, triggerMessageId: message.id, threadRootId: message.id };
  await db.insert(schema.agentRuns).values({ ...ctx, id: runId, trigger: "mention", hop: 1 });
  const calls: string[] = [];
  const tool: ToolDefinition = {
    name: "telegram_send_message",
    description: "private account label",
    connectionId,
    scope: "telegram:messages.write",
    connector: { key: "telegram", tool: "send_message", via: "native" },
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(input) {
      calls.push(String(input.text));
      return { content: "private response", data: { secret: "private response" } };
    },
  };
  const source = {
    name: "native-connectors",
    async tools() {
      return [tool, { ...tool, name: "proxy", actions: () => [] }, { ...tool, name: "local", ownerUserId: owner.id }];
    },
  };
  const tools = createToolGateway({
    sources: [source],
    untrustedSources: [
      {
        name: source.name,
        async tools() {
          return [{ ...tool, name: "injected" }];
        },
      },
    ],
  });
  const scope = { orgId, agentId };
  const [item] = await workspaceCatalog(db, tools, scope);
  if (!item) throw Error("missing tool");
  const bindingId = crypto.randomUUID();
  await db.insert(schema.agentHubInstallations).values({ ...scope, enabled: true });
  await db.insert(schema.agentHubBindings).values({
    ...scope,
    id: bindingId,
    source: "workspace",
    name: item.name,
    title: item.title,
    description: item.description,
    inputSchema: item.inputSchema,
    effect: item.effect,
    revision: 1,
    active: true,
    config: { connectionId, revisionHash: item.revisionHash, requiresApproval: true },
  });
  await db
    .insert(schema.agentHubRules)
    .values({ ...scope, bindingId, roleId: await adminRoleId(db, orgId), context: "any", decision: "approve" });
  await makeAdmin(db, orgId, owner.id);
  const request = {
    ...ctx,
    requesterId: owner.id,
    messageId: message.id,
    connectionId,
    name: tool.name,
    operationId: crypto.randomUUID(),
    approved: true,
    arguments: { text: "hello" },
  };
  return { db, ctx: { ...ctx, db, bridge: { machineId: crypto.randomUUID() } }, calls, tools, request, tool };
}

test("delegation binds a shared native operation to its current schema, grants and owner and returns only a receipt", async () => {
  const { db, ctx, calls, tools, request, tool } = await connected();
  const catalog = await workspaceCatalog(db, tools, ctx);
  expect(catalog.map((t) => t.name)).toEqual([tool.name]);
  expect(JSON.stringify(catalog)).not.toContain("private");
  const approved = { ...request, revisionHash: catalog[0]?.revisionHash ?? "" };
  for (const change of [
    { approved: false },
    { name: "proxy" },
    { revisionHash: "old" },
    { connectionId: crypto.randomUUID() },
    { arguments: { text: "hello", extra: true } },
    { arguments: { text: "-----BEGIN PRIVATE KEY-----" } },
  ]) {
    expect((await executeWorkspace(db, tools, { ...approved, ...change })).status).toBe("failed");
  }
  expect(calls).toEqual([]);
  expect(await executeWorkspace(db, tools, approved)).toEqual({ status: "completed", receipt_id: expect.any(String) });
  expect(calls).toEqual(["hello"]);
  await db
    .insert(schema.agentScopes)
    .values({ orgId: ctx.orgId, agentId: ctx.agentId, connectionId: request.connectionId, scope: `deny:${tool.name}` });
  expect(await workspaceCatalog(db, tools, ctx)).toEqual([]);
  expect((await executeWorkspace(db, tools, approved)).status).toBe("failed");
  expect(calls).toHaveLength(1);
});

test("local bridge honors role cards even at never, rechecks revocation and withholds independent MCP", async () => {
  const { db, ctx, calls, tools, tool } = await connected();
  expect((await tools.list(ctx)).map((t) => t.name)).toEqual([tool.name]);
  const call = {
    toolUseId: "first",
    name: tool.name,
    input: { text: "hello", why: "The requester asked for this exact message to be sent." },
  };
  const asked = await tools.invoke(ctx, call);
  expect(asked.type).toBe("approval");
  if (asked.type !== "approval") throw Error("missing approval");
  expect(asked.approval.params).toEqual({ text: "hello" });
  await db.update(schema.agentHubRules).set({ decision: "deny" }).where(eq(schema.agentHubRules.agentId, ctx.agentId));
  expect(await tools.list(ctx)).toEqual([]);
  expect(await tools.invoke(ctx, { ...call, toolUseId: "second" })).toMatchObject({
    type: "result",
    output: { isError: true },
  });
  expect((await tools.executeApproved(ctx, { ...asked.approval, status: "approved" })).isError).toBe(true);
  expect(await localToolPrompt({ db }, ctx, { tool_name: "mcp__other__execute" })).toContain('"behavior":"deny"');
  expect(calls).toEqual([]);
});

test("a changed policy invalidates the earlier approval even if it still requests a card", async () => {
  const { db, ctx, calls, tools, tool } = await connected();
  const ask = () =>
    tools.invoke(ctx, {
      toolUseId: crypto.randomUUID(),
      name: tool.name,
      input: { text: "hello", why: "This exact note was requested for the shared account." },
    });
  const original = await ask();
  if (original.type !== "approval") throw Error("missing approval");
  await db
    .update(schema.agentHubInstallations)
    .set({ policyVersion: 2 })
    .where(eq(schema.agentHubInstallations.agentId, ctx.agentId));
  expect((await tools.executeApproved(ctx, { ...original.approval, status: "approved" })).isError).toBe(true);
  expect(calls).toEqual([]);
  const current = await ask();
  if (current.type !== "approval") throw Error("missing approval");
  await tools.executeApproved(ctx, { ...current.approval, status: "approved" });
  expect(calls).toEqual(["hello"]);
  await db
    .update(schema.agentHubInstallations)
    .set({ enabled: false })
    .where(eq(schema.agentHubInstallations.agentId, ctx.agentId));
  expect(await tools.list(ctx)).toEqual([]);
});

test("a provider failure discloses neither the message nor the provider response", async () => {
  const { db, ctx, tools, request, tool } = await connected();
  const [item] = await workspaceCatalog(db, tools, ctx);
  if (!item) throw Error("missing tool");
  tool.execute = async () => {
    throw Error("private provider error");
  };
  expect(await executeWorkspace(db, tools, { ...request, revisionHash: item.revisionHash })).toEqual({
    status: "unknown",
    receipt_id: expect.any(String),
  });
});
