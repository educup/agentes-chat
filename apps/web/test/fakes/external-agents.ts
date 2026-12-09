/**
 * Test fake — external agents (ADR 0281), same shapes as the server's `…/external-agents` routes: a token comes back
 * once, only its hint stays; a webhook's key never comes back, only its last four characters.
 */
import type { ApiClient, ExternalAgent } from "@agenteschat/client";

export interface FakeExternalAgents {
  client: ApiClient["externalAgents"];
  agents: ExternalAgent[];
}

export const FAKE_MCP_URL = "https://chat.example.com/mcp";

let n = 0;
const token = () => `agx_fake${String(++n).padStart(39, "0")}`;

export function createFakeExternalAgents(
  log: (method: string, ...args: unknown[]) => void,
  now: () => Date,
): FakeExternalAgents {
  const fake: FakeExternalAgents = { agents: [], client: undefined as never };
  const find = (id: string) => {
    const x = fake.agents.find((a) => a.agent.id === id);
    if (!x) throw new Error(`no external agent ${id}`);
    return x;
  };
  const copy = (x: ExternalAgent) => structuredClone(x);
  fake.client = {
    list: async (orgId) => {
      log("externalAgents.list", orgId);
      return { mcpUrl: FAKE_MCP_URL, externalAgents: fake.agents.map(copy) };
    },
    create: async (orgId, input) => {
      log("externalAgents.create", orgId, input);
      const value = token();
      const x: ExternalAgent = {
        agent: {
          id: `00000000-0000-4000-9100-${String(++n).padStart(12, "0")}`,
          name: input.name,
          handle: input.handle,
          external: true,
          // A person's own (ADR 0283 §10): the fake's signed-in person owns it.
          ...(input.scope === "personal" ? { scope: "personal" as const, ownerUserId: "u-walter" } : {}),
        },
        tokenHint: value.slice(-4),
        tokenCreatedAt: now().toISOString(),
        connections: [],
        subscriptions: [],
        webhook: input.webhookUrl
          ? { url: input.webhookUrl, keyHint: input.webhookKey?.slice(-4) ?? null, lastAt: null, lastError: null }
          : null,
        lastSeenAt: null,
        lastWakeAt: null,
        createdAt: now().toISOString(),
      };
      fake.agents.unshift(x);
      return { externalAgent: copy(x), token: value };
    },
    setWebhook: async (orgId, agentId, input) => {
      log("externalAgents.setWebhook", orgId, agentId, input);
      const x = find(agentId);
      x.webhook = input.webhookUrl
        ? {
            url: input.webhookUrl,
            keyHint: input.webhookKey?.slice(-4) ?? x.webhook?.keyHint ?? null,
            lastAt: null,
            lastError: null,
          }
        : null;
      return copy(x);
    },
    newToken: async (orgId, agentId) => {
      log("externalAgents.newToken", orgId, agentId);
      const x = find(agentId);
      const value = token();
      x.tokenHint = value.slice(-4);
      return { externalAgent: copy(x), token: value };
    },
    revokeToken: async (orgId, agentId) => {
      log("externalAgents.revokeToken", orgId, agentId);
      const x = find(agentId);
      x.tokenHint = null;
      return copy(x);
    },
    disconnect: async (orgId, agentId, grantId) => {
      log("externalAgents.disconnect", orgId, agentId, grantId);
      const x = find(agentId);
      x.connections = x.connections.filter((c) => c.id !== grantId);
      x.subscriptions = [];
      return copy(x);
    },
  };
  return fake;
}
