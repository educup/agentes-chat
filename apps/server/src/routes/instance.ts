import { countUsers, HOST_LOGO_PATH, hostLogoFile, hostLook, isAgentesCloud } from "@agenteschat/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { authUiConfig, signupOpen } from "../auth";
import { apiError } from "../http/errors";
import { imageFile } from "../http/image-file";
import type { AppDeps } from "./app/context";

/**
 * The app API contract this server speaks and the oldest one it still serves. Raise `API` when the phone or
 * desktop app needs something new from the server; raise `MIN_API` only when older apps can no longer work
 * with it, since they then ask to be updated. 2: agents' own images (ADR 0282), which an app offers only where the
 * server takes them.
 */
// 3: personal agents (ADR 0283 §11, `PERSONAL_AGENTS_API`): an app that speaks it sends `personal=1` on the agent list
// and renders a personal agent from the ids a message stores; older ones get only their own personal agents. 2 is the
// external agents' contract (ADR 0281).
export const PERSONAL_AGENTS_API = 3;
const API = PERSONAL_AGENTS_API;
const MIN_API = 1;

const InstanceResponse = z
  .object({
    name: z.literal("agentes.chat"),
    version: z.string(),
    api: z.number().int().openapi({ description: "The app API contract this server speaks." }),
    minApi: z.number().int().openapi({ description: "The oldest app API contract it still serves." }),
    url: z
      .string()
      .openapi({ description: "This server's own address (`PUBLIC_URL`).", example: "https://chat.example.com" }),
    sourceUrl: z.string().openapi({
      description: "Where to get this server's source code (`SOURCE_URL`, AGPL-3.0 section 13).",
      example: "https://github.com/agentes-chat/agentes-chat",
    }),
    signIn: z.object({ email: z.boolean(), google: z.boolean(), github: z.boolean(), apple: z.boolean() }),
    signup: z.enum(["open", "invite"]).openapi({ description: "`invite`: only people with an invitation sign up." }),
    ownerClaim: z.boolean().openapi({
      description: "No account yet, and only the owner link (`/owner#claim=…`) creates the first one.",
    }),
    cloud: z.boolean().openapi({
      description:
        "One of agentes.chat's own servers (`PUBLIC_URL` on agentes.chat): `/terms` and `/privacy` show agentes.chat Cloud's Terms and Privacy Policy.",
    }),
  })
  .openapi("Instance");

const route = createRoute({
  method: "get",
  path: "/instance",
  tags: ["System"],
  summary: "What this server is",
  description:
    "Public, nothing secret. The phone and desktop apps check it before using a server: that it is agentes.chat, on an API they speak, and how people sign in.",
  responses: { 200: { description: "OK", content: { "application/json": { schema: InstanceResponse } } } },
});

export function registerInstance(api: OpenAPIHono, deps: AppDeps, version: string) {
  // The desktop app's web view (origin `tauri://localhost`) reads it with fetch: public data, no credentials.
  api.use("/instance", async (c, next) => {
    await next();
    c.res.headers.set("access-control-allow-origin", "*");
  });

  // A registered host's logo (ADR 0194), for its pages before sign-in: the request's own host's, never another's.
  api.get(HOST_LOGO_PATH.replace(/^\/api/, ""), async (c) => {
    const file = await hostLogoFile({ db: deps.db, blobs: deps.adapters.platformBlobs }, c.req.header("host"));
    if (!file) return apiError(c, 404, "not_found", "Not found");
    return imageFile(file, { "cache-control": "public, max-age=300", "cross-origin-resource-policy": "same-origin" });
  });

  api.openapi(route, async (c) => {
    const { config } = deps;
    const users = await countUsers(deps.db);
    const open = await signupOpen(deps.db, config, users);
    return c.json(
      {
        name: "agentes.chat" as const,
        version,
        api: API,
        minApi: MIN_API,
        url: new URL(config.PUBLIC_URL).origin,
        sourceUrl: config.SOURCE_URL,
        signIn: {
          email: true,
          ...authUiConfig(config, Boolean(await hostLook(deps.db, c.req.header("host")))).socialProviders,
        },
        signup: open ? ("open" as const) : ("invite" as const),
        ownerClaim: users === 0 && Boolean(config.OWNER_CLAIM_SHA256),
        cloud: isAgentesCloud(config.PUBLIC_URL),
      },
      200,
    );
  });
}
