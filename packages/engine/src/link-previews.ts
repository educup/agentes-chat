import { isIP } from "node:net";
import { cleanOutside, decodeEntities } from "@agenteschat/adapters";
import { assertPublicHttpsUrl, publicHttpsFetch, type ResolveHost } from "./net-guard";
import { siteIconPicture } from "./site-icon-picture";

/**
 * Link previews (ADR 0278): what a page says about itself (Open Graph, Twitter cards, its `<title>`, oEmbed), read by
 * this server for an address written in a message, so the reader's app never opens the page itself and a page never
 * learns who reads about it. Every hop goes through the outbound guard (`net-guard.ts`); nothing is kept but the few
 * words and addresses below, in this process's memory.
 */
export interface LinkPreview {
  /** The address asked for, as asked. */
  url: string;
  title: string | null;
  description: string | null;
  /** `og:site_name`, or the oEmbed provider's name. */
  siteName: string | null;
  /** https only, absolute. */
  image: string | null;
  /** The thumbnail queue was busy. The apps can retry while showing the card. */
  thumbnailPending?: true;
  /** The page's declared icon (`apple-touch-icon` first, else the largest `icon`): https only, absolute. */
  icon: string | null;
}

export const LINK_PREVIEW_LIMITS = {
  /** Longest address read: a longer one is no link a person wrote. */
  urlMax: 2048,
  /** The most of a page read: its head is what matters, and reading stops at `</head>`. */
  pageBytes: 512 * 1024,
  /** An oEmbed answer is a few hundred bytes. */
  oembedBytes: 64 * 1024,
  /** For the whole preview: the page, its redirects and an oEmbed answer. */
  timeoutMs: 5_000,
  /** Redirects followed (each hop checked again). */
  maxHops: 4,
  titleMax: 200,
  descriptionMax: 300,
  /** Previews kept in memory, most recently asked last. */
  kept: 2_000,
  /** A page's words change rarely; a page that showed nothing is asked again sooner. */
  keptMs: 24 * 60 * 60_000,
  failedMs: 60 * 60_000,
  thumbnailConcurrency: 2,
  thumbnailQueue: 8,
} as const;

/** Sites serve their cards to a crawler that says what it is; the one `web-tools.ts` reads pages with. */
const USER_AGENT = "Mozilla/5.0 (compatible; agentes.chat; +https://agentes.chat)";

export interface LinkPreviewDeps {
  /** Outbound HTTP (tests inject a fake); absent: the guarded `publicHttpsFetch`. */
  http?: typeof fetch;
  /** DNS for the guard (tests: fake). */
  resolveHost?: ResolveHost;
  now?: () => number;
  /** For tests: a shorter wait than `LINK_PREVIEW_LIMITS.timeoutMs`. */
  timeoutMs?: number;
  /** Store the image as a local thumbnail and return its opaque cache ID. */
  proxyImages?: boolean;
}

export interface LinkPreviews {
  /** The preview of an https address, or null: nothing to show (not https, refused, failed, no title). Never throws. */
  preview(workspaceId: string, url: string): Promise<LinkPreview | null>;
  thumbnail(workspaceId: string, id: string): { url: string; image: Uint8Array } | null;
}

const THUMBNAIL_BYTES = 1024 * 1024;
const THUMBNAIL_OUTPUT = { side: 256, bytes: 64 * 1024, maxSourceSide: 2048 };
const THUMBNAILS_KEPT = 512;

// Bound downloads and decodes across every workspace and every preview service in this process.
const waitingThumbnails: (() => void)[] = [];
let activeThumbnails = 0;

/** Undefined means this request ran out of queue space or time, so its preview can try again later. */
async function readQueuedThumbnail(
  signal: AbortSignal,
  read: () => Promise<Uint8Array | null>,
): Promise<Uint8Array | null | undefined> {
  if (activeThumbnails < LINK_PREVIEW_LIMITS.thumbnailConcurrency) {
    activeThumbnails++;
  } else {
    if (waitingThumbnails.length >= LINK_PREVIEW_LIMITS.thumbnailQueue) return undefined;
    await new Promise<void>((resume) => waitingThumbnails.push(resume));
  }
  try {
    return signal.aborted ? undefined : await read();
  } finally {
    const next = waitingThumbnails.shift();
    if (next) next();
    else activeThumbnails--;
  }
}

/**
 * The address as a preview is kept by: https only, no user or password, no fragment (a page's `#part` is the same
 * page). Null for anything else.
 */
export function linkPreviewKey(raw: string): string | null {
  if (raw.length > LINK_PREVIEW_LIMITS.urlMax) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  url.hash = "";
  return url.toString();
}

/**
 * One cache per service (ADR 0278), keyed by workspace and address. Concurrent asks for the same key share a fetch.
 */
export function createLinkPreviews(deps: LinkPreviewDeps = {}): LinkPreviews {
  const now = deps.now ?? Date.now;
  const kept = new Map<string, { value: LinkPreview | null; expires: number }>();
  const loading = new Map<string, Promise<LinkPreview | null>>();
  const thumbnails = new Map<string, { workspaceId: string; url: string; image: Uint8Array; expires: number }>();

  const { resolveHost } = deps;
  const http =
    deps.http ??
    publicHttpsFetch({
      publicOnly: true,
      ...(resolveHost
        ? { resolve: async (host) => (await resolveHost(host)).map((address) => ({ address, family: isIP(address) })) }
        : {}),
    });

  const keep = (key: string, value: LinkPreview | null) => {
    kept.delete(key);
    if (kept.size >= LINK_PREVIEW_LIMITS.kept) {
      const oldest = kept.keys().next().value;
      if (oldest !== undefined) kept.delete(oldest);
    }
    kept.set(key, {
      value,
      expires: now() + (value ? LINK_PREVIEW_LIMITS.keptMs : LINK_PREVIEW_LIMITS.failedMs),
    });
  };

  return {
    thumbnail(workspaceId, id) {
      const hit = thumbnails.get(id);
      if (!hit || hit.workspaceId !== workspaceId) return null;
      thumbnails.delete(id);
      if (hit.expires <= now()) return null;
      thumbnails.set(id, hit);
      return hit;
    },
    async preview(workspaceId, raw) {
      const url = linkPreviewKey(raw);
      if (!url) return null;
      const key = JSON.stringify([workspaceId, url]);
      const hit = kept.get(key);
      if (hit && hit.expires > now() && (!deps.proxyImages || !hit.value?.image || thumbnails.has(hit.value.image))) {
        kept.delete(key);
        kept.set(key, hit);
        return hit.value && { ...hit.value, url: raw };
      }
      let load = loading.get(key);
      if (!load) {
        load = readPreview(url, deps, http)
          .catch(() => null)
          .then(async (value) => {
            if (!deps.proxyImages || !value) {
              keep(key, value);
              return value;
            }
            const signal = AbortSignal.timeout(deps.timeoutMs ?? LINK_PREVIEW_LIMITS.timeoutMs);
            const cover = value.image;
            const bytes = cover
              ? await readQueuedThumbnail(signal, () => previewThumbnail(cover, http, deps, signal)).catch(() => null)
              : null;
            let image: string | null = null;
            if (bytes) {
              if (thumbnails.size >= THUMBNAILS_KEPT) {
                const oldest = thumbnails.keys().next().value;
                if (oldest) thumbnails.delete(oldest);
              }
              image = crypto.randomUUID();
              thumbnails.set(image, { workspaceId, url, image: bytes, expires: now() + LINK_PREVIEW_LIMITS.keptMs });
            }
            const preview = { ...value, image, icon: null };
            if (bytes === undefined) return { ...preview, thumbnailPending: true as const };
            keep(key, preview);
            return preview;
          })
          .finally(() => loading.delete(key));
        loading.set(key, load);
      }
      const value = await load;
      return value && { ...value, url: raw };
    },
  };
}

/** What the page and its oEmbed answer gave, before it becomes a preview. */
interface Said {
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  icon?: string;
  /** Where the page says its oEmbed answer is (`<link rel="alternate" type="application/json+oembed">`). */
  oembed?: string;
}

async function readPreview(key: string, deps: LinkPreviewDeps, http: typeof fetch): Promise<LinkPreview | null> {
  const signal = AbortSignal.timeout(deps.timeoutMs ?? LINK_PREVIEW_LIMITS.timeoutMs);
  const page = await getFollowing(key, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", http, deps, signal);
  let said: Said = {};
  let base = new URL(key);
  if (page && /html|xml/i.test(page.res.headers.get("content-type") ?? "")) {
    base = page.url;
    const head = await readHead(page.res, signal);
    said = headSays(head, base);
  } else await page?.res.body?.cancel().catch(() => undefined);
  // A page that gave no title or picture: its oEmbed answer, where it names one or the site is a known provider
  // (some answer a crawler with no card at all but keep their oEmbed endpoint open).
  if (!said.title || !said.image) {
    const endpoint = said.oembed ?? knownOembed(base) ?? knownOembed(new URL(key));
    const answer = endpoint ? await readOembed(endpoint, http, deps, signal) : null;
    if (answer) {
      said = {
        ...said,
        title: said.title ?? answer.title,
        siteName: said.siteName ?? answer.siteName,
        image: said.image ?? answer.image,
      };
    }
  }
  const title = words(said.title, LINK_PREVIEW_LIMITS.titleMax);
  if (!title) return null;
  return {
    url: key,
    title,
    description: words(said.description, LINK_PREVIEW_LIMITS.descriptionMax),
    siteName: words(said.siteName, LINK_PREVIEW_LIMITS.titleMax),
    image: httpsAddress(said.image, base),
    icon: httpsAddress(said.icon, base),
  };
}

async function previewThumbnail(url: string, http: typeof fetch, deps: LinkPreviewDeps, signal: AbortSignal) {
  const got = await getFollowing(url, "image/webp,image/png,image/jpeg,image/gif", http, deps, signal);
  if (!got) return null;
  if (
    !/^image\/(?:webp|png|jpeg|gif)(?:;|$)/i.test(got.res.headers.get("content-type") ?? "") ||
    Number(got.res.headers.get("content-length") ?? 0) > THUMBNAIL_BYTES
  ) {
    await got.res.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCappedBytes(got.res, THUMBNAIL_BYTES, signal);
  return bytes ? ((await siteIconPicture(bytes, THUMBNAIL_OUTPUT))?.image ?? null) : null;
}

/**
 * A GET of an https address, following up to `maxHops` redirects by hand: every hop is checked again (https, no user
 * or password, a public address) before it is asked. A preview carries nothing of the person's, so a hop to another
 * site is fine. Null for anything but a 2xx (or a 304, when `more` makes the request conditional) at the end.
 */
export async function getFollowing(
  raw: string,
  accept: string,
  http: typeof fetch,
  deps: Pick<LinkPreviewDeps, "resolveHost">,
  signal: AbortSignal,
  more: Record<string, string> = {},
): Promise<{ url: URL; res: Response } | null> {
  let next = raw;
  for (let hop = 0; hop <= LINK_PREVIEW_LIMITS.maxHops; hop++) {
    let at: URL;
    try {
      at = await assertPublicHttpsUrl(next, deps.resolveHost, { publicOnly: true });
    } catch {
      return null;
    }
    let res: Response;
    try {
      res = await http(at.toString(), {
        method: "GET",
        redirect: "manual",
        headers: { "user-agent": USER_AGENT, accept, "accept-language": "en;q=0.9, *;q=0.5", ...more },
        signal,
      });
    } catch {
      return null;
    }
    const location = res.headers.get("location");
    if (res.status === 304) return { url: at, res };
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      if (!location) return null;
      try {
        next = new URL(location, at).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    return { url: at, res };
  }
  return null;
}

const HEAD_END = /<\/head\s*>|<body[\s>]/i;

/**
 * A page's head as text: read until `</head>` (or the body's start) or `pageBytes`, whichever comes first, then
 * decoded with the charset its headers or its `<meta charset>` name (UTF-8 otherwise).
 */
export async function readHead(res: Response, signal: AbortSignal): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const stop = abortedBy(signal);
  const chunks: Uint8Array[] = [];
  let size = 0;
  // ASCII-safe view of what came, to find the head's end and the charset before decoding.
  let probe = "";
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stop]);
      if (done || !value) break;
      const room = LINK_PREVIEW_LIMITS.pageBytes - size;
      const chunk = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(chunk);
      size += chunk.byteLength;
      probe += latin1(chunk);
      if (size >= LINK_PREVIEW_LIMITS.pageBytes || HEAD_END.test(probe)) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  const end = probe.search(HEAD_END);
  const charset = charsetOf(res.headers.get("content-type"), probe);
  const text = decode(bytes, charset);
  // The end found in the byte view sits at about the same place in the text: cut there (or a little past).
  return end >= 0 ? text.slice(0, end + 16) : text;
}

/**
 * Rejects once the preview's time is up: a body that stops coming mid-read ends the read too (the fetch's own signal
 * may not reach a stream already handed over).
 */
function abortedBy(signal: AbortSignal): Promise<never> {
  const stop = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  // Handled here too: a read that ended before the time was up never awaits it again.
  stop.catch(() => undefined);
  return stop;
}

const latin1 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.byteLength; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.byteLength)));
  }
  return s;
};

function charsetOf(contentType: string | null, probe: string): string {
  const header = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? "");
  if (header?.[1]) return header[1];
  const meta =
    /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(probe) ??
    /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w.:-]+)/i.exec(probe);
  return meta?.[1] ?? "utf-8";
}

/** The label `TextDecoder` takes; an unknown one throws, and the page is read as UTF-8. */
type Label = ConstructorParameters<typeof TextDecoder>[0];

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset.toLowerCase() as Label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** A tag's attributes, names in lower case, values with their entities decoded. */
function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s=/>"'<]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Past the tag's name.
  const inner = tag.replace(/^<\s*[a-z]+/i, "").replace(/\/?>$/, "");
  for (const m of inner.matchAll(re)) {
    const name = (m[1] ?? "").toLowerCase();
    if (!name || name in out) continue;
    out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** The largest side an icon says it has (`sizes="180x180"`), 0 when it says none. */
export function iconSide(sizes: string | undefined): number {
  let side = 0;
  for (const s of (sizes ?? "").split(/\s+/)) {
    const m = /^(\d{1,4})x(\d{1,4})$/i.exec(s);
    if (m) side = Math.max(side, Math.min(Number(m[1]), Number(m[2])));
  }
  return side;
}

/** A head without its comments, scripts, styles and noscript: a tag written inside one is never read. */
export const tagsOnly = (html: string) =>
  html
    .replace(/<!--[\s\S]*?--!?>/g, " ")
    .replace(/<script\b[\s\S]*?<\/script\b[^>]*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\b[^>]*>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript\b[^>]*>/gi, " ");

/** The attributes of each `<link>` of a head (`tagsOnly`). */
export const linkTags = (head: string) => [...head.matchAll(/<link\b[^>]*>/gi)].map(([tag]) => attributes(tag));

/**
 * What a page's head says about it: Open Graph first, then its Twitter card, then its own `<title>` and description;
 * its icon (`apple-touch-icon` first, else the largest `icon`); where its oEmbed answer is. Scripts, styles and
 * comments are left out first, so a tag written inside one is never read.
 */
function headSays(html: string, base: URL): Said {
  const head = tagsOnly(html);
  const meta = new Map<string, string>();
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(tag);
    const name = (a.property ?? a.name ?? a.itemprop ?? "").toLowerCase().trim();
    const content = a.content;
    if (!name || content === undefined || meta.has(name)) continue;
    meta.set(name, content);
  }
  const first = (...names: string[]) => {
    for (const n of names) {
      const v = meta.get(n)?.trim();
      if (v) return v;
    }
    return undefined;
  };
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\b[^>]*>/i.exec(head)?.[1];
  let icon: { href: string; touch: boolean; side: number } | undefined;
  let oembed: string | undefined;
  for (const a of linkTags(head)) {
    const rel = (a.rel ?? "").toLowerCase().split(/\s+/);
    const href = a.href?.trim();
    if (!href) continue;
    if (rel.includes("alternate") && (a.type ?? "").toLowerCase() === "application/json+oembed") {
      oembed ??= absolute(href, base);
      continue;
    }
    const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    if (!touch && !rel.includes("icon")) continue;
    if (/^data:/i.test(href)) continue;
    const side = iconSide(a.sizes);
    const better = !icon || (touch && !icon.touch) || (touch === icon.touch && side > icon.side);
    if (better) icon = { href, touch, side };
  }
  return {
    title: first("og:title", "twitter:title") ?? (titleTag ? decodeEntities(titleTag) : undefined),
    description: first("og:description", "twitter:description", "description"),
    siteName: first("og:site_name"),
    image: first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"),
    icon: icon?.href,
    ...(oembed ? { oembed } : {}),
  };
}

/** oEmbed endpoints of sites whose pages may answer a crawler with no card. */
const OEMBED: readonly [host: RegExp, endpoint: string][] = [
  [/^(?:www\.|m\.|vm\.|vt\.)?tiktok\.com$/, "https://www.tiktok.com/oembed?url="],
  [/^(?:www\.|m\.|music\.)?youtube\.com$|^youtu\.be$/, "https://www.youtube.com/oembed?format=json&url="],
  [/^(?:www\.|player\.)?vimeo\.com$/, "https://vimeo.com/api/oembed.json?url="],
  [/^open\.spotify\.com$/, "https://open.spotify.com/oembed?url="],
];

function knownOembed(url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  const found = OEMBED.find(([h]) => h.test(host));
  return found ? `${found[1]}${encodeURIComponent(url.toString())}` : undefined;
}

/** An oEmbed answer's title, provider and thumbnail; null when it isn't one. */
async function readOembed(
  endpoint: string,
  http: typeof fetch,
  deps: LinkPreviewDeps,
  signal: AbortSignal,
): Promise<{ title?: string; siteName?: string; image?: string } | null> {
  const got = await getFollowing(endpoint, "application/json", http, deps, signal);
  if (!got) return null;
  const bytes = await readCappedBytes(got.res, LINK_PREVIEW_LIMITS.oembedBytes, signal);
  if (!bytes) return null;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  return {
    title: text(o.title) ?? text(o.author_name),
    siteName: text(o.provider_name),
    image: (() => {
      const thumb = text(o.thumbnail_url);
      return thumb ? absolute(thumb, got.url) : undefined;
    })(),
  };
}

/** The whole body when it fits in `max` bytes, else null. */
export async function readCappedBytes(res: Response, max: number, signal: AbortSignal): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const stop = abortedBy(signal);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stop]);
      if (done || !value) break;
      size += value.byteLength;
      if (size > max) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export const absolute = (href: string, base: URL): string | undefined => {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
};

/** An address the reader's app may load (an image, an icon): absolute, https, no user or password, not too long. */
function httpsAddress(raw: string | undefined, base: URL): string | null {
  if (!raw) return null;
  // Entities were decoded with the tag's attributes; an oEmbed answer is JSON.
  const href = absolute(raw.trim(), base);
  if (!href || href.length > LINK_PREVIEW_LIMITS.urlMax) return null;
  const url = new URL(href);
  return url.protocol === "https:" && !url.username && !url.password ? href : null;
}

/** Outside words as one line: entities already decoded, hiding characters gone, spaces collapsed, cut with "…". */
function words(raw: string | undefined, max: number): string | null {
  if (!raw) return null;
  // Control characters as spaces; `cleanOutside` drops what reorders or hides text, and keeps an emoji's joiners.
  const text = cleanOutside(raw)
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
