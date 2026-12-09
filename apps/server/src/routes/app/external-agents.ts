import {
  appsUrls,
  createExternalAgent,
  disconnectExternalConnection,
  EXTERNAL_LIMITS,
  getExternalAgent,
  listExternalAgents,
  revokeExternalToken,
  rotateExternalToken,
  updateExternalWebhook,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";
import { Agent } from "./schemas";

const ExternalAgent = z
  .object({
    agent: Agent.partial().extend({ id: z.uuid(), name: z.string(), handle: z.string() }),
    tokenHint: z
      .string()
      .nullable()
      .openapi({ description: "Its own `/mcp` token's last four characters; null: none." }),
    tokenCreatedAt: z.string().nullable(),
    connections: z
      .array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          brand: z.string().nullable(),
          connectedBy: z.string(),
          lastUsedAt: z.string().nullable(),
        }),
      )
      .openapi({ description: "OAuth connections made as it on the consent screen (a ChatGPT dot, an MCP client)." }),
    subscriptions: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          host: z.string(),
          expiresAt: z.string(),
          active: z.boolean(),
          verified: z.boolean(),
          lastDeliveryAt: z.string().nullable(),
          lastError: z.string().nullable().openapi({
            description: "`connection_refused`, `timeout`, `tls_error`, `http_4xx`, `http_5xx` or `challenge_failed`.",
          }),
        }),
      )
      .openapi({ description: "Live MCP event subscriptions (SEP-3415): where its wakes are delivered." }),
    webhook: z
      .object({
        url: z.string(),
        keyHint: z.string().nullable(),
        lastAt: z.string().nullable(),
        lastError: z.string().nullable().openapi({ description: "`http_<status>`, `network` or `address_refused`." }),
      })
      .nullable()
      .openapi({ description: "Its outgoing wake webhook (a Grok Bot routine's POST to); null: none." }),
    lastSeenAt: z.string().nullable(),
    lastWakeAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ExternalAgent");

const WithToken = z.object({
  externalAgent: ExternalAgent,
  token: z.string().openapi({ description: "Its `/mcp` token (`agx_…`), shown once." }),
});

const Webhook = z.object({
  webhookUrl: z.string().max(EXTERNAL_LIMITS.webhookUrl).nullable().optional(),
  webhookKey: z
    .string()
    .max(EXTERNAL_LIMITS.webhookKey)
    .nullable()
    .optional()
    .openapi({ description: "The bearer key it is called with; stored sealed, never shown again." }),
});

const Fields = z
  .object({
    name: z.string().min(1).max(60),
    handle: z.string().min(2).max(32),
    role: z.string().max(80).optional(),
    scope: z.enum(["workspace", "personal"]).optional().openapi({
      description:
        "`personal` (ADR 0283 §10): your own, any member, talking only to you, at most 10 of your personal agents. Default `workspace`: needs `manage_agents`.",
    }),
  })
  .extend(Webhook.shape);

/**
 * External agents (ADR 0281): who may `manage_agents` makes one, sets its outgoing webhook, makes or revokes its own
 * `/mcp` token and disconnects the apps connected as it. A personal one (ADR 0283 §10) is its owner's alone to do all of
 * that, any member, through the same routes.
 */
export function externalAgentRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const d = {
    db: deps.db,
    keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
    pubsub: deps.adapters.pubsub,
    resolveHost: deps.extras?.resolveHost,
  };
  const AgentParams = OrgParams.extend({ agentId: z.uuid() });
  const tags = ["External agents"];
  const mcpUrl = appsUrls(deps.config.PUBLIC_URL).resource;

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/external-agents",
      tags,
      security,
      summary: "The workspace's external agents its reader manages (their own personal ones too), and the MCP address",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ mcpUrl: z.string(), externalAgents: z.array(ExternalAgent) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json({ mcpUrl, externalAgents: await listExternalAgents(deps.db, c.get("user").id, orgId) }, 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/external-agents",
      tags,
      security,
      summary: "Make an external agent: its `/mcp` token is shown once",
      request: { params: OrgParams, body: body(Fields) },
      responses: { 201: json(WithToken), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const made = await createExternalAgent(d, c.get("user").id, orgId, c.req.valid("json"));
      // Settings always makes its token (only the consent page's new personal agent goes without).
      if (!made.token) throw new Error("external agent made without its token");
      return c.json({ ...made, token: made.token }, 201);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/external-agents/{agentId}",
      tags,
      security,
      summary: "One external agent: its connections, subscriptions and webhook",
      request: { params: AgentParams },
      responses: { 200: json(ExternalAgent), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await getExternalAgent(deps.db, c.get("user").id, orgId, agentId), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/external-agents/{agentId}/webhook",
      tags,
      security,
      summary: "Set or clear its outgoing webhook (its address and bearer key)",
      request: { params: AgentParams, body: body(Webhook) },
      responses: { 200: json(ExternalAgent), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await updateExternalWebhook(d, c.get("user").id, orgId, agentId, c.req.valid("json")), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/external-agents/{agentId}/token",
      tags,
      security,
      summary: "A new `/mcp` token for it (the old one stops at once), shown once",
      request: { params: AgentParams },
      responses: { 200: json(WithToken), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await rotateExternalToken(d, c.get("user").id, orgId, agentId), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/external-agents/{agentId}/token",
      tags,
      security,
      summary: "Revoke its own `/mcp` token (its OAuth connections stay)",
      request: { params: AgentParams },
      responses: { 200: json(ExternalAgent), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await revokeExternalToken(d, c.get("user").id, orgId, agentId), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/external-agents/{agentId}/connections/{grantId}",
      tags,
      security,
      summary: "Disconnect an app connected as it; its event subscriptions end",
      request: { params: AgentParams.extend({ grantId: z.uuid() }) },
      responses: { 200: json(ExternalAgent), ...errors },
    }),
    async (c) => {
      const { orgId, agentId, grantId } = c.req.valid("param");
      return c.json(await disconnectExternalConnection(d, c.get("user").id, orgId, agentId, grantId), 200);
    },
  );
  return app;
}
