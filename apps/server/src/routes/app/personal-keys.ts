import {
  checkPersonalKey,
  createPersonalKey,
  listPersonalKeys,
  NotFoundError,
  personalKeyUsage,
  removePersonalKey,
  rotatePersonalKey,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  keyTester,
  OrgParams,
  requireSession,
  security,
} from "./context";
import { credentialOut } from "./credential-view";
import { Credential, ProviderId } from "./schemas";

const PersonalKey = Credential.extend({ owned: z.literal(true) }).openapi("PersonalKey");
const KeyParams = OrgParams.extend({ credentialId: z.uuid() });
const tags = ["Personal keys"];
const collection = "/organizations/{orgId}/personal-keys";
const item = "/organizations/{orgId}/personal-keys/{credentialId}";

export function personalKeyRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "get",
      path: collection,
      tags,
      security,
      summary: "List the owner's personal model keys",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({ credentials: z.array(PersonalKey), usage: z.object({ costUsd: z.number(), tokens: z.number() }) }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const [rows, usage] = await Promise.all([
        listPersonalKeys(db, actorId, orgId),
        personalKeyUsage(db, actorId, orgId),
      ]);
      return c.json(
        {
          credentials: rows.map((row) => ({ ...credentialOut(row), owned: true as const })),
          usage: { tokens: usage.tokens, costUsd: usage.costNanoUsd / 1e9 },
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: collection,
      tags,
      security,
      summary: "Save a key for the owner's personal agents",
      request: {
        params: OrgParams,
        body: body(
          z
            .object({
              provider: ProviderId,
              label: z.string().max(80).default(""),
              apiKey: z.string().min(8).max(4000),
              workspaceId: z.string().max(128).nullable().optional(),
              organization: z.string().max(128).nullable().optional(),
              project: z.string().max(128).nullable().optional(),
            })
            .strict(),
        ),
      },
      responses: { 201: json(PersonalKey, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const row = await createPersonalKey(db, adapters.keyWrapper, actorId, orgId, c.req.valid("json"), {
        fetch: deps.extras?.http,
        verify: (await keyTester(deps, actorId))?.verifyKey,
        keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      });
      return c.json({ ...credentialOut(row), owned: true as const }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: item,
      tags,
      security,
      summary: "Replace the owner's personal key",
      request: {
        params: KeyParams,
        body: body(z.object({ apiKey: z.string().min(8).max(4000), label: z.string().max(80).optional() }).strict()),
      },
      responses: { 200: json(PersonalKey), ...errors },
    }),
    async (c) => {
      const { orgId, credentialId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const row = await rotatePersonalKey(db, adapters.keyWrapper, actorId, orgId, credentialId, c.req.valid("json"), {
        fetch: deps.extras?.http,
        verify: (await keyTester(deps, actorId))?.verifyKey,
      });
      return c.json({ ...credentialOut(row), owned: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/personal-keys/{credentialId}/check",
      tags,
      security,
      summary: "Check the owner's stored personal key",
      request: { params: KeyParams },
      responses: { 200: json(z.object({ check: z.enum(["ok", "unchecked"]) })), ...errors },
    }),
    async (c) => {
      const { orgId, credentialId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const gateway = deps.extras?.context?.gateway;
      const check = gateway ? await checkPersonalKey(db, gateway, actorId, orgId, credentialId) : "unchecked";
      if (!gateway) {
        const keys = await listPersonalKeys(db, actorId, orgId);
        if (!keys.some((row) => row.id === credentialId)) throw new NotFoundError("Credential not found");
      }
      return c.json({ check }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: item,
      tags,
      security,
      summary: "Revoke the owner's personal key",
      request: { params: KeyParams },
      responses: { 200: json(z.object({ ok: z.literal(true) })), ...errors },
    }),
    async (c) => {
      const { orgId, credentialId } = c.req.valid("param");
      await removePersonalKey(db, c.get("user").id, orgId, credentialId);
      return c.json({ ok: true as const }, 200);
    },
  );

  return app;
}
