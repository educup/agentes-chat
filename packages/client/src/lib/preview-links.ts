/**
 * The links of a message that get a preview card under it (the page's title, its site and its picture, read by the
 * server: `useLinkPreview`, ADR 0278): the https addresses in its words, bare or written as Markdown links, in the
 * order they come, each once, never one inside code or a table (a table's links are its data, drawn in its cells),
 * never a page of this server (a message's or a file's link is its own pill), at most `PREVIEWS_PER_MESSAGE`.
 */

/** The most cards one message carries: more would bury its words. */
export const PREVIEWS_PER_MESSAGE = 3;

/** Fenced code, then code spans: what they hold is never a link. */
const FENCED = /```[\s\S]*?(?:```|$)/g;
const CODE_SPAN = /`[^`\n]*`/g;
/** A Markdown link's address (an image's, `![…](…)`, is left out) or a bare address, ending as the renderer's do. */
const LINK = /(!?)\[[^\]\n]*\]\((https:\/\/[^)\s]+)\)|(https:\/\/[^\s<>()]*[^\s<>().,;:!?'"`*_~])/gi;
const TABLE_ROW = /^\s*\|/;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const THUMBNAIL_PATH = new RegExp(`^/api/app/organizations/${UUID}/link-preview-thumbnail/${UUID}/${UUID}$`, "i");

/** Ignore image URLs returned by older servers. Only a local preview endpoint may supply images. */
export function previewThumbnailPath(image: string | null | undefined): string | null {
  return image && THUMBNAIL_PATH.test(image) ? image : null;
}

/** The links of `body` that get a preview, `own`'s origins (this server's addresses) left out. */
export function previewLinks(body: string, own: readonly string[] = []): string[] {
  if (!body.includes("https://")) return [];
  const words = body
    .replace(FENCED, " ")
    .split("\n")
    .filter((line) => !TABLE_ROW.test(line))
    .join("\n")
    .replace(CODE_SPAN, " ");
  const origins = own.map((o) => o.replace(/\/+$/, "").toLowerCase());
  const out: string[] = [];
  for (const m of words.matchAll(LINK)) {
    if (m[1]) continue;
    const href = m[2] ?? m[3] ?? "";
    const low = href.toLowerCase();
    if (!href || out.includes(href)) continue;
    if (origins.some((o) => low === o || low.startsWith(`${o}/`) || low.startsWith(`${o}?`))) continue;
    out.push(href);
    if (out.length === PREVIEWS_PER_MESSAGE) break;
  }
  return out;
}
