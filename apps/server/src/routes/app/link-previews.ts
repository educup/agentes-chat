import { createLinkPreviews, getMembership, LINK_PREVIEW_LIMITS, mayPreviewLink } from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

/**
 * Previews one person's apps may ask for: every link of the conversations they scroll through, never a script using
 * this server to read pages for it.
 */
export const LINK_PREVIEWS_PER_PERSON = { limit: 120, windowMs: 60_000 };

const LinkPreview = z
  .object({
    url: z.string().openapi({ description: "The address asked for." }),
    title: z.string().nullable().openapi({ description: "The page's own title (outside text)." }),
    description: z.string().nullable().openapi({ description: "Outside text." }),
    siteName: z.string().nullable().openapi({ description: "`og:site_name`, or the oEmbed provider's name." }),
    image: z.string().nullable().openapi({ description: "A thumbnail path on this server, or null." }),
    icon: z.string().nullable().openapi({ description: "Reserved for older clients. Always null." }),
  })
  .openapi("LinkPreview");

/**
 * Link previews (ADR 0278): what a page says about itself, read by this server for an address in a message that no
 * agent made up (`mayPreviewLink`), so the reader's app never opens the page to show its card. One cache for the
 * process (`createLinkPreviews`).
 */
export function linkPreviewRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const previews = createLinkPreviews({
    http: deps.extras?.http,
    resolveHost: deps.extras?.resolveHost,
    proxyImages: true,
  });

  const ThumbnailParams = OrgParams.extend({ messageId: z.uuid(), imageId: z.uuid() });
  app.get("/organizations/:orgId/link-preview-thumbnail/:messageId/:imageId", async (c) => {
    const params = ThumbnailParams.safeParse(c.req.param());
    const notFound = () => apiError(c, 404, "not_found", "No link preview thumbnail");
    if (!deps.config.LINK_PREVIEWS || !params.success) return notFound();
    const { orgId, messageId, imageId } = params.data;
    const { id: userId } = c.get("user");
    const cached = previews.thumbnail(imageId);
    if (
      !cached ||
      !(await getMembership(deps.db, userId, orgId)) ||
      !(await mayPreviewLink(deps.db, userId, orgId, messageId, cached.url))
    )
      return notFound();
    return c.body(cached.image as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "image/webp",
      "cache-control": "private, no-store",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/link-preview",
      tags: ["Chat"],
      security,
      summary: "What a page says about itself (Open Graph, oEmbed), for the card under a link in a message (members)",
      description:
        "`preview` is null when previews are off or there is nothing to show: no `messageId` (a message the person reads, with this address in it), an address in an agent's message that neither a person typed there nor its run found by a web search or opened, not an https address, an address on a private network, a page that didn't answer in 5 s or has no title. Kept by the server for a day (an hour when empty). 429 past 120 a minute.",
      request: {
        params: OrgParams,
        query: z.object({
          url: z.string().min(1).max(LINK_PREVIEW_LIMITS.urlMax),
          messageId: z.uuid().optional().openapi({ description: "The message the address is in." }),
        }),
      },
      responses: {
        200: json(z.object({ preview: LinkPreview.nullable() })),
        429: errorResponse("Too many requests"),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { url, messageId } = c.req.valid("query");
      const user = c.get("user");
      if (!(await getMembership(deps.db, user.id, orgId))) {
        return apiError(c, 403, "forbidden", "You are not a member of this organization");
      }
      if (!deps.config.LINK_PREVIEWS) return c.json({ preview: null }, 200);
      if (!(await deps.adapters.rateLimiter.consume(`link-previews:${user.id}`, LINK_PREVIEWS_PER_PERSON)).allowed) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      // An app from before `messageId` gets no card: only a message's own link is ever read.
      const allowed = messageId ? await mayPreviewLink(deps.db, user.id, orgId, messageId, url) : false;
      const preview = allowed && messageId ? await previews.preview(url) : null;
      if (preview?.image && messageId) {
        preview.image = `/api/app/organizations/${orgId}/link-preview-thumbnail/${messageId}/${preview.image}`;
      }
      // The app keeps it for as long: a conversation scrolled back and forth asks once.
      c.header("Cache-Control", "private, max-age=3600");
      return c.json({ preview }, 200);
    },
  );

  return app;
}
