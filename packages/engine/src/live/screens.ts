import { readFile } from "node:fs/promises";
import { PAGE_LAYOUT_LIMITS, type PageFont, type PageLayoutRequest } from "@agenteschat/adapters/page-layout";
import * as live from "@agenteschat/live";
import * as cv from "@agenteschat/live/canvas";
import type { Element as XmlElement, Node as XmlNode } from "@xmldom/xmldom";
import type * as Y from "yjs";
import type { ArtifactActor, ArtifactDeps } from "../artifacts";
import { ValidationError } from "../errors";
import { catalogFilePath, catalogWebFaces } from "../fonts/library";
import { sniffFont } from "../fonts/sfnt";
import { heldReached } from "../personal-agents/reach";
import type { ToolContext } from "../tools/types";
import { type LiveAsset, putScreenSource } from "./assets";
import type { FileFont } from "./file-fonts";
import { browserLayout } from "./layout/browser";
import { parseColor, parseFamilies } from "./layout/css";
import { elementOrder, markupRoot, type ParsedHtml, parseHtml, pictureInks } from "./layout/html";
import {
  canvasHtmlLayout,
  fontResolver,
  type HtmlPictures,
  placeOnCanvas,
  resolvePictureRequests,
  screenText,
  screenTextHash,
} from "./layout/place";
import type { LayoutResult, PictureRequest } from "./layout/types";
import type { ScreenRenderer } from "./screen-renderer";
import type { WebPictureDeps } from "./web-pictures";

/**
 * Screens on a canvas (ADR 0276): markup laid out by the agent's own browser when it has one (else by the server,
 * ADR 0220 §4), placed as the canvas's own pieces in one group that keeps the markup as its source, and laid out
 * again from that source when the agent changes it, with what people changed on the pieces written into it first.
 */

export interface ScreenDeps {
  artifacts: ArtifactDeps;
  web?: WebPictureDeps;
  /** The agent's browser; absent, every screen is laid out by the server. */
  screens?: ScreenRenderer;
}

/** The file's own fonts: all of them, by lowercase family (→ asset id), and the bytes of those read for the batch. */
export interface ScreenFonts {
  list: readonly FileFont[];
  byFamily: ReadonlyMap<string, string>;
  bytes: ReadonlyMap<string, Uint8Array>;
}

/** A screen laid out, before it is placed: its pieces, the pictures they name, its group and what it keeps. */
export interface ScreenPlan {
  layout: LayoutResult;
  pictures: HtmlPictures;
  /** The screen's group: the layout's outermost. */
  group: string;
  screen: { source: string; w: number; h?: number; engine: "browser" | "server" };
  /** Why the server laid it out when a browser was asked and couldn't. */
  why?: string;
  /** The source as kept (what a later edit starts from). */
  html: string;
}

/**
 * What a screen's text is drawn in when its markup says nothing: the canvas's text font and color, and a browser's
 * 16px (both layouts use it, so a screen looks the same whichever laid it out).
 */
export const SCREEN_BASE = { family: "Source Sans 3", size: 16, color: "#0e1a2b" } as const;

/** Families a browser draws with its own fonts; the canvas reads them as the server's layout does (ADR 0220 §1). */
const GENERIC: Record<string, live.FontRef | null> = {
  "sans-serif": null,
  "system-ui": null,
  "ui-sans-serif": null,
  "-apple-system": null,
  blinkmacsystemfont: null,
  "ui-rounded": null,
  fantasy: null,
  emoji: null,
  math: null,
  fangsong: null,
  serif: "source-serif-4",
  "ui-serif": "source-serif-4",
  monospace: "jetbrains-mono",
  "ui-monospace": "jetbrains-mono",
  cursive: "caveat",
};
const CSS_WIDE = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

/** A family name to a font the canvas draws: the file's, the catalog's, or a generic family's stand-in. */
function screenFontNamed(files: ReadonlyMap<string, string>): (family: string) => live.FontRef | null {
  const named = fontResolver(files);
  return (family) => {
    const key = family.trim().toLowerCase();
    if (key in GENERIC) return GENERIC[key] ?? null;
    return named(family);
  };
}

// ── Pictures ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The `<img>` addresses of markup the server's layout can't read (too big): every one, without icon colors. */
function imageRequests(html: string): PictureRequest[] {
  const out: PictureRequest[] = [];
  const images = markupRoot(html).getElementsByTagName("img");
  for (let i = 0; i < images.length && out.length < PAGE_LAYOUT_LIMITS.pictures; i++) {
    const src = images.item(i)?.getAttribute("src")?.trim();
    if (src) out.push({ key: `i${out.length}`, kind: "src", src });
  }
  return out;
}

const decodeAttr = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/**
 * The markup with each picture it names pointing at the file's copy (`asset:<id>`), so a layout needs no network and
 * the source keeps the copy from then on (ADR 0276 §1). Only the `src` attribute changes: the elements stay as they
 * are, and so does their numbering.
 */
export function pointPicturesAtAssets(html: string, assets: ReadonlyMap<string, string>): string {
  if (assets.size === 0) return html;
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    tag.replace(/(\ssrc\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>"']+))/i, (whole, before: string, _q, a, b, c) => {
      const value = decodeAttr(String(a ?? b ?? c ?? "")).trim();
      const id = assets.get(value);
      return id ? `${before}"asset:${id}"` : whole;
    }),
  );
}

const sizeOf = (asset: LiveAsset) =>
  asset.width && asset.height ? { w: asset.width, h: asset.height } : { w: 512, h: 512 };

// ── Fonts for the browser ───────────────────────────────────────────────────────────────────────────────────────

/** The families the markup's CSS names (`font-family` and the `font` shorthand), first spelling kept. */
function namedFamilies(html: string): string[] {
  const out = new Map<string, string>();
  const add = (value: string | undefined) => {
    for (const family of parseFamilies(value)) {
      const key = family.toLowerCase();
      if (!out.has(key) && !CSS_WIDE.has(key) && family.length <= 80) out.set(key, family);
    }
  };
  for (const m of html.matchAll(/font-family\s*:\s*([^;}<>{]+)/gi)) add(m[1]);
  for (const m of html.matchAll(/(?:^|[\s;{"'])font\s*:\s*([^;}<>{]+)/gi)) {
    const families = /(?:^|\s)[\d.]+(?:px|r?em|pt|%|vw|vh)(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(m[1]?.trim() ?? "");
    add(families?.[1]);
  }
  return [...out.values()];
}

/** The catalog's web files as base64, kept: a few families' worth, read once. */
const catalogData = new Map<string, string>();

async function catalogFile(path: string): Promise<string | null> {
  const known = catalogData.get(path);
  if (known) return known;
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return null;
  const data = bytes.toString("base64");
  if (catalogData.size >= 40) catalogData.delete(catalogData.keys().next().value as string);
  catalogData.set(path, data);
  return data;
}

const FILE_FORMAT = { woff: "woff", ttf: "truetype", otf: "opentype" } as const;
const webFormat = (file: string): PageFont["format"] =>
  /\.woff2$/i.test(file) ? "woff2" : /\.woff$/i.test(file) ? "woff" : /\.otf$/i.test(file) ? "opentype" : "truetype";

/**
 * The fonts a layout loads (ADR 0276 §1): the canvas's text font, then each family the markup names that the file
 * has or the catalog has; a family neither has is drawn in the canvas's text font in the browser too, as the canvas
 * will draw it, so the lines break where they will on the canvas. Within `PAGE_LAYOUT_LIMITS.fontChars`.
 */
async function browserFonts(html: string, fonts: ScreenFonts, notes: string[]): Promise<PageFont[]> {
  const out: PageFont[] = [];
  let chars = 0;
  let full = false;
  const add = (font: PageFont): boolean => {
    if (chars + font.data.length > PAGE_LAYOUT_LIMITS.fontChars) {
      full = true;
      return false;
    }
    out.push(font);
    chars += font.data.length;
    return true;
  };
  const fromCatalog = async (id: string, family: string): Promise<boolean> => {
    let any = false;
    for (const face of catalogWebFaces(id)) {
      const path = catalogFilePath(id, face.file);
      const data = path ? await catalogFile(path) : null;
      if (data && add({ family, weight: face.weight, style: face.style, format: webFormat(face.file), data }))
        any = true;
    }
    return any;
  };
  const baseId = live.catalogFontNamed(SCREEN_BASE.family)?.id;
  if (baseId) await fromCatalog(baseId, SCREEN_BASE.family);
  const left: string[] = [];
  for (const family of namedFamilies(html)) {
    const key = family.toLowerCase();
    if (key in GENERIC || key === SCREEN_BASE.family.toLowerCase()) continue;
    const own = fonts.list.filter((f) => f.family.toLowerCase() === key);
    let done = false;
    for (const font of own) {
      const bytes = fonts.bytes.get(font.id);
      const format = bytes ? sniffFont(bytes) : null;
      if (!bytes || !format) continue;
      const data = Buffer.from(bytes).toString("base64");
      if (
        add({
          family,
          weight: String(font.weight),
          style: font.italic ? "italic" : "normal",
          format: FILE_FORMAT[format],
          data,
        })
      )
        done = true;
    }
    if (done || own.length > 0) {
      if (!done) left.push(family);
      continue;
    }
    const id = live.catalogFontNamed(family)?.id;
    if (id) {
      if (!(await fromCatalog(id, family))) left.push(family);
      continue;
    }
    if (baseId && !(await fromCatalog(baseId, family))) left.push(family);
  }
  if (full && left.length) {
    notes.push(`too much font data for one layout: ${left.slice(0, 6).join(", ")} drawn in the browser's own fonts`);
  }
  return out;
}

// ── Planning ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The page's own background as the server's layout reads it: the last `html`, `body` or `:root` rule with a
 * background color (a browser reports its own, ADR 0276 §1).
 */
export function pageBackgroundOf(html: string): string | undefined {
  let found: string | undefined;
  const rules = /(?:^|[}\s>])((?::root|html|body)(?:\s*,\s*(?::root|html|body))*)\s*\{([^}]*)\}/gi;
  for (const m of html.matchAll(rules)) {
    const decl = /background(?:-color)?\s*:\s*([^;]+)/i.exec(m[2] ?? "");
    if (!decl?.[1]) continue;
    const value = decl[1].replace(/!important/i, "").trim();
    const color =
      parseColor(value) ??
      value
        .split(/\s+/)
        .map((t) => parseColor(t))
        .find(Boolean);
    if (color) found = color;
  }
  return found;
}

/**
 * Wraps a layout as a screen: one outermost group (the layout's own when it has a single one, else a new one around
 * everything), and the page as its first piece, a box the screen's size (ADR 0276 §2). Returns the group's id.
 */
function asScreen(layout: LayoutResult, background: string | undefined, name: string | undefined): string {
  const ids = new Set(layout.groups.map((g) => g.id));
  const tops = layout.groups.filter((g) => !g.parent || !ids.has(g.parent));
  const loose = layout.pieces.filter((p) => !p.group || !ids.has(p.group));
  let root = tops.length === 1 && loose.length === 0 ? tops[0] : undefined;
  if (!root) {
    root = { id: live.newId() };
    layout.groups.unshift(root);
    for (const g of tops) g.parent = root.id;
    for (const p of loose) p.group = root.id;
  }
  // The markup's own name for its outermost element wins (ADR 0220 §4: a container is named by its id or data-name).
  if (name && !root.name) root.name = name.slice(0, 200);
  layout.pieces.unshift({
    kind: "box",
    box: { x: 0, y: 0, w: layout.width, h: layout.height },
    ...(background ? { fill: background } : {}),
    radius: 0,
    src: -1,
    group: root.id,
  });
  return root.id;
}

export interface ScreenInput {
  html: string;
  /** The width it is laid out at (the viewport's). */
  w: number;
  /** The viewport's height, when given (`100vh`); the screen is at least this tall. */
  h?: number;
  name?: string;
}

/**
 * Lays a screen out (ADR 0276 §1): the pictures it names brought into the file and pointed at, then the agent's
 * browser asked for the layout, or the server's layout when it has none or it fails; the source stored as an asset
 * of the file. Nothing is placed yet: `placeScreen` and `replaceScreen` do that inside the edit.
 */
export async function planScreen(
  deps: ScreenDeps,
  ctx: ToolContext,
  actor: ArtifactActor,
  fileId: string,
  input: ScreenInput,
  fonts: ScreenFonts,
): Promise<ScreenPlan> {
  if (input.html.length > PAGE_LAYOUT_LIMITS.html) {
    throw new ValidationError(
      `The screen's markup is over ${PAGE_LAYOUT_LIMITS.html / 1000}k characters: split it`,
      "live.html_too_large",
    );
  }
  const w = Math.round(input.w);
  const h = input.h !== undefined ? Math.round(input.h) : undefined;
  const notes: string[] = [];
  // The server's reading of the markup, for the pictures' icon colors and as its own layout; too big for it, the
  // pictures are read plainly and only a browser can lay it out.
  let parsed: ParsedHtml | null = null;
  let tooBig: string | undefined;
  try {
    parsed = parseHtml(input.html);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    tooBig = error.message;
  }
  const requests = parsed ? parsed.pictures.filter((p) => p.kind === "src") : imageRequests(input.html);
  const inks =
    parsed && requests.some((p) => p.kind === "src" && /^icon:/i.test(p.src.trim()))
      ? pictureInks(parsed, { size: SCREEN_BASE.size, color: SCREEN_BASE.color })
      : new Map<string, string>();
  const brought = await resolvePictureRequests(deps, ctx, actor, fileId, requests, inks, SCREEN_BASE.color);
  notes.push(...brought.notes);
  const toAsset = new Map<string, string>();
  const assets = new Map<string, LiveAsset>();
  for (const request of requests) {
    const asset = brought.assets.get(request.key);
    if (request.kind !== "src" || !asset) continue;
    toAsset.set(request.src.trim(), asset.id);
    assets.set(asset.id, asset);
  }
  const markup = pointPicturesAtAssets(input.html, toAsset);
  const fontNamed = screenFontNamed(fonts.byFamily);

  let why: string | undefined;
  // A held run's markup carries its words (ADR 0283 §13, fourteenth round): it never goes to a computer's browser,
  // where the computer's people and other runs read; the server lays it out instead.
  // An unreached run lays out as a workspace agent does (fifteenth round, R4): the rule keys on `heldReached`.
  const held = deps.screens && ctx.runId ? (await heldReached(ctx.db, ctx.orgId, ctx.runId)) !== null : false;
  if (held) why = "a run holding restricted content lays its screens out on the server";
  else if (deps.screens) {
    if (w < PAGE_LAYOUT_LIMITS.minWidth || w > PAGE_LAYOUT_LIMITS.maxWidth) {
      why = `a browser lays out screens ${PAGE_LAYOUT_LIMITS.minWidth} to ${PAGE_LAYOUT_LIMITS.maxWidth} wide`;
    } else if (h !== undefined && h > PAGE_LAYOUT_LIMITS.maxHeight) {
      why = `a browser lays out screens up to ${PAGE_LAYOUT_LIMITS.maxHeight} tall`;
    } else {
      const request: PageLayoutRequest = {
        html: markup,
        width: w,
        ...(h !== undefined ? { height: h } : {}),
        fonts: await browserFonts(markup, fonts, notes),
        base: { ...SCREEN_BASE },
        pictures: Object.fromEntries([...assets.values()].map((a) => [`asset:${a.id}`, sizeOf(a)])),
      };
      const got = await deps.screens
        .layout(ctx, request)
        .catch((error: unknown) => ({ layout: null, why: error instanceof Error ? error.message : String(error) }));
      if (got.layout !== null) {
        const page = got.layout;
        const made = browserLayout(page, { fontNamed });
        // The pictures it drew: the file's own (brought in above) and its inline SVGs; one the file couldn't bring
        // in was named already and is left out.
        const wanted = made.pictures.filter((p) => p.kind === "svg" || /^asset:/i.test(p.src.trim()));
        const pictures = await resolvePictureRequests(deps, ctx, actor, fileId, wanted);
        made.layout.notes.push(...notes, ...pictures.notes);
        const group = asScreen(made.layout, page.background, input.name);
        const source = await putScreenSource(deps.artifacts, actor, ctx.orgId, fileId, page.source);
        return {
          layout: made.layout,
          pictures,
          group,
          screen: { source, w, ...(h !== undefined ? { h } : {}), engine: "browser" },
          html: page.source,
        };
      }
      why = got.why;
    }
  }
  if (tooBig) throw new ValidationError(`${tooBig} (the server lays it out: ${why ?? "no browser to lay it out"})`);
  const server = parseHtml(markup);
  // The pictures brought in above are the file's own now; one that couldn't be was named and is left out.
  const wanted = server.pictures.filter((p) => p.kind === "svg" || /^asset:/i.test(p.src.trim()));
  const pictures = await resolvePictureRequests(deps, ctx, actor, fileId, wanted);
  const layout = canvasHtmlLayout(
    server,
    { html: markup, pictures, fonts: { byFamily: fonts.byFamily, bytes: fonts.bytes } },
    w,
    { ...(h !== undefined ? { height: h } : {}), base: SCREEN_BASE.size },
  );
  if (h !== undefined) layout.height = Math.max(layout.height, h);
  layout.notes.push(...notes, ...pictures.notes);
  const group = asScreen(layout, pageBackgroundOf(markup), input.name);
  const source = await putScreenSource(deps.artifacts, actor, ctx.orgId, fileId, markup);
  return {
    layout,
    pictures,
    group,
    screen: { source, w, ...(h !== undefined ? { h } : {}), engine: "server" },
    ...(why ? { why } : {}),
    html: markup,
  };
}

// ── Placing ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Places a screen at a point (inside `frame` when given) and makes its group a screen. Returns the shapes made. */
export function placeScreen(
  doc: Y.Doc,
  plan: ScreenPlan,
  at: { x: number; y: number },
  frame: string | undefined,
  origin: unknown,
): string[] {
  const ids = placeOnCanvas(doc, plan.layout, at, frame, plan.pictures, origin);
  cv.setScreen(doc, plan.group, { ...plan.screen, x: at.x, y: at.y }, origin);
  return ids;
}

/** Free room for a screen of its size (inside `frame` when given). */
export function screenSpot(doc: Y.Doc, plan: ScreenPlan, frame: string | undefined): { x: number; y: number } {
  const placed = cv.placeBoxes(doc, {
    count: 1,
    w: Math.max(1, plan.layout.width),
    h: Math.max(1, plan.layout.height),
    ...(frame ? { within: frame } : {}),
  });
  const box = placed.boxes[0];
  return box ? { x: box.x, y: box.y } : { x: 0, y: 0 };
}

/** A canvas screen as it stands: its group, what it keeps, its pieces, and the frame it sits in. */
export interface CanvasScreenView {
  group: live.LiveGroup & { screen: live.CanvasScreen };
  members: cv.ShapeView[];
  frame?: string;
}

/** The screen a group is or sits in (an inner group of it names it too), or null when there is none. */
export function screenGroupOf(doc: Y.Doc, groupId: string): string | null {
  const groups = cv.readCanvasGroups(doc);
  for (const g of groups) if (g.screen && live.groupAndInner(groups, g.id).has(groupId)) return g.id;
  return null;
}

/** The screen a group is, or null when it isn't one (any more). */
export function screenOf(doc: Y.Doc, groupId: string): CanvasScreenView | null {
  const groups = cv.readCanvasGroups(doc);
  const group = groups.find((g) => g.id === groupId);
  if (!group?.screen) return null;
  const shapes = cv.readShapes(doc);
  const ids = new Set(live.groupMembersOf(shapes, groups, groupId));
  const members = shapes.filter((s) => ids.has(s.id));
  const page = members.find((s) => s.src?.el === -1) ?? members[0];
  return {
    group: group as CanvasScreenView["group"],
    members,
    ...(page?.parent ? { frame: page.parent } : {}),
  };
}

/** The plan's outermost group under another id (a screen laid out again keeps its group). */
function regroup(plan: ScreenPlan, id: string): void {
  const from = plan.group;
  if (from === id) return;
  for (const g of plan.layout.groups) {
    if (g.id === from) g.id = id;
    if (g.parent === from) g.parent = id;
  }
  for (const p of plan.layout.pieces) if (p.group === from) p.group = id;
  plan.group = id;
}

/**
 * Lays a screen out again in its place (ADR 0276 §3): same group (id, name, the group around it), same corner, same
 * frame; the old pieces go, the new ones come in front. `source` is the source it was laid out from: when the screen
 * changed meanwhile (a person ended it, or another edit laid it out again), nothing changes and the call says so.
 */
export function replaceScreen(
  doc: Y.Doc,
  groupId: string,
  source: string,
  plan: ScreenPlan,
  origin: unknown,
): string[] {
  const view = screenOf(doc, groupId);
  if (!view) throw new ValidationError(`The group ${groupId} isn't a screen any more: read the canvas again`);
  if (view.group.screen.source !== source) {
    throw new ValidationError(`The screen ${groupId} changed while it was laid out again: read it again and retry`);
  }
  const groups = cv.readCanvasGroups(doc);
  // The groups around it, outermost first, to put back if taking its pieces away left them empty.
  const around: live.LiveGroup[] = [];
  for (let at = view.group.parent; at; ) {
    const g = groups.find((x) => x.id === at);
    if (!g || around.includes(g)) break;
    around.unshift(g);
    at = g.parent;
  }
  regroup(plan, groupId);
  const root = plan.layout.groups.find((g) => g.id === groupId);
  if (root) {
    if (!root.name && view.group.name) root.name = view.group.name;
    if (view.group.parent) root.parent = view.group.parent;
    else delete root.parent;
  }
  const at = { x: view.group.screen.x, y: view.group.screen.y };
  let ids: string[] = [];
  doc.transact(() => {
    cv.deleteShapes(
      doc,
      view.members.map((s) => s.id),
      origin,
    );
    const left = new Set(cv.readCanvasGroups(doc).map((g) => g.id));
    const back = around.filter((g) => !left.has(g.id)).map(({ screen: _s, ...g }) => g);
    if (back.length) cv.putShapeGroups(doc, back, origin);
    ids = placeScreen(doc, plan, at, view.frame, origin);
  }, origin);
  return ids;
}

// ── People's edits, written into the source (ADR 0276 §5) ───────────────────────────────────────────────────────

/** Elements whose text flows with their parent's: a text's words may sit in them. */
const INLINE = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr",
]);
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
const RAW = new Set(["style", "script"]);
const XHTML = "http://www.w3.org/1999/xhtml";

const tagOf = (el: XmlElement) => String(el.localName ?? el.nodeName).toLowerCase();

/** The text nodes whose words an element lays out: its own and those in its inline elements. */
function textNodesOf(el: XmlElement): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (node: XmlElement) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out.push(c);
      else if (c.nodeType === 1 && INLINE.has(tagOf(c as XmlElement))) walk(c as XmlElement);
    }
  };
  walk(el);
  return out;
}

/**
 * Writes a person's text into an element, keeping its marks where it can: the words that changed are found by the
 * common start and end of the old text and the new (spaces evened out, as `screenText` does), and only the text
 * nodes they fall in change. False when the element holds no words of its own to change.
 */
function writeText(el: XmlElement, next: string): boolean {
  const doc = el.ownerDocument;
  if (!doc) return false;
  const tag = tagOf(el);
  if (tag === "input") {
    el.setAttribute(el.hasAttribute("value") || !el.hasAttribute("placeholder") ? "value" : "placeholder", next);
    return true;
  }
  if (tag === "img" || tag === "svg" || tag === "select" || VOID.has(tag)) return false;
  const nodes = textNodesOf(el);
  if (nodes.length === 0) {
    for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) return false;
    el.appendChild(doc.createTextNode(next));
    return true;
  }
  const chars: { ch: string; node: number }[] = [];
  nodes.forEach((node, index) => {
    for (const ch of node.nodeValue ?? "") {
      if (/\s/.test(ch)) {
        const last = chars.at(-1);
        if (last && last.ch !== " ") chars.push({ ch: " ", node: index });
      } else chars.push({ ch, node: index });
    }
  });
  while (chars.at(-1)?.ch === " ") chars.pop();
  const old = chars.map((c) => c.ch).join("");
  if (old === next) return true;
  if (chars.length === 0) {
    // Only spaces of its own: its words are in the blocks inside it (`writeBlocks`).
    for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) return false;
    nodes[0]?.parentNode?.replaceChild(doc.createTextNode(next), nodes[0]);
    return true;
  }
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let end = 0;
  while (
    end < old.length - start &&
    end < next.length - start &&
    old[old.length - 1 - end] === next[next.length - 1 - end]
  ) {
    end++;
  }
  const to = old.length - end;
  const insert = next.slice(start, next.length - end);
  const first = to > start ? (chars[start]?.node ?? 0) : (chars[Math.max(0, start - 1)]?.node ?? 0);
  const last = to > start ? (chars[to - 1]?.node ?? first) : first;
  const textOf = (node: number, from: number, until: number) =>
    chars
      .slice(from, until)
      .filter((c) => c.node === node)
      .map((c) => c.ch)
      .join("");
  const values = new Map<number, string>();
  values.set(first, textOf(first, 0, start) + insert + (first === last ? textOf(first, to, chars.length) : ""));
  for (let k = first + 1; k < last; k++) values.set(k, "");
  if (last !== first) values.set(last, textOf(last, to, chars.length));
  for (const [index, value] of values) {
    const node = nodes[index];
    node?.parentNode?.replaceChild(doc.createTextNode(value), node);
  }
  return true;
}

/**
 * A text of several paragraphs whose element holds them as blocks (the server's layout makes one text of a list or
 * of paragraphs side by side): each paragraph into its block, when there are as many blocks with words as paragraphs.
 */
function writeBlocks(el: XmlElement, paragraphs: readonly string[] | undefined): boolean {
  if (!paragraphs || paragraphs.length < 2) return false;
  const blocks: XmlElement[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType !== 1) continue;
    const tag = tagOf(c as XmlElement);
    if (INLINE.has(tag) || RAW.has(tag)) continue;
    if (screenText(c.textContent ?? "")) blocks.push(c as XmlElement);
  }
  if (blocks.length !== paragraphs.length) return false;
  return blocks.every((block, i) => writeText(block, paragraphs[i] ?? ""));
}

/** An inline style's declarations, split where a `;` ends one (not inside parentheses or quotes). */
function declarationsOf(style: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let at = 0;
  for (let i = 0; i < style.length; i++) {
    const ch = style[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) {
      out.push(style.slice(at, i));
      at = i + 1;
    }
  }
  out.push(style.slice(at));
  return out.map((d) => d.trim()).filter(Boolean);
}

/** Sets inline declarations on an element, replacing what they cover (`background` covers `background-*`). */
function setStyle(el: XmlElement, props: Record<string, string>): void {
  const names = Object.keys(props);
  const covers = (name: string) =>
    names.some(
      (p) =>
        name === p ||
        (p === "background" && name.startsWith("background-")) ||
        (p === "border" && /^border-(width|style|color)$/.test(name)),
    );
  const kept = declarationsOf(el.getAttribute("style") ?? "").filter(
    (d) => !covers(d.slice(0, d.indexOf(":")).trim().toLowerCase()),
  );
  el.setAttribute("style", [...kept, ...Object.entries(props).map(([k, v]) => `${k}: ${v}`)].join("; "));
}

const escText = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (t: string) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * Markup from the parsed elements, as a browser reads it again: the same elements in the same order (so their
 * numbering holds), style sheets as they were, void elements unclosed.
 */
function serialize(node: XmlNode, out: string[], raw: boolean): void {
  if (node.nodeType === 3) {
    out.push(raw ? (node.nodeValue ?? "") : escText(node.nodeValue ?? ""));
    return;
  }
  if (node.nodeType === 4) {
    out.push(node.nodeValue ?? "");
    return;
  }
  if (node.nodeType === 8) {
    out.push(`<!--${node.nodeValue ?? ""}-->`);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as XmlElement;
  const name = String(el.localName ?? el.nodeName);
  out.push(`<${name}`);
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes.item(i);
    if (!a || (a.name === "xmlns" && a.value === XHTML)) continue;
    out.push(` ${a.name}="${escAttr(a.value)}"`);
  }
  out.push(">");
  const tag = name.toLowerCase();
  const inner = RAW.has(tag);
  for (let c = el.firstChild; c; c = c.nextSibling) serialize(c, out, inner);
  if (!VOID.has(tag)) out.push(`</${name}>`);
}

function markupOf(root: XmlElement): string {
  const out: string[] = [];
  for (let c = root.firstChild; c; c = c.nextSibling) serialize(c, out, false);
  return out.join("");
}

/** What `absorbEdits` did: the source with people's edits in, how many it wrote, and what it couldn't. */
export interface Absorbed {
  source: string;
  written: number;
  lost: string[];
}

interface PieceEdit {
  el: number;
  text?: string;
  /** The text's paragraphs, each with its spaces evened out. */
  paragraphs?: string[];
  fill?: string;
  stroke?: { color: string; width: number; had: boolean };
  color?: string;
}

/** What people changed on a screen's pieces since they were placed, compared with what each records (`src`). */
function piecesEdits(members: readonly cv.ShapeView[]): PieceEdit[] {
  const out: PieceEdit[] = [];
  for (const shape of members) {
    const src = shape.src;
    if (!src) continue;
    const edit: PieceEdit = { el: src.el };
    if (shape.text) {
      const now = screenText(live.richText(shape.text));
      if (src.t !== undefined ? screenTextHash(now) !== src.t : now !== "") {
        edit.text = now;
        edit.paragraphs = shape.text.map((p) => screenText(p.runs.map((r) => r.text).join("")));
      }
    }
    if (shape.type === "shape" && src.fill !== undefined && (shape.fill ?? "none") !== src.fill) {
      edit.fill = shape.fill ?? "none";
    }
    if ((shape.type === "shape" || shape.type === "arrow") && src.stroke !== undefined) {
      const now = shape.stroke ?? "none";
      if (now !== src.stroke) edit.stroke = { color: now, width: shape.strokeWidth ?? 1, had: src.stroke !== "none" };
    }
    const color = shape.style?.color;
    if (src.color !== undefined && color && color !== src.color) edit.color = color;
    if (edit.text !== undefined || edit.fill || edit.stroke || edit.color) out.push(edit);
  }
  return out;
}

/**
 * The source with what people changed on the screen written in (ADR 0276 §5): a text into its element, a fill as
 * its `background`, a border color as its `border-color` (a border where it had none), a text color as its `color`,
 * the page's fill as the page's background. What can't be written (an element that holds no words of its own) is
 * named, never dropped silently. The source comes back as it was when nobody changed anything.
 */
export function absorbEdits(source: string, members: readonly cv.ShapeView[]): Absorbed {
  const edits = piecesEdits(members);
  if (edits.length === 0) return { source, written: 0, lost: [] };
  const root = markupRoot(source);
  const byIndex: XmlElement[] = [];
  for (const [el, index] of elementOrder(root)) byIndex[index] = el;
  const lost: string[] = [];
  let written = 0;
  let page: string | undefined;
  const paint = (value: string) => (value === "none" ? "transparent" : value);
  for (const edit of edits) {
    if (edit.el === -1) {
      if (edit.fill) {
        page = paint(edit.fill);
        written++;
      }
      continue;
    }
    const el = byIndex[edit.el];
    if (!el) {
      lost.push("a change to a piece whose element the source no longer has");
      continue;
    }
    const props: Record<string, string> = {};
    if (edit.fill) props.background = paint(edit.fill);
    if (edit.stroke) {
      if (edit.stroke.had || edit.stroke.color === "none") props["border-color"] = paint(edit.stroke.color);
      else props.border = `${Math.max(1, Math.round(edit.stroke.width))}px solid ${edit.stroke.color}`;
    }
    if (edit.color) props.color = edit.color;
    if (Object.keys(props).length) {
      setStyle(el, props);
      written++;
    }
    if (edit.text !== undefined) {
      if (writeText(el, edit.text) || writeBlocks(el, edit.paragraphs)) written++;
      else lost.push(`the text "${edit.text.slice(0, 60)}" on a <${tagOf(el)}> that holds no words of its own`);
    }
  }
  if (page) {
    const doc = root.ownerDocument;
    const style = doc?.createElement("style");
    if (style && doc) {
      style.appendChild(doc.createTextNode(`html, body { background: ${page}; }`));
      root.appendChild(style);
    }
  }
  return { source: written ? markupOf(root) : source, written, lost };
}

/**
 * Exact replacements in a screen's source (ADR 0276 §3): each `find` must be there exactly once, else the call says
 * how many times it is, so the agent gives more of the text around it.
 */
export function applySourceEdits(source: string, edits: readonly { find: string; replace: string }[]): string {
  let out = source;
  for (const [index, edit] of edits.entries()) {
    const which = edits.length > 1 ? `edit ${index + 1}: ` : "";
    if (!edit.find) throw new ValidationError(`${which}find is empty`);
    const first = out.indexOf(edit.find);
    if (first < 0) {
      throw new ValidationError(
        `${which}"${edit.find.slice(0, 80)}" isn't in the screen's source. read_canvas {screen} shows the source as kept`,
      );
    }
    let count = 0;
    for (let at = first; at >= 0; at = out.indexOf(edit.find, at + edit.find.length)) count++;
    if (count > 1) {
      throw new ValidationError(
        `${which}"${edit.find.slice(0, 80)}" is in the source ${count} times: give more of the text around it`,
      );
    }
    out = out.slice(0, first) + edit.replace + out.slice(first + edit.find.length);
  }
  return out;
}

/** A screen as one line of a read (ADR 0276 §3): its group, name, place and size, pieces, who laid it out. */
export function screenWords(view: CanvasScreenView, bytes: number | undefined): string {
  const s = view.group.screen;
  const size = `${Math.round(s.w)}×${Math.round(view.members.find((m) => m.src?.el === -1)?.h ?? s.h ?? 0)}`;
  const by = s.engine === "browser" ? "laid out by your browser" : "laid out by the server";
  return `screen [${view.group.id}]${view.group.name ? ` "${view.group.name.slice(0, 80)}"` : ""} (${Math.round(s.x)},${Math.round(s.y)} ${size}), ${view.members.length} pieces, ${by}${bytes !== undefined ? `, source ${Math.max(1, Math.round(bytes / 1000))} KB` : ""}`;
}
