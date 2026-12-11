/**
 * Test fake — external agents (ADR 0281), same shapes as the server's `…/external-agents` routes: a token comes back
 * once, only its hint stays; a webhook's key never comes back, only its last four characters.
 */
import type { ApiClient, ExternalAgent, ExternalAgentTemplate, ExternalTestWakeResult } from "@agenteschat/client";

export interface FakeExternalAgents {
  client: ApiClient["externalAgents"];
  agents: ExternalAgent[];
  /** What the next test wake answers (default: each transport delivered with a 200). */
  testResults?: ExternalTestWakeResult[];
  /** While set, creating an agent and saving a webhook wait for it (a slow server). */
  gate?: Promise<void>;
}

export const FAKE_MCP_URL = "https://chat.example.com/mcp";
export const FAKE_SCHEMA_URL = "https://chat.example.com/api/external-agents/wake.schema.json";

/** The server's listed templates (the engine's `EXTERNAL_TEMPLATES`, checked ones). */
export const FAKE_TEMPLATES: ExternalAgentTemplate[] = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    maker: "OpenAI",
    icon: "sparkle",
    wake: "mcp_events",
    signIn: "oauth",
    webhookAuth: null,
    body: null,
    suggested: { name: "ChatGPT", handle: "chatgpt" },
    steps: ["addHere", "chatgptAdd", "chatgptOauth", "connectAs", "mention"],
    help: { slug: "external-agents", anchor: "chatgpt" },
  },
  {
    id: "grok",
    name: "Grok Bot",
    maker: "xAI",
    icon: "bolt",
    wake: "webhook",
    signIn: "token",
    webhookAuth: "bearer",
    body: null,
    suggested: { name: "Grok", handle: "grok" },
    steps: ["grokRoutine", "pasteWebhook", "tokenConnector", "testWake"],
    help: { slug: "external-agents", anchor: "grok" },
  },
];
const PLACEHOLDERS = ["agent", "wake_id", "message_id", "snippet", "mcp_url", "instructions"];
const secret = () => `whsec_${"A".repeat(40)}${String(++n).padStart(3, "0")}=`;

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
  /** Sets a webhook as the server does; returns a new `hmac` secret when one was made. */
  const hookOf = (
    x: ExternalAgent,
    input: {
      webhookUrl?: string | null;
      webhookKey?: string | null;
      webhookAuth?: string;
      webhookHeaderName?: string | null;
      webhookBody?: string | null;
    },
  ): string | undefined => {
    const auth = (input.webhookAuth ?? x.webhook?.auth ?? "bearer") as "bearer" | "hmac" | "header";
    const url = input.webhookUrl ?? x.webhook?.url;
    if (!url) return undefined;
    const fresh = auth === "hmac" && (x.webhook?.auth !== "hmac" || !x.webhook) ? secret() : undefined;
    x.webhook = {
      url,
      auth,
      headerName: auth === "header" ? (input.webhookHeaderName ?? x.webhook?.headerName ?? null) : null,
      keyHint: fresh?.slice(-4) ?? input.webhookKey?.slice(-4) ?? x.webhook?.keyHint ?? null,
      previousUntil: null,
      body: input.webhookBody === undefined ? (x.webhook?.body ?? null) : input.webhookBody,
      lastAt: null,
      lastError: null,
    };
    return fresh;
  };
  fake.client = {
    createT3: async (orgId, input) => (await fake.client.create(orgId, input)).externalAgent,
    t3: async () => ({ state: "disconnected" }),
    list: async (orgId) => {
      log("externalAgents.list", orgId);
      return {
        mcpUrl: FAKE_MCP_URL,
        externalAgents: fake.agents.map(copy),
        templates: structuredClone(FAKE_TEMPLATES),
        schemaUrl: FAKE_SCHEMA_URL,
        placeholders: [...PLACEHOLDERS],
      };
    },
    create: async (orgId, input) => {
      log("externalAgents.create", orgId, input);
      await fake.gate;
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
        webhook: null,
        template: input.template ?? null,
        lastSeenAt: null,
        lastWakeAt: null,
        createdAt: now().toISOString(),
      };
      const made = input.webhookUrl ? hookOf(x, input) : undefined;
      fake.agents.unshift(x);
      return { externalAgent: copy(x), token: value, ...(made ? { webhookSecret: made } : {}) };
    },
    setWebhook: async (orgId, agentId, input) => {
      log("externalAgents.setWebhook", orgId, agentId, input);
      await fake.gate;
      const x = find(agentId);
      if (input.webhookUrl === null) {
        x.webhook = null;
        return copy(x);
      }
      const made = hookOf(x, input);
      return { ...copy(x), ...(made ? { webhookSecret: made } : {}) };
    },
    rotateWebhookSecret: async (orgId, agentId) => {
      log("externalAgents.rotateWebhookSecret", orgId, agentId);
      const x = find(agentId);
      const value = secret();
      if (x.webhook) {
        x.webhook.keyHint = value.slice(-4);
        x.webhook.previousUntil = new Date(now().getTime() + 86_400_000).toISOString();
      }
      return { externalAgent: copy(x), webhookSecret: value };
    },
    testWake: async (orgId, agentId) => {
      log("externalAgents.testWake", orgId, agentId);
      const x = find(agentId);
      const host = (url: string) => new URL(url).host;
      return {
        results: fake.testResults ?? [
          ...(x.webhook ? [{ via: "webhook" as const, host: host(x.webhook.url), status: 200, error: null }] : []),
          ...x.subscriptions.map((s) => ({ via: "event" as const, host: s.host, status: 200, error: null })),
        ],
      };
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
