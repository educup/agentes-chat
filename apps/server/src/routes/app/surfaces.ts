import {
  confirmLink,
  listLinks,
  mintLinkCode,
  removeLink,
  requireSurface,
  setNudge,
  surfaceAllowed,
  surfaceOn,
  surfaceWorkspaces,
  switchLinkWorkspace,
  undoSurfaceLink,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { requestLimitIp } from "../../http/client-ip";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
} from "./context";

const tags = ["Account"];

const CODES_PER_HOUR = { limit: 10, windowMs: 3_600_000 };
/** As "This wasn't me": room for a few retries, never for guessing a token. */
const UNDO_PER_IP = { limit: 10, windowMs: 10 * 60_000 };
const Digits = z
  .string()
  .regex(/^\d{2}$/)
  .openapi({ description: "Two digits." });

const hour = z.number().int().min(0).max(23);
const Nudge = z
  .object({
    on: z.boolean(),
    afterHours: z.number().int().min(1).max(24).openapi({ description: "Hours something stays unread first." }),
    quietFrom: hour.openapi({ description: "No nudge from this hour (the person's time zone)…" }),
    quietTo: hour.openapi({ description: "…until this one. Equal: no quiet hours." }),
  })
  .openapi("SurfaceNudge");

const SurfaceLink = z
  .object({
    id: z.uuid(),
    status: z.enum(["pending", "active"]),
    display: z
      .string()
      .nullable()
      .openapi({ description: "What the surface shows of the sender: shown, never trusted." }),
    profileName: z.string().nullable().openapi({ description: "The sender's own name on the surface. Untrusted." }),
    orgId: z.uuid().nullable(),
    orgName: z.string().nullable(),
    createdAt: z.string(),
    confirmedAt: z.string().nullable(),
    expiresAt: z.string().nullable().openapi({ description: "Pending only: when it stops counting (10 minutes)." }),
    asked: z.boolean().openapi({
      description:
        "Pending only: asked for from the surface by my email address. Confirming takes the two digits its chat shows.",
    }),
    shared: z.boolean().openapi({
      description:
        "The same sender is linked to another account too, never said which. Pending: confirming adds mine beside it. Active: unlinking ends only mine.",
    }),
    nudge: Nudge,
  })
  .openapi("SurfaceLink");

const LinkParams = z.object({ id: z.uuid().openapi({ param: { name: "id", in: "path" } }) });
const off = errorResponse("Outside chat surfaces are off on this server (`surface.off`)");

/**
 * Linking an outside chat surface to the account (ADR 0187): the person mints a code here, types it on the surface,
 * then confirms the sender it came from. Per person, not per workspace; the link answers in one workspace at a time.
 */
export function surfaceRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  app.use("/me/surface-links", requireSession(deps.auth));
  app.use("/me/surface-links/*", requireSession(deps.auth));
  app.use("/organizations/*", requireSession(deps.auth));
  const linkDeps = {
    db,
    pubsub: adapters.pubsub,
    publicUrl: adapters.email.delivers === true ? deps.config.PUBLIC_URL : null,
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/me/surface-links",
      tags,
      security,
      summary: "The outside chat surface this server bridges to, whether I may link it, and my links",
      description:
        "`surface` is null and `allowed` false when the bridge is off. `allowed` decides whether the apps offer linking. `links`: active first, then pending ones younger than 10 minutes. `workspaces`: with an active link, the workspaces it can answer in (mine, whose assistant may talk to me), which are the ones `PUT /me/surface-links/{id}/workspace` takes.",
      responses: {
        200: json(
          z.object({
            surface: z.object({ name: z.string() }).nullable(),
            allowed: z.boolean(),
            links: z.array(SurfaceLink),
            workspaces: z.array(z.object({ orgId: z.uuid(), name: z.string() })),
          }),
        ),
        401: errors[401],
      },
    }),
    async (c) => {
      const user = c.get("user");
      const surface = surfaceOn();
      if (!surface) return c.json({ surface: null, allowed: false, links: [], workspaces: [] }, 200);
      const links = await listLinks(db, user.id);
      // Only a linked account chooses where it is answered, so only it pays for the list.
      const workspaces = links.some((l) => l.status === "active") ? await surfaceWorkspaces(db, user.id) : [];
      return c.json({ surface: { name: surface.name }, allowed: surfaceAllowed(user.email), links, workspaces }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/surface-link/code",
      tags,
      security,
      summary: "A code to type on the outside chat surface, linking it to me in this workspace",
      description:
        "Works for 10 minutes, once; earlier codes keep working until they expire. `openUrl` opens the surface with the code typed.",
      request: { params: OrgParams },
      responses: {
        201: json(z.object({ code: z.string(), openUrl: z.string(), expiresAt: z.string() })),
        401: errors[401],
        403: errorResponse("Not a member (`forbidden`), or not among who may link now (`surface.not_allowed`)"),
        404: off,
        409: errorResponse("The workspace's assistant can't talk to me (`surface.no_assistant`)"),
        429: errorResponse("More than 10 codes in an hour (`rate_limited`)"),
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const user = c.get("user");
      requireSurface();
      if (!surfaceAllowed(user.email)) {
        return apiError(c, 403, "surface.not_allowed", "Linking isn't open to this account yet");
      }
      if (!(await adapters.rateLimiter.consume(`surface-code:${user.id}`, CODES_PER_HOUR)).allowed) {
        return apiError(c, 429, "rate_limited", "Too many codes. Try again later.");
      }
      const minted = await mintLinkCode(db, user.id, orgId);
      return c.json({ ...minted, expiresAt: minted.expiresAt.toISOString() }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/me/surface-links/{id}/confirm",
      tags,
      security,
      summary: "Confirm a pending link: the sender it shows is me",
      description:
        "Replaces my other link (or moves this sender's link to the pending one's workspace). The surface then says the link is active. A sender linked to other accounts (`shared`) keeps those links, up to 5 accounts in all, and each of those accounts is told that another one was linked to the same sender. A link that was `asked` for from the surface takes `digits`, the two its chat shows, in one try. They are checked against every request of mine still waiting, each of which they spend: the one whose digits they are is confirmed, even when it is not `{id}`, and the answer is that link. None: every request ends. Several: every request ends too, and the sender asks again.",
      request: { params: LinkParams, body: body(z.object({ digits: Digits.optional() })) },
      responses: {
        200: json(SurfaceLink),
        ...errors,
        404: errorResponse(
          "Not mine, not pending, older than 10 minutes, or sent digits it was not asked for (`surface.link_gone`), or off (`surface.off`)",
        ),
        403: errorResponse(
          "Not among who may link now (`surface.not_allowed`), or wrong digits, which end the request (`surface.digits_wrong`)",
        ),
        409: errorResponse(
          "The sender is linked to 5 other accounts already (`surface.accounts_full`), `surface.no_workspace`, `surface.no_assistant`, an asked link sent without digits (`surface.digits_needed`), or digits that two waiting requests share, which end them all (`surface.digits_shared`)",
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const user = c.get("user");
      if (surfaceOn() && !surfaceAllowed(user.email)) {
        return apiError(c, 403, "surface.not_allowed", "Linking isn't open to this account yet");
      }
      return c.json(await confirmLink(linkDeps, user.id, id, c.req.valid("json").digits), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/me/surface-links/{id}/workspace",
      tags,
      security,
      summary: "Choose the workspace my link on the outside chat surface answers in",
      description:
        "One of my workspaces whose assistant may talk to me. The link stays as it is: its nudge and its sender. What I write on the surface from now on goes there.",
      request: { params: LinkParams, body: body(z.object({ orgId: z.uuid() })) },
      responses: {
        200: json(SurfaceLink),
        ...errors,
        403: errorResponse("Not among who may link now (`surface.not_allowed`)"),
        404: errorResponse("Not my active link (`surface.link_gone`), or off (`surface.off`)"),
        409: errorResponse("`surface.no_workspace` or `surface.no_assistant`"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const user = c.get("user");
      requireSurface();
      if (!surfaceAllowed(user.email)) {
        return apiError(c, 403, "surface.not_allowed", "Linking isn't open to this account yet");
      }
      const { view } = await switchLinkWorkspace(linkDeps, { userId: user.id }, id, c.req.valid("json").orgId);
      return c.json(view, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/me/surface-links/{id}/nudge",
      tags,
      security,
      summary: "My unread nudge on the surface: on or off, its delay, its quiet hours",
      description:
        "ADR 0234. On an active link of mine. The nudge comes at most once a day, only when no phone of mine takes pushes and I wrote through the surface in the last 30 days.",
      request: { params: LinkParams, body: body(Nudge.partial()) },
      responses: {
        200: json(Nudge),
        401: errors[401],
        404: errorResponse("Not mine or not active (`surface.link_gone`), or off (`surface.off`)"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      requireSurface();
      return c.json(await setNudge(db, c.get("user").id, id, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/me/surface-links/{id}",
      tags,
      security,
      summary: "Cancel a pending link or unlink an active one",
      description: "Only my own link ends: another account linked to the same sender stays linked.",
      request: { params: LinkParams },
      responses: {
        ...noContent,
        401: errors[401],
        404: errorResponse("Not mine (`surface.link_gone`), or off (`surface.off`)"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      requireSurface();
      await removeLink(linkDeps, c.get("user").id, id);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/surface-undo",
      tags,
      summary: "“Not you? Unlink it”: end the outside chat surface link the email told about",
      description:
        'Public, from the undo page the "linked" email links to (`/email-undo?kind=surface&token=`), never from the link itself: mail scanners open links. Once, within 7 days: ends that link if it is still active (`unlinked` false when it already ended); `surface` and `display` name what the email told about. 404 `surface.undo_gone` once used or run out. 10 tries per 10 minutes per IP address (429 `rate_limited`).',
      request: { body: body(z.object({ token: z.string().min(16).max(200) })) },
      responses: {
        ...errors,
        200: json(z.object({ unlinked: z.boolean(), surface: z.string(), display: z.string().nullable() })),
        404: errorResponse("Used or run out (`surface.undo_gone`)"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
      const limit = await adapters.rateLimiter.consume(`surface-undo:${ip}`, UNDO_PER_IP);
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many requests. Try again later.");
      return c.json(await undoSurfaceLink(linkDeps, c.req.valid("json").token), 200);
    },
  );

  return app;
}
