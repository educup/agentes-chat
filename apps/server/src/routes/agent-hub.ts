import { retryInSeconds } from "@agenteschat/adapters";
import {
  agentManifest,
  authenticateAppBearer,
  authenticateExternalAgent,
  availableForWake,
  ConflictError,
  checkPrincipal,
  ForbiddenError,
  grantAgentPrincipal,
  handleOperation,
  hubLimit,
  INTEGRATION_RATE,
  isExternalAgentBearer,
  manageHub,
  NotFoundError,
  ValidationError,
} from "@agenteschat/engine";
import { type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requestLimitIp } from "../http/client-ip";
import { type AppDeps, createAppRouter, requireSession } from "./app/context";

async function authenticate(deps: AppDeps, header: string | undefined) {
  if (isExternalAgentBearer(header)) return authenticateExternalAgent(deps.db, header);
  const row = await authenticateAppBearer(deps.db, header);
  if (!row?.grant.agentId) return null;
  return grantAgentPrincipal(deps.db, row.grant, row.tokenScopes ?? row.grant.scopes, row.tokenId);
}
function failure(c: Context, status: ContentfulStatusCode, code: string) {
  return c.json(
    { error: { code, request_id: crypto.randomUUID(), retryable: status === 429 || status >= 500 } },
    status,
  );
}
export function registerAgentHub(api: OpenAPIHono, deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const path = "/organizations/:orgId/agent-hub/:agentId";
  app.on(["POST", "GET"], [path, `${path}/:action`], async (c) => {
    const params = z
      .object({
        orgId: z.uuid(),
        agentId: z.uuid(),
        action: z.enum(["enroll", "discover", "sync", "verify", "save", "simulate"]).optional(),
      })
      .safeParse(c.req.param());
    if (!params.success || !!params.data.action !== (c.req.method === "POST")) throw new NotFoundError();
    c.header("cache-control", "no-store");
    try {
      const result = await manageHub(
        {
          db: deps.db,
          keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
          tools: deps.extras?.tools,
          resolveHost: deps.extras?.resolveHost,
          fetch: deps.extras?.eventsFetch,
        },
        c.get("user").id,
        params.data,
        params.data.action ?? "get",
        params.data.action ? await c.req.json() : {},
      );
      return c.json(result);
    } catch (e) {
      if (e instanceof z.ZodError || e instanceof SyntaxError) throw new ValidationError("Invalid agent settings");
      throw e;
    }
  });
  api.route("/app", app);
  const base = "/external-agents/v1/me";
  api.on(
    ["GET", "PUT", "POST"],
    [
      `${base}/manifest`,
      `${base}/tools/available`,
      `${base}/operations`,
      `${base}/operations/:id`,
      `${base}/operations/:id/:action`,
    ],
    async (c) => {
      c.header("cache-control", "no-store");
      try {
        const p = await authenticate(deps, c.req.header("authorization"));
        const rate = await deps.adapters.rateLimiter.consume(
          p ? `hub:${p.agentId}` : `hub:bad:${requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES)}`,
          p ? INTEGRATION_RATE.callsMinute : INTEGRATION_RATE.badTokenMinute,
        );
        if (!rate.allowed) {
          c.header("retry-after", String(retryInSeconds(rate.resetAt)));
          return failure(c, 429, "rate_limited");
        }
        if (!p) return failure(c, 401, "unauthorized");
        const method = c.req.method;
        const tail = c.req.path.slice(c.req.path.indexOf(base) + base.length);
        let input: unknown = {};
        if (method !== "GET") {
          if (!c.req.header("content-type")?.startsWith("application/json")) return failure(c, 400, "invalid_request");
          const raw = await c.req.text();
          if (Buffer.byteLength(raw) > hubLimit) return failure(c, 413, "too_large");
          input = JSON.parse(raw);
        }
        if (tail === "/manifest" && (method === "GET" || method === "PUT"))
          return c.json(await agentManifest(deps.db, p, method === "PUT" ? input : undefined));
        if (tail === "/tools/available" && method === "POST") {
          const q = z.strictObject({ wake_id: z.uuid(), message_id: z.uuid() }).parse(input);
          return c.json(
            await deps.db.transaction(async (tx) => {
              await checkPrincipal(tx, p, false);
              return availableForWake(tx, p, q);
            }),
          );
        }
        const { id, action } = c.req.param();
        if (!tail.startsWith("/operations") || method !== (id && !action ? "GET" : "POST"))
          return failure(c, 404, "not_found");
        const operation = action ? z.enum(["claim", "execute", "finish"]).parse(action) : id ? "get" : "create";
        if (!deps.extras?.tools) return failure(c, 503, "unavailable");
        const result = await handleOperation(
          { db: deps.db, pubsub: deps.adapters.pubsub, tools: deps.extras.tools },
          p,
          operation,
          id,
          input,
        );
        return c.json(result.body, result.status as ContentfulStatusCode);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) return failure(c, 400, "invalid_request");
        if (error instanceof ValidationError) return failure(c, 422, error.code);
        if (error instanceof ForbiddenError) return failure(c, 403, error.code);
        if (error instanceof NotFoundError) return failure(c, 404, error.code);
        if (error instanceof ConflictError) return failure(c, 409, error.code);
        return failure(c, 500, "internal_error");
      }
    },
  );
}
