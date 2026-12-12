import {
  createForumPost,
  decideExternalApproval,
  ForumCreateSchema,
  ForumPatchSchema,
  ForumSettingsSchema,
  getForumSettings,
  listMessages,
  operationIdSchema,
  patchForumPost,
  setForumSettings,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";
import { Message } from "./schemas";

const params = OrgParams.extend({ channelId: z.uuid() });
const base = "/organizations/{orgId}/channels/{channelId}/forum";
const settings = ForumSettingsSchema.extend({ canManage: z.boolean() });
const common = { tags: ["Forum"], security };

export function forumRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const engine = { db: deps.db, pubsub: deps.adapters.pubsub };
  app.openapi(
    createRoute({
      ...common,
      method: "post",
      path: "/organizations/{orgId}/channels/{channelId}/messages/{messageId}/approval",
      summary: "Decide an external agent action as the requester",
      request: {
        params: params.extend({ messageId: z.uuid() }),
        body: body(z.strictObject({ decision: z.enum(["approve", "reject"]), operation_id: operationIdSchema })),
      },
      responses: { 200: json(z.object({ status: z.string() })), ...errors },
    }),
    async (c) =>
      c.json(
        await decideExternalApproval(engine, {
          ...c.req.valid("param"),
          ...c.req.valid("json"),
          userId: c.get("user").id,
        }),
        200,
      ),
  );
  app.openapi(
    createRoute({
      ...common,
      method: "get",
      path: `${base}/settings`,
      summary: "Read forum settings",
      request: { params },
      responses: { 200: json(settings), ...errors },
    }),
    async (c) => c.json(await getForumSettings(deps.db, { ...c.req.valid("param"), userId: c.get("user").id }), 200),
  );
  app.openapi(
    createRoute({
      ...common,
      method: "put",
      path: `${base}/settings`,
      summary: "Configure channel layout, templates and rules",
      request: { params, body: body(ForumSettingsSchema.partial()) },
      responses: { 200: json(settings), ...errors },
    }),
    async (c) =>
      c.json(
        await setForumSettings(engine, { ...c.req.valid("param"), userId: c.get("user").id }, c.req.valid("json")),
        200,
      ),
  );
  app.openapi(
    createRoute({
      ...common,
      method: "get",
      path: `${base}/posts`,
      summary: "Read forum roots with their replies",
      request: {
        params,
        query: z.object({
          before: z.iso.datetime().optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
      },
      responses: { 200: json(z.object({ messages: z.array(Message) })), ...errors },
    }),
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const { before, limit } = c.req.valid("query");
      const messages = await listMessages(deps.db, c.get("user").id, orgId, channelId, {
        forumOnly: true,
        includeReplies: true,
        before: before ? new Date(before) : undefined,
        limit: limit ?? 100,
      });
      return c.json({ messages }, 200);
    },
  );
  app.openapi(
    createRoute({
      ...common,
      method: "post",
      path: `${base}/posts`,
      summary: "Create a forum post",
      request: { params, body: body(ForumCreateSchema) },
      responses: { 201: json(Message), ...errors },
    }),
    async (c) => {
      const message = await createForumPost(
        engine,
        { ...c.req.valid("param"), userId: c.get("user").id },
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(message, 201);
    },
  );
  app.openapi(
    createRoute({
      ...common,
      method: "patch",
      path: `${base}/posts/{postId}`,
      summary: "Update a post or request resolution",
      request: { params: params.extend({ postId: z.uuid() }), body: body(ForumPatchSchema) },
      responses: { 200: json(Message), ...errors },
    }),
    async (c) => {
      const { postId, ...scope } = c.req.valid("param");
      const message = await patchForumPost(engine, { ...scope, userId: c.get("user").id }, postId, c.req.valid("json"));
      deps.wakeWorkers?.();
      return c.json(message, 200);
    },
  );
  return app;
}
