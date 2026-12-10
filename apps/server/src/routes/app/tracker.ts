import { isIP } from "node:net";
import type { ProductAnalyticsSender } from "@agenteschat/adapters";
import {
  ANALYTICS_EVENTS,
  cleanReferrer,
  TRACKER_ID,
  TRACKER_LIMITS,
  TRACKER_PATH,
  type TrackerCall,
  UTM_KEYS,
  utmQuery,
} from "@agenteschat/analytics";
import { eq, schema } from "@agenteschat/db";
import { resolveLocale } from "@agenteschat/i18n/locale";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { sessionUser } from "../../auth";
import { requestIp, requestLimitIp } from "../../http/client-ip";
import { asksFirst } from "../../http/consent-region";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json } from "./context";

const tags = ["Account"];

/** Tracker calls from one address in a minute: a few tabs and a phone at work, never a loop. */
const CALLS_PER_IP = { limit: 240, windowMs: 60_000 };
/** The app's user agent, passed on at most this long. */
const USER_AGENT_MAX = 500;

const Id = z.string().regex(TRACKER_ID);
const Path = z
  .string()
  .regex(TRACKER_PATH)
  .openapi({ description: "A route's template (`/org/$orgId/c/$channelId`) or a flow's step, never an address." });
const Title = z
  .union([z.literal(""), z.string().regex(TRACKER_PATH)])
  .openapi({ description: "Fixed per screen: its template, never a page's own title." });
const Host = z.string().regex(/^[A-Za-z0-9.-]{1,253}$/);
const Short = (max: number) => z.string().max(max);
const Pixels = z.int().min(0).max(100_000);
const Platform = z.enum(["ios", "android"]).optional();
const Utm = z.object(Object.fromEntries(UTM_KEYS.map((key) => [key, Short(200).optional()])));
const Props = z
  .record(
    z.string().max(TRACKER_LIMITS.propKey),
    z.union([z.string().max(TRACKER_LIMITS.propText), z.number(), z.boolean()]),
  )
  .refine((props) => Object.keys(props).length <= TRACKER_LIMITS.props, "Too many properties");

const View = z
  .object({
    visitorId: Id,
    sessionId: Id,
    pageViewId: Id,
    path: Path,
    hostname: Host.optional(),
    title: Title,
    referrer: Short(TRACKER_LIMITS.referrer),
    queryString: Short(1000),
    screenWidth: Pixels,
    screenHeight: Pixels,
    utmParams: Utm.optional(),
    platform: Platform,
    osVersion: Short(TRACKER_LIMITS.device).optional(),
    appVersion: Short(TRACKER_LIMITS.device).optional(),
    deviceModel: Short(TRACKER_LIMITS.device).optional(),
  })
  .openapi("TrackerView");
const Event = z
  .object({
    visitorId: Id,
    sessionId: Id,
    eventName: z.enum(ANALYTICS_EVENTS),
    properties: Props.optional(),
    path: Path,
    hostname: Host.optional(),
    title: Title,
    queryString: Short(1000).optional(),
    platform: Platform,
  })
  .openapi("TrackerEvent");
const Identify = z.object({ visitorId: Id }).openapi("TrackerIdentify");
const Duration = z
  .object({
    pageViewId: Id,
    duration: z.int().min(1).max(TRACKER_LIMITS.durationMax),
    scrollDepth: z.int().min(0).max(100).optional(),
    clickCount: z.int().min(0).max(100_000).optional(),
  })
  .openapi("TrackerDuration");
const Heartbeat = z.object({ visitorId: Id, sessionId: Id }).openapi("TrackerHeartbeat");
const IdentifyAnswer = z
  .object({
    visitorId: Id.optional().openapi({ description: "The visitor the collector keeps for this person, when another." }),
    resetSession: z
      .boolean()
      .optional()
      .openapi({ description: "The visit was someone else's: the app starts a session of its own." }),
  })
  .openapi("TrackerIdentifyAnswer");

const responses = {
  202: { description: "Taken: forwarded to the collector" },
  204: { description: "Dropped: this server collects nothing, or the person turned it off or wasn't asked yet" },
  400: errors[400],
  413: errorResponse("Too large"),
  429: errorResponse("Too many calls from this address"),
};

const ABOUT =
  "Product analytics' tracker (ADR 0274, `@agenteschat/analytics`): the apps post each call here, and this server forwards it at once to its collector (`ANALYTICS_API_URL`, at `<url>/t/{call}`) with the visitor's address and user agent. Anyone may send it, signed in or not; for a signed-in person who turned analytics off (`PUT /me/product-analytics`), for anyone who didn't turn it on where the law asks first (the EEA, the UK, Switzerland, or a place this server can't tell), and where this server collects nothing, it is dropped.";

/** A call `admit` drops with its answer, or the collector it goes to and who is signed in. */
type Admitted =
  | { drop: Response }
  | {
      collector: ProductAnalyticsSender;
      person: { id: string; email: string; language: string | null } | null;
    };

/** The tracker's calls (`POST /t/{call}`), forwarded to the collector as they come. */
export function trackerRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const { db, config } = deps;

  /**
   * Whether a call goes, and who sends it: `drop` where this server collects nothing, for an address over its limit
   * for a signed-in person who turned analytics off, and where the law asks first (`asksFirst`) for anyone who didn't
   * say yes; else the collector and the person, if one is signed in.
   */
  async function admit(c: Context): Promise<Admitted> {
    const collector = deps.adapters.productAnalytics;
    if (!collector) return { drop: c.body(null, 204) };
    const ip = requestLimitIp(c.req.raw.headers, config.TRUSTED_PROXIES);
    const limit = await deps.adapters.rateLimiter.consume(`tracker:${ip}`, CALLS_PER_IP);
    if (!limit.allowed) return { drop: apiError(c, 429, "rate_limited", "Too many calls") };
    const asks = asksFirst(c.req.raw.headers);
    const user = await sessionUser(deps.auth, c.req.raw.headers);
    if (!user) return asks ? { drop: c.body(null, 204) } : { collector, person: null };
    const [row] = await db
      .select({ on: schema.users.productAnalytics, locale: schema.users.locale })
      .from(schema.users)
      .where(eq(schema.users.id, user.id));
    if (!row || !(row.on ?? !asks)) return { drop: c.body(null, 204) };
    return {
      collector,
      person: { id: user.id, email: user.email, language: row.locale ? resolveLocale(row.locale) : null },
    };
  }

  const from = (c: Context) => {
    const ip = requestIp(c.req.raw.headers, config.TRUSTED_PROXIES);
    // Only an address: a header that says something else (or none at all) places the visit nowhere.
    return { ip: isIP(ip) ? ip : null, userAgent: c.req.header("user-agent")?.slice(0, USER_AGENT_MAX) ?? null };
  };

  /** Forwards a call without waiting for the collector: the app needs no answer. */
  async function pass(c: Context, call: Exclude<TrackerCall, "i">, payload: unknown): Promise<Response> {
    const admitted = await admit(c);
    if ("drop" in admitted) return admitted.drop;
    admitted.collector.forward(call, payload, from(c)).catch((error: unknown) => {
      deps.log?.debug("product analytics: the collector didn't take a call", { call, error: String(error) });
    });
    return c.body(null, 202);
  }

  app.openapi(
    createRoute({
      method: "post",
      path: "/t/e",
      tags,
      summary: "Tracker: a page or screen view",
      description: `${ABOUT} Its query keeps only its \`utm_*\` part, and its referrer only its origin and path.`,
      request: { body: body(View) },
      responses,
    }),
    async (c) => {
      const view = c.req.valid("json");
      return pass(c, "e", { ...view, referrer: cleanReferrer(view.referrer), queryString: utmQuery(view.queryString) });
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/t/ce",
      tags,
      summary: "Tracker: an event",
      description: `${ABOUT} Events are the closed list of \`@agenteschat/analytics\`, with ids, counts and choices.`,
      request: { body: body(Event) },
      responses,
    }),
    async (c) => {
      const event = c.req.valid("json");
      const queryString = event.queryString === undefined ? {} : { queryString: utmQuery(event.queryString) };
      return pass(c, "ce", { ...event, ...queryString });
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/t/b",
      tags,
      summary: "Tracker: how long a view lasted",
      description: ABOUT,
      request: { body: body(Duration) },
      responses,
    }),
    async (c) => pass(c, "b", c.req.valid("json")),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/t/h",
      tags,
      summary: "Tracker: a visit coming back",
      description: ABOUT,
      request: { body: body(Heartbeat) },
      responses,
    }),
    async (c) => pass(c, "h", c.req.valid("json")),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/t/i",
      tags,
      summary: "Tracker: who is signed in",
      description: `${ABOUT} The app says only its visitor; this server adds who is signed in (account id, e-mail, language) and answers with what the collector said back: the visitor it keeps for this person and whether the visit starts a session of its own. Signed out: dropped.`,
      request: { body: body(Identify) },
      responses: { 200: json(IdentifyAnswer, "The collector's answer, or nothing"), ...responses },
    }),
    async (c): Promise<Response> => {
      const admitted = await admit(c);
      if ("drop" in admitted) return admitted.drop;
      const { collector, person } = admitted;
      if (!person) return c.body(null, 204);
      const payload = {
        visitorId: c.req.valid("json").visitorId,
        userId: person.id,
        email: person.email,
        ...(person.language ? { metadata: { language: person.language } } : {}),
      };
      try {
        const answer = await collector.forward("i", payload, from(c));
        const said = IdentifyAnswer.safeParse(answer.body);
        return c.json(answer.status < 300 && said.success ? said.data : {}, 200);
      } catch {
        // The collector out of reach: the app goes on as it was.
        return c.json({}, 200);
      }
    },
  );

  return app;
}
