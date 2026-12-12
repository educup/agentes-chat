import { and, type Database, eq, isNull, schema } from "@agenteschat/db";
import { getAgent } from "../agents";
import { ownsAgent } from "../audience";
import type { RunAuthority } from "../authority";
import { confidentialThread } from "../confidential";
import { sha256 } from "../crypto";
import { requireActiveMembership } from "../organizations";
import { carriesCredential } from "../tool-detail";
import { checkToolCall } from "../tools/checks";
import type { ToolGateway } from "../tools/gateway";
import { canonicalJson, validateJson } from "../tools/json-schema";
import { approvalsLevelOf, toolPolicy } from "../tools/run-policy";
import { accessWithNeeds, freshGrantedKeys, isAllowed } from "../tools/scopes";
import { registerToolSource, toolOriginOf } from "../tools/tool-origins";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import type { AuthorizedBinding } from "./core";

type Installation = { orgId: string; agentId: string };
type WorkspaceContext = Installation & {
  requesterId: string;
  channelId: string;
  threadRootId: string;
  messageId: string;
};
type Execution = WorkspaceContext & {
  connectionId: string;
  name: string;
  revisionHash: string;
  arguments: Record<string, unknown>;
  operationId: string;
  approved: boolean;
};
type Receipt = { status: "completed" | "failed" | "unknown"; receipt_id: string };

// Only individually reviewed native operations. File uploads, arbitrary URLs, MCP dispatchers,
// code and personal connections need their own audience and resource checks.
const operations = new Set([
  "telegram.list_chats",
  "telegram.read_messages",
  "telegram.get_chat",
  "telegram.send_message",
  "x.get_my_posts",
  "x.get_mentions",
  "x.get_post",
  "x.get_user",
  "threads.get_my_posts",
  "threads.get_replies",
  "threads.get_mentions",
  "threads.get_insights",
  "tiktok.get_profile",
  "tiktok.list_videos",
]);

function descriptor(tool: ToolDefinition) {
  const origin = toolOriginOf(tool);
  const { connector, connectionId, name, scope, inputSchema } = tool;
  if (
    !origin?.trusted ||
    origin.source !== "native-connectors" ||
    !connectionId ||
    tool.ownerUserId ||
    tool.approvers ||
    tool.actions ||
    tool.needs ||
    connector?.via !== "native" ||
    !operations.has(`${connector.key}.${connector.tool}`) ||
    !scope.startsWith(`${connector.key}:`)
  )
    return null;
  const effect: "read" | "write" = connector.tool === "send_message" ? "write" : "read";
  if (!scope.endsWith(`.${effect}`)) return null;
  const requiresApproval = effect === "write" || !!tool.sensitive;
  const revisionHash = sha256(canonicalJson({ connectionId, name, scope, connector, inputSchema, requiresApproval }));
  return {
    connectionId,
    name,
    inputSchema,
    effect,
    requiresApproval,
    revisionHash,
    title: name,
    description: `${connector.key} · ${connector.tool}`,
  };
}

export async function hubEnrolled(db: Database, agent: Installation) {
  const t = schema.agentHubInstallations;
  const [row] = await db
    .select({ agentId: t.agentId })
    .from(t)
    .where(and(eq(t.orgId, agent.orgId), eq(t.agentId, agent.agentId)));
  return !!row;
}

async function sharedConnections(db: Database, orgId: string) {
  const c = schema.connectorConnections;
  const rows = await db
    .select({ id: c.id, key: c.connector })
    .from(c)
    .where(and(eq(c.orgId, orgId), eq(c.status, "active"), isNull(c.revokedAt), isNull(c.ownerUserId)));
  return new Map(rows.map((row) => [row.id, row.key]));
}

// Load policy lazily: core also imports the engine's message and approval handlers.
async function grants(
  db: Database,
  agent: Installation,
  request: { userId: string; channelId: string; messageId: string },
) {
  const { availableBindings } = await import("./core");
  return availableBindings(db, agent, request);
}

function bindingFor(items: AuthorizedBinding[], item: NonNullable<ReturnType<typeof descriptor>>) {
  return items.find(
    (b) =>
      b.source === "workspace" &&
      b.name === item.name &&
      b.config.connectionId === item.connectionId &&
      b.config.revisionHash === item.revisionHash,
  );
}

type Access = { decision: "deny" | "allow" | "approval" | "unmanaged"; stamp?: string };

// Resolve the role set once per list, then again on invocation and approval. A missing
// enrollment preserves legacy behavior. A disabled one has no grants.
export async function managedPolicy(
  ctx: ToolContext,
  authority: RunAuthority | null,
  // Only the tool list reads enrollment alongside approval rules. Execution always checks again.
  listedEnrollment?: boolean,
): Promise<(tool: ToolDefinition) => Access> {
  if (!(listedEnrollment ?? (await hubEnrolled(ctx.db, ctx)))) return () => ({ decision: "unmanaged" });
  if (authority?.kind !== "person" || authority.relayed || !ctx.runId || !ctx.triggerMessageId)
    return () => ({ decision: "deny" });
  const request = { userId: authority.personId, channelId: ctx.channelId, messageId: ctx.triggerMessageId };
  const [items, live] = await Promise.all([grants(ctx.db, ctx, request), sharedConnections(ctx.db, ctx.orgId)]);
  return (tool) => {
    const item = descriptor(tool);
    const binding = item && bindingFor(items, item);
    if (!item || !binding || live.get(item.connectionId) !== tool.connector?.key) return { decision: "deny" };
    const { bindingId, revision, policyVersion, roleIds, decision } = binding;
    const stamp = sha256(
      canonicalJson({
        request,
        bindingId,
        revision,
        policyVersion,
        roleIds,
        decision,
        revisionHash: item.revisionHash,
      }),
    );
    return { decision: decision === "approve" || item.requiresApproval ? "approval" : "allow", stamp };
  };
}

type Dispatch = (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  ctx: ToolContext,
  approvalsGiven: number,
) => Promise<ToolOutput>;

// Only the gateway can supply the dispatch function. No model call or request body
// can mark a tool approved. Operations checks and consumes the immutable claim first.
export function workspaceTools(sources: ToolSource[], dispatch: Dispatch) {
  async function candidates(db: Database, agent: Installation) {
    const { orgId, agentId } = agent;
    const ctx: ToolContext = { db, orgId, agentId, runId: "", triggerMessageId: "", threadRootId: "", channelId: "" };
    const [keys, current, lists] = await Promise.all([
      freshGrantedKeys(db, orgId, agentId),
      sharedConnections(db, orgId),
      Promise.all(sources.filter((s) => s.name === "native-connectors").map((s) => s.tools(ctx))),
    ]);
    return lists.flat().flatMap((tool) => {
      registerToolSource(tool, "native-connectors");
      const item = descriptor(tool);
      if (
        !item ||
        current.get(item.connectionId) !== tool.connector?.key ||
        !isAllowed(accessWithNeeds(keys, tool).state)
      )
        return [];
      return [{ tool, item }];
    });
  }
  return {
    async catalog(db: Database, agent: Installation) {
      return (await candidates(db, agent)).map(({ item }) => item);
    },
    async execute(db: Database, request: Execution): Promise<Receipt> {
      const receipt_id = crypto.randomUUID();
      const failed = { status: "failed" as const, receipt_id };
      const { orgId, agentId, requesterId, channelId, threadRootId, messageId, approved, arguments: input } = request;
      if (!requesterId || !channelId || !threadRootId || !messageId || carriesCredential(input)) return failed;
      const match = (await candidates(db, request)).find(
        ({ item }) =>
          item.connectionId === request.connectionId &&
          item.name === request.name &&
          item.revisionHash === request.revisionHash,
      );
      if (
        !match ||
        validateJson(match.item.inputSchema, input).length ||
        (await confidentialThread(db, orgId, threadRootId))
      )
        return failed;
      const { tool, item } = match;
      const member = await requireActiveMembership(db, requesterId, orgId);
      const agent = await getAgent(db, orgId, agentId);
      const policy = toolPolicy(
        { kind: "person", personId: requesterId },
        tool,
        await approvalsLevelOf(db, orgId, agentId),
      );
      if (
        !agent ||
        policy.action === "refuse" ||
        ((item.requiresApproval || policy.action === "approve") &&
          (!approved || !ownsAgent(agent, requesterId, member.roleIds)))
      )
        return failed;
      const ctx: ToolContext = {
        db,
        orgId,
        agentId,
        channelId,
        threadRootId,
        triggerMessageId: messageId,
        runId: "",
        toolUseId: request.operationId,
      };
      if (!(await checkToolCall(tool, input, ctx)).ok) return failed;
      const binding = bindingFor(
        await grants(db, { orgId, agentId }, { userId: requesterId, channelId, messageId }),
        item,
      );
      if (!binding || (binding.decision === "approve" && !approved)) return failed;
      // Even errors can contain credentials or third-party content. Never return provider data.
      try {
        const out = await dispatch(tool, input, ctx, approved ? 1 : 0);
        return { status: out.isError ? (out.local ? "failed" : "unknown") : "completed", receipt_id };
      } catch {
        return { status: "unknown", receipt_id };
      }
    },
  };
}

export const workspaceCatalog = (db: Database, tools: ToolGateway, agent: Installation) =>
  tools.workspace.catalog(db, agent);
export const workspaceBindings = (db: Database, tools: ToolGateway, orgId: string, agentId: string, _actorId: string) =>
  workspaceCatalog(db, tools, { orgId, agentId });
export const executeWorkspace = (db: Database, tools: ToolGateway, request: Execution): Promise<Receipt> =>
  tools.workspace.execute(db, request).catch(() => ({ status: "failed", receipt_id: crypto.randomUUID() }));
