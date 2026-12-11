import {
  appsUrls,
  callbackFetch,
  configureT3,
  createExternalAgent,
  disconnectExternalConnection,
  EXTERNAL_LIMITS,
  ForbiddenError,
  finishT3,
  getExternalAgent,
  listExternalAgents,
  listedTemplates,
  NotFoundError,
  revokeExternalToken,
  rotateExternalToken,
  rotateExternalWebhookSecret,
  sendTestWake,
  t3Action,
  updateExternalWebhook,
  ValidationError,
  WAKE_BODY_MAX,
  WAKE_BODY_PLACEHOLDERS,
  wakeJsonSchema,
} from "@agenteschat/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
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
        auth: z.enum(["bearer", "hmac", "header"]).openapi({
          description:
            "How it authenticates (ADR 0281 §5): `bearer` (the key as Authorization), `hmac` (Standard Webhooks signatures) or `header` (a header of one's own).",
        }),
        headerName: z.string().nullable().openapi({ description: "`header` mode's header name." }),
        keyHint: z.string().nullable(),
        previousUntil: z
          .string()
          .nullable()
          .openapi({ description: "`hmac`: until when the previous secret signs beside the new one." }),
        body: z.string().nullable().openapi({ description: "Its own body template; null: the default body." }),
        lastAt: z.string().nullable(),
        lastError: z.string().nullable().openapi({ description: "`http_<status>`, `network` or `address_refused`." }),
      })
      .nullable()
      .openapi({ description: "Its outgoing wake webhook (a Grok Bot routine's POST to); null: none." }),
    template: z.string().nullable().openapi({ description: "The template it was set up from; null: by hand." }),
    lastSeenAt: z.string().nullable(),
    lastWakeAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ExternalAgent");

const WebhookSecret = z
  .string()
  .optional()
  .openapi({ description: "`hmac`: the `whsec_` secret the server just made, shown once." });

const WithToken = z.object({
  externalAgent: ExternalAgent,
  token: z.string().openapi({ description: "Its `/mcp` token (`agx_…`), shown once." }),
  webhookSecret: WebhookSecret,
});

const Webhook = z.object({
  webhookUrl: z.string().max(EXTERNAL_LIMITS.webhookUrl).nullable().optional(),
  webhookKey: z
    .string()
    .max(EXTERNAL_LIMITS.webhookKey)
    .nullable()
    .optional()
    .openapi({ description: "The bearer key or the header's value; stored sealed, never shown again." }),
  webhookAuth: z.enum(["bearer", "hmac", "header"]).optional(),
  webhookHeaderName: z.string().max(EXTERNAL_LIMITS.webhookHeaderName).nullable().optional(),
  webhookBody: z
    .string()
    .max(WAKE_BODY_MAX)
    .nullable()
    .optional()
    .openapi({ description: "A body template with `{{placeholders}}` inside JSON strings; empty: the default body." }),
});

const Fields = z
  .object({
    name: z.string().min(1).max(60),
    handle: z.string().min(2).max(32),
    role: z.string().max(80).optional(),
    template: z.string().max(40).nullable().optional().openapi({ description: "A listed template's id." }),
    scope: z.enum(["workspace", "personal"]).optional().openapi({
      description:
        "`personal` (ADR 0283 §10): your own, any member, talking only to you, at most 10 of your personal agents. Default `workspace`: needs `manage_agents`.",
    }),
  })
  .extend(Webhook.shape);

const Template = z
  .object({
    id: z.string(),
    name: z.string(),
    maker: z.string(),
    icon: z.string(),
    wake: z.enum(["mcp_events", "webhook", "poll"]),
    signIn: z.enum(["oauth", "token"]),
    webhookAuth: z.enum(["bearer", "hmac", "header"]).nullable(),
    webhookHeader: z.string().optional(),
    body: z.string().nullable(),
    suggested: z.object({ name: z.string(), handle: z.string() }),
    steps: z.array(z.string()).openapi({ description: "Keys of `externalAgents.steps`, in order." }),
    help: z.object({ slug: z.string(), anchor: z.string().optional() }),
  })
  .openapi("ExternalAgentTemplate");

const TestResult = z.object({
  via: z.enum(["webhook", "event"]),
  host: z.string(),
  status: z.number().int().nullable(),
  error: z.string().nullable().openapi({ description: "A category, never the receiver's answer." }),
});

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
    publicUrl: deps.config.PUBLIC_URL,
  };
  // A test wake goes as real ones do: the public-only, pinned fetch (ADR 0281 §3).
  const testDeps = {
    ...d,
    fetch: deps.extras?.eventsFetch ?? callbackFetch({ resolveHost: deps.extras?.resolveHost }),
    rateLimiter: deps.adapters.rateLimiter,
  };
  const templates = listedTemplates().map(({ verified: _, ...t }) => t);
  const schemaUrl = `${deps.config.PUBLIC_URL.replace(/\/+$/, "")}/api/external-agents/wake.schema.json`;
  const AgentParams = OrgParams.extend({ agentId: z.uuid() });
  const tags = ["External agents"];
  const mcpUrl = appsUrls(deps.config.PUBLIC_URL).resource;

  const path = "/organizations/{orgId}/external-agents/{agentId}/t3";
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/external-agents/t3",
      tags,
      security,
      summary: "Create a T3 agent without a Chat bearer token",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            name: z.string().min(1).max(60),
            handle: z.string().min(2).max(32),
            scope: z.enum(["personal", "workspace"]).default("personal"),
          }),
        ),
      },
      responses: { 201: json(ExternalAgent), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const made = await createExternalAgent(d, c.get("user").id, orgId, c.req.valid("json"), { token: false });
      return c.json(made.externalAgent, 201);
    },
  );
  const choice = z.object({ value: z.string(), label: z.string() });
  const result = z.object({
    state: z.string().optional(),
    url: z.string().optional(),
    authorize: z.string().optional(),
    expires: z.string().optional(),
    environmentId: z.string().nullish(),
    threadId: z.string().nullish(),
    users: z.array(z.string()).optional(),
    channels: z.array(z.string()).optional(),
    environments: z.array(choice).optional(),
    threads: z.array(choice).optional(),
  });
  app.openapi(
    createRoute({
      method: "post",
      path,
      tags,
      security,
      summary: "Manage the external agent's T3 Code connection",
      request: { params: AgentParams, body: body(t3Action) },
      responses: { 200: json(result), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      try {
        return c.json(
          result.parse(await configureT3(testDeps, c.get("user").id, orgId, agentId, c.req.valid("json"))),
          200,
        );
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof NotFoundError) throw error;
        throw new ValidationError("Cannot connect to T3 Code", "t3.unavailable");
      }
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: `${path}/callback`,
      tags,
      security,
      summary: "Complete a T3 Code sign-in",
      request: {
        params: AgentParams,
        query: z.object({ state: z.string().max(128), code: z.string().max(4096), iss: z.string().max(512) }),
      },
      responses: { 200: { description: "Connected", content: { "text/plain": { schema: z.string() } } }, ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      try {
        await finishT3(testDeps, c.get("user").id, orgId, agentId, c.req.valid("query"));
      } catch {
        throw new ValidationError("Cannot complete T3 sign-in", "t3.unavailable");
      }
      return c.text("T3 Code connected. Close this tab and return to agentes.chat.", 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/external-agents",
      tags,
      security,
      summary:
        "The workspace's external agents its reader manages (their own personal ones too), the MCP address they connect to and the templates",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            mcpUrl: z.string(),
            externalAgents: z.array(ExternalAgent),
            templates: z.array(Template).openapi({ description: "Guided setups (ADR 0281 §5), checked ones only." }),
            schemaUrl: z.string().openapi({ description: "The wake's JSON Schema." }),
            placeholders: z.array(z.string()).openapi({ description: "What a body template may name." }),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(
        {
          mcpUrl,
          externalAgents: await listExternalAgents(deps.db, c.get("user").id, orgId),
          templates,
          schemaUrl,
          placeholders: [...WAKE_BODY_PLACEHOLDERS],
        },
        200,
      );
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
      summary: "Set or clear its outgoing webhook: its address, authentication, key and body",
      request: { params: AgentParams, body: body(Webhook) },
      responses: { 200: json(ExternalAgent.extend({ webhookSecret: WebhookSecret })), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await updateExternalWebhook(d, c.get("user").id, orgId, agentId, c.req.valid("json")), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/external-agents/{agentId}/webhook/secret",
      tags,
      security,
      summary: "A new signing secret for its `hmac` webhook, shown once; the old one signs beside it for 24 hours",
      request: { params: AgentParams },
      responses: {
        200: json(z.object({ externalAgent: ExternalAgent, webhookSecret: z.string() })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await rotateExternalWebhookSecret(d, c.get("user").id, orgId, agentId), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/external-agents/{agentId}/test-wake",
      tags,
      security,
      summary: "Send a test wake through its webhook and event subscriptions (at most 5 a minute)",
      request: { params: AgentParams },
      responses: { 200: json(z.object({ results: z.array(TestResult) })), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await sendTestWake(testDeps, c.get("user").id, orgId, agentId), 200);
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

/** The wake's JSON Schema (ADR 0281 §5), public: what "Manual / generic" and the help page point a receiver to. */
export function registerExternalAgentSchema(api: OpenAPIHono, deps: AppDeps) {
  const schema = wakeJsonSchema(deps.config.PUBLIC_URL);
  api.openapi(
    createRoute({
      method: "get",
      path: "/external-agents/wake.schema.json",
      tags: ["External agents"],
      summary: "The JSON Schema of an external agent's wake",
      responses: { 200: json(z.record(z.string(), z.unknown())) },
    }),
    (c) => c.json(schema, 200, { "cache-control": "public, max-age=3600" }),
  );
}
