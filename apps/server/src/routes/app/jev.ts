import {
  decryptCredential,
  isAgentesCloud,
  JEV_MAX_FALLBACKS,
  type JevGatewaySettings,
  type JevKey,
  type JevKeyView,
  jevMonth,
  NotFoundError,
  pinnedOwner,
  requirePermission,
  ValidationError,
} from "@agenteschat/engine";
import { nanoUsdToUsd } from "@agenteschat/providers";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json, requireSession, security } from "./context";

const tags = ["System"];

const Gateway = z.object({
  model: z.string().min(1).max(160),
  fallbacks: z.array(z.string().min(1).max(160)).max(JEV_MAX_FALLBACKS),
});

const Jev = z
  .object({
    source: z
      .enum(["env", "settings"])
      .nullable()
      .openapi({ description: "`env`: `TYPESAFE_API_KEY`, read-only here. `settings`: added here. Null: none." }),
    via: z.enum(["typesafe", "openrouter", "vercel"]).nullable().openapi({
      description: "Where decisions are made. Null: no key, or a saved one this server can't open.",
    }),
    gateway: Gateway.optional(),
    hint: z.string().nullable().openapi({ description: "The key's last 4 characters. The key is never returned." }),
    state: z.enum(["off", "ok", "invalid", "no_credit"]).openapi({
      description:
        "What its owner can fix: TypeSafe or OpenRouter refused the key, or its account is out of credit. Else `ok`.",
    }),
    month: z
      .object({ decisions: z.number().int(), costUsd: z.number() })
      .openapi({ description: "Jev's calls this month (UTC), every workspace on the server together." }),
  })
  .openapi("JevKey");

const ApiKey = z.union([
  z.strictObject({
    via: z.literal("vercel"),
    apiKey: z.string().trim().min(8).max(512).optional().openapi({
      description: "A gateway key. Omit it to edit models on the gateway key already saved.",
    }),
    ...Gateway.shape,
  }),
  z
    .object({
      apiKey: z.string().trim().min(8).max(512).openapi({
        description:
          "A TypeSafe key, or an OpenRouter key (`sk-or-…`), checked with a tiny Jev call before it is stored. Printable ASCII with no spaces, else 422 `jev_key_invalid` before any check, like a key that is refused.",
      }),
    })
    .strict(),
  z
    .object({
      orgId: z.uuid(),
      credentialId: z.uuid().openapi({
        description:
          "An OpenRouter key the workspace already has (Provider keys), copied as Jev's key. Needs `manage_credentials` there; 404 for a key that isn't the workspace's, is revoked or isn't OpenRouter's.",
      }),
    })
    .strict(),
]);

/** Limits checking keys through this server, so it can't test keys in bulk. */
const WRITES = { limit: 10, windowMs: 60_000 };

const notFound = "404 for everyone but the installation's pinned owner (ADR 0073), and on agentes.chat itself.";
const tooMany = { 429: errorResponse("Too many tries (`rate_limited`)") };

const jevUnavailable = errorResponse(
  "Model list or key check unavailable (`jev_models_unavailable`, `jev_gateway_check_unavailable`)",
);

const jevErrorStatus = (code: string) =>
  code === "jev_models_unavailable" || code === "jev_gateway_check_unavailable" ? 503 : 422;

/** The installation's Jev key (ADR 0073): only its pinned owner, and never on agentes.chat's own servers. */
export function jevRoutes(deps: AppDeps) {
  const { db, config } = deps;
  const app = createAppRouter(deps);
  app.use("/jev", requireSession(deps.auth));
  app.use("/jev/*", requireSession(deps.auth));

  const ownerOnly = async (userId: string): Promise<JevKey> => {
    const jev = deps.extras?.jevKey;
    if (!jev || isAgentesCloud(config.PUBLIC_URL) || (await pinnedOwner(db)) !== userId) throw new NotFoundError();
    return jev;
  };
  const allowed = async (userId: string) => (await deps.adapters.rateLimiter.consume(`jev:${userId}`, WRITES)).allowed;
  const withMonth = async (view: JevKeyView) => {
    const month = await jevMonth(db);
    return { ...view, month: { decisions: month.decisions, costUsd: nanoUsdToUsd(month.costNanoUsd) } };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/jev",
      tags,
      summary: "The installation's Jev key: where it comes from, its last 4 characters and its state",
      description: notFound,
      security,
      responses: { 200: json(Jev), 401: errors[401], 404: errors[404] },
    }),
    async (c) => {
      const jev = await ownerOnly(c.get("user").id);
      return c.json(await withMonth(await jev.view()), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/jev/models",
      tags,
      summary: "List native decision models available through Vercel AI Gateway",
      description: notFound,
      security,
      responses: {
        200: json(z.array(z.object({ id: z.string(), name: z.string(), images: z.boolean() }))),
        401: errors[401],
        404: errors[404],
        503: errorResponse("Decision model list unavailable (`jev_models_unavailable`)"),
      },
    }),
    async (c) => {
      const jev = await ownerOnly(c.get("user").id);
      try {
        return c.json(await jev.decisionModels(), 200);
      } catch (error) {
        if (error instanceof ValidationError && error.code === "jev_models_unavailable")
          return apiError(c, 503, error.code, error.message);
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/jev",
      tags,
      summary: "Add or replace the Jev key",
      description: `${notFound} A TypeSafe key, an OpenRouter key (pasted, or the workspace's own), or a Vercel AI Gateway key with the chosen decision model and ordered fallbacks. Checked first: a refused key is not stored (422 \`jev_key_invalid\`). 409 \`jev_key_env\` while \`TYPESAFE_API_KEY\` is set. Recorded in every workspace's audit log, with the key's last 4 characters.`,
      security,
      request: { body: body(ApiKey) },
      responses: {
        200: json(Jev),
        ...errors,
        422: errorResponse("The key or the gateway decision models were refused"),
        503: errorResponse(
          "Model list or key check unavailable (`jev_models_unavailable`, `jev_gateway_check_unavailable`)",
        ),
        ...tooMany,
      },
    }),
    async (c) => {
      const user = c.get("user");
      const jev = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const input = c.req.valid("json");
      let apiKey: string | undefined;
      let from: { orgId: string; credentialId: string } | undefined;
      let gateway: JevGatewaySettings | undefined;
      if ("via" in input) {
        apiKey = input.apiKey;
        gateway = { model: input.model, fallbacks: input.fallbacks };
      } else if ("apiKey" in input) apiKey = input.apiKey;
      else {
        // The workspace's own OpenRouter key: its admins may already spend it, so its owner may hand it to Jev.
        await requirePermission(db, user.id, input.orgId, "manage_credentials");
        const keyWrappers = [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers];
        const credential = await decryptCredential(db, keyWrappers, input.orgId, input.credentialId);
        if (credential?.provider !== "openrouter" || credential.options?.endpoint) throw new NotFoundError();
        apiKey = credential.apiKey;
        from = { orgId: input.orgId, credentialId: input.credentialId };
      }
      try {
        return c.json(await withMonth(await jev.save(apiKey, user.id, from, gateway)), 200);
      } catch (error) {
        if (error instanceof ValidationError) {
          return apiError(c, jevErrorStatus(error.code), error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/jev/check",
      tags,
      summary: "Check the Jev key again, with its decision provider",
      description: `${notFound} An inconclusive gateway probe returns a retryable error and leaves the key and its state as they were.`,
      security,
      responses: {
        200: json(Jev),
        401: errors[401],
        404: errors[404],
        422: errorResponse("The gateway decision model was refused"),
        503: jevUnavailable,
        ...tooMany,
      },
    }),
    async (c) => {
      const user = c.get("user");
      const jev = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      try {
        return c.json(await withMonth(await jev.check()), 200);
      } catch (error) {
        if (error instanceof ValidationError) return apiError(c, jevErrorStatus(error.code), error.code, error.message);
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/jev",
      tags,
      summary: "Remove the Jev key",
      description: `${notFound} 409 \`jev_key_env\` while \`TYPESAFE_API_KEY\` is set. Recorded in every workspace's audit log.`,
      security,
      responses: { 200: json(Jev), 401: errors[401], 404: errors[404], 409: errors[409] },
    }),
    async (c) => {
      const user = c.get("user");
      const jev = await ownerOnly(user.id);
      return c.json(await withMonth(await jev.remove(user.id)), 200);
    },
  );

  return app;
}
