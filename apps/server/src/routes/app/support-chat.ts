import { createHmac } from "node:crypto";
import { supportChatOf } from "@agenteschat/config";
import { isEmailVerified } from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError } from "../../http/errors";
import { type AppDeps, createAppRouter, errors, json, requireSession, security } from "./context";

/** Who the person is to the support chat (`SUPPORT_CHAT_*`): the chat trusts the id only with this server's HMAC. */
export function supportChatRoutes(deps: AppDeps) {
  const chat = supportChatOf(deps.config);
  const app = createAppRouter(deps);
  app.use("/support-chat/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "get",
      path: "/support-chat/identity",
      tags: ["Support chat"],
      security,
      summary: "Who I am to the support chat",
      description:
        "My id signed with the support chat's identity key (HMAC-SHA256, hex), with my name and, once confirmed, my email, for its `set-user`. 404 `support_chat.off` when this server has no support chat (`auth-config`'s `supportChat` is null).",
      responses: {
        200: json(
          z.object({
            identifier: z.string(),
            identifierHash: z.string(),
            name: z.string(),
            email: z.string().optional().openapi({
              description:
                "Absent until the address is confirmed: the chat merges an earlier contact with the same email into this one.",
            }),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      if (!chat) return apiError(c, 404, "support_chat.off", "This server has no support chat");
      const user = c.get("user");
      const verified = (await isEmailVerified(deps.db, user.id)) === true;
      return c.json(
        {
          identifier: user.id,
          identifierHash: createHmac("sha256", chat.hmacToken).update(user.id).digest("hex"),
          name: user.name,
          ...(verified ? { email: user.email } : {}),
        },
        200,
      );
    },
  );

  return app;
}
