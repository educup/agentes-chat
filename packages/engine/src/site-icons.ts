import { siteDomain } from "@agenteschat/adapters";
import { type Database, desc, eq, inArray, lt, schema, sql } from "@agenteschat/db";
import { findSiteIcon, recheckSiteIcon, type SiteIconNet, serviceSiteIcon } from "./site-icon-find";
import { KNOWN_SITES } from "./site-icon-known";

const { siteIcons } = schema;

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const SITE_ICON_LIMITS = {
  /** Icons (and sites known to have none) each process answers from memory, for an hour. */
  kept: 2_000,
  keptMs: HOUR,
  /** A site with no row yet: long enough for a busy channel to ask once, short enough to show its icon when it comes. */
  unknownMs: 3_000,
  /** Sites looked at at once per process. */
  running: 8,
  /** A site named again within this long writes nothing. */
  namedMs: DAY / 2,
  /** Nobody named it for this long: its icon is still served, and no longer looked at. */
  restAfterMs: 30 * DAY,
  /** Nobody named it for this long: its row goes. */
  dropAfterMs: 180 * DAY,
  /** The longest wait between two looks at a site that answers no icon (1 day, then 2, 4, 8…). */
  missMaxDays: 30,
  /** The most rows kept, the latest named first: about 2.5 KB each, 11 at most. */
  rows: 50_000,
  /** The most sites one call names. */
  perCall: 50,
} as const;

/** One look in this many reads the site's page again, in case it moved its icon and left the old file in place. */
const WHOLE_LOOK_EVERY = 7;
/** Whoever takes a site's turn has this long before another process may. */
const TURN_MS = 2 * 60_000;

/** A site's icon; `none`: looked for, and it has none; `unknown`: nobody named the site yet, or it is on its way. */
export type SiteIconAnswer = { image: Uint8Array; etag: string } | "none" | "unknown";

export interface SiteIcons {
  /** What is kept for a domain (`siteDomain`). Never makes the server ask a site anything. */
  icon(domain: string): Promise<SiteIconAnswer>;
  /** Whether a domain is a well-known site, whose icon may be fetched because a link to it is on a screen. */
  wellKnown(domain: string): boolean;
  /**
   * A person or an agent's work named these hosts (a login saved, a page opened, a link typed): their icons are fetched
   * in the background and kept fresh. Resolves once recorded, never throws.
   */
  name(hosts: readonly string[]): Promise<void>;
  /** Looks at the sites whose time came, up to `running` at once, until none is left. */
  runDue(running?: number): Promise<void>;
  /** Drops what nobody named in months, and the oldest past `rows`. */
  prune(): Promise<number>;
}

export interface SiteIconDeps extends SiteIconNet {
  db: Database;
  fetchIcons?: boolean;
  now?: () => number;
  random?: () => number;
  log?: { warn(message: string, data?: Record<string, unknown>): void };
}

/**
 * Websites' icons (ADR 0278 §9). What leaves the server never depends on what an agent wrote: a site is asked only when
 * a person or an agent's finished work named it (`name`), or it is well known, and then by its registrable domain
 * alone. Showing an icon (`icon`) reads memory, then Postgres.
 */
export function createSiteIcons(deps: SiteIconDeps): SiteIcons {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const limits = SITE_ICON_LIMITS;
  const kept = new Map<string, { answer: SiteIconAnswer; until: number }>();
  const named = new Map<string, number>();
  let active = 0;

  /** Takes the turn of one site whose time came: the ones never looked at first. */
  const take = async () => {
    const at = new Date(now());
    const next = db
      .select({ domain: siteIcons.domain })
      .from(siteIcons)
      .where(sql`${siteIcons.dueAt} <= ${at}`)
      .orderBy(sql`${siteIcons.checkedAt} nulls first`)
      .limit(1)
      .for("update", { skipLocked: true });
    const [row] = await db
      .update(siteIcons)
      .set({ dueAt: new Date(now() + TURN_MS) })
      .where(eq(siteIcons.domain, sql`(${next})`))
      .returning();
    return row;
  };

  const look = async (row: typeof siteIcons.$inferSelect) => {
    const { domain, iconUrl: url, etag, lastModified } = row;
    const again = row.image && url && random() >= 1 / WHOLE_LOOK_EVERY;
    const found =
      (again ? await recheckSiteIcon({ url, etag, lastModified }, deps) : null) ??
      (await findSiteIcon(domain, deps)) ??
      (KNOWN_SITES.has(domain) ? await serviceSiteIcon(domain, deps) : null);
    const misses = found ? 0 : row.misses + 1;
    const days = found ? 1 : Math.min(2 ** (misses - 1), limits.missMaxDays);
    // Spread over the day, so sites first named together aren't all looked at together ever after.
    const next = new Date(now() + days * DAY * (0.85 + 0.3 * random()));
    await db
      .update(siteIcons)
      .set({
        ...(found && found !== "same"
          ? {
              image: Buffer.from(found.image).toString("base64"),
              iconUrl: found.url,
              etag: found.etag,
              lastModified: found.lastModified,
            }
          : {}),
        misses,
        checkedAt: new Date(now()),
        dueAt: sql`case when ${siteIcons.wantedAt} > ${new Date(now() - limits.restAfterMs)} then ${next}::timestamptz end`,
      })
      .where(eq(siteIcons.domain, domain));
    kept.delete(domain);
  };

  const worker = async () => {
    active++;
    try {
      for (let row = await take(); row; row = await take()) await look(row);
    } catch (error) {
      // The turn it took comes back by itself (`TURN_MS`).
      deps.log?.warn("site icons", { error: String(error) });
    } finally {
      active--;
    }
  };

  const runDue = async (running: number = limits.running) => {
    if (deps.fetchIcons === false) return;
    const free = Math.min(running, limits.running - active);
    await Promise.all(Array.from({ length: Math.max(0, free) }, worker));
  };

  return {
    wellKnown: (domain) => deps.fetchIcons !== false && KNOWN_SITES.has(domain),
    async icon(domain) {
      const hit = kept.get(domain);
      if (hit && hit.until > now()) {
        kept.delete(domain);
        kept.set(domain, hit);
        return hit.answer;
      }
      const [row] = await db
        .select({ image: siteIcons.image, checkedAt: siteIcons.checkedAt })
        .from(siteIcons)
        .where(eq(siteIcons.domain, domain));
      const image = row?.image ? new Uint8Array(Buffer.from(row.image, "base64")) : null;
      const answer: SiteIconAnswer = image
        ? { image, etag: `"${Bun.hash(image).toString(36)}"` }
        : row?.checkedAt
          ? "none"
          : "unknown";
      kept.delete(domain);
      if (kept.size >= limits.kept) kept.delete(kept.keys().next().value as string);
      kept.set(domain, { answer, until: now() + (answer === "unknown" ? limits.unknownMs : limits.keptMs) });
      return answer;
    },
    async name(hosts) {
      if (deps.fetchIcons === false) return;
      const since = now() - limits.namedMs;
      const domains = [...new Set(hosts.flatMap((h) => siteDomain(h) ?? []))]
        .filter((d) => (named.get(d) ?? 0) <= since)
        .slice(0, limits.perCall);
      if (domains.length === 0) return;
      const at = new Date(now());
      try {
        await db
          .insert(siteIcons)
          .values(domains.map((domain) => ({ domain, wantedAt: at, dueAt: at })))
          .onConflictDoUpdate({
            target: siteIcons.domain,
            set: { wantedAt: at, dueAt: sql`coalesce(${siteIcons.dueAt}, ${at}::timestamptz)` },
            setWhere: lt(siteIcons.wantedAt, new Date(since)),
          });
      } catch (error) {
        deps.log?.warn("site icons", { error: String(error) });
        return;
      }
      if (named.size > limits.kept * 5) named.clear();
      for (const d of domains) named.set(d, now());
      void runDue(domains.length);
    },
    runDue,
    async prune() {
      const old = await db
        .delete(siteIcons)
        .where(lt(siteIcons.wantedAt, new Date(now() - limits.dropAfterMs)))
        .returning({ domain: siteIcons.domain });
      const past = db
        .select({ domain: siteIcons.domain })
        .from(siteIcons)
        .orderBy(desc(siteIcons.wantedAt))
        .offset(limits.rows);
      const over = await db
        .delete(siteIcons)
        .where(inArray(siteIcons.domain, past))
        .returning({ domain: siteIcons.domain });
      return old.length + over.length;
    },
  };
}
