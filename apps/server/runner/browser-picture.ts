import { BROWSER_PICTURE, isObject } from "@agenteschat/adapters/machine-protocol";
import type { StreamSocket } from "./browser";
import { type Cdp, openCdp } from "./browser-layout";

/**
 * A small picture of the agent's page for its computer's card (`browser.picture`, ADR 0040 §22). It is kept, unlike a
 * live view's frames, so a page that shows a secret's field, or a frame that can't be looked into, gives none.
 */

/** The whole picture, checks included: the agent's next command waits behind it. */
const PICTURE_MS = 5_000;
/** Elements that show another document. */
const FRAMES = new Set(["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"]);
const SECRET_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/;
/** What a secret's field is called when its type doesn't say it (a password shown as text, a code's plain input). */
const SECRET_NAME =
  /passw|passcode|senha|contrase|kennwort|\botp|2fa|one.?time|verif\w*.?code|cvv|cvc|card.?num|security.?code|secret|token|api.?key|recovery/i;

interface DomNode {
  nodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

/** What on the page could show a secret when drawn: its fields, and frames whose document isn't in the tree. */
export function secretNodes(root: DomNode): DomNode[] {
  const found: DomNode[] = [];
  const left = [root];
  for (let n = left.pop(); n; n = left.pop()) {
    const name = n.nodeName.toUpperCase();
    if (FRAMES.has(name) && !n.contentDocument) found.push(n);
    if (name === "INPUT" || name === "TEXTAREA") {
      const attrs = new Map<string, string>();
      for (let i = 0; i + 1 < (n.attributes?.length ?? 0); i += 2) {
        attrs.set(String(n.attributes?.[i]).toLowerCase(), String(n.attributes?.[i + 1]));
      }
      const said = ["name", "id", "placeholder", "aria-label"].map((a) => attrs.get(a) ?? "").join(" ");
      if (
        attrs.get("type")?.toLowerCase() === "password" ||
        SECRET_AUTOCOMPLETE.test(attrs.get("autocomplete")?.toLowerCase() ?? "") ||
        SECRET_NAME.test(said)
      ) {
        found.push(n);
      }
    }
    left.push(...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.contentDocument ? [n.contentDocument] : []));
  }
  return found;
}

export interface PictureOptions {
  /** The Chrome's browser endpoint (`ws://127.0.0.1:<port>/devtools/browser/<id>`). */
  wsUrl: string;
  /** The agent's tab. */
  targetId: string;
  connect: (url: string) => StreamSocket;
  /** Whether a page of this address may be shown. */
  allowed: (url: string) => boolean;
  /** When a secret was last typed in this browser (epoch ms): a document older than that may still show it. */
  secretAt?: number;
  signal?: AbortSignal;
}

/** The tab's page as a small JPEG, or null: not a web page, a private window, or something on it that isn't kept. */
export async function picturePage(o: PictureOptions): Promise<{ data: string; width: number; height: number } | null> {
  const timeout = AbortSignal.timeout(PICTURE_MS);
  let cdp: Cdp | null = null;
  try {
    cdp = await openCdp(o.wsUrl, o.connect, o.signal ? AbortSignal.any([o.signal, timeout]) : timeout);
    const link = cdp;
    const { targetInfo } = await link.call("Target.getTargetInfo", { targetId: o.targetId });
    const contexts = await link.call("Target.getBrowserContexts");
    const context = isObject(targetInfo) ? targetInfo.browserContextId : undefined;
    const own = contexts.defaultBrowserContextId;
    // Chromes that don't name their own context list the others made through DevTools.
    if (own ? context !== own : (contexts.browserContextIds as unknown[] | undefined)?.includes(context)) return null;
    const { sessionId } = await link.call("Target.attachToTarget", { targetId: o.targetId, flatten: true });
    if (typeof sessionId !== "string") return null;
    const call = (method: string, params: Record<string, unknown> = {}) => link.call(method, params, sessionId);

    /** The document on show, when it may be kept: a web page the agent may use, with no secret drawn on it. */
    const look = async (): Promise<string | null> => {
      const { frameTree } = await call("Page.getFrameTree");
      const frame = isObject(frameTree) && isObject(frameTree.frame) ? frameTree.frame : {};
      const url = String(frame.url ?? "");
      if (!/^https?:/.test(url) || !o.allowed(url) || typeof frame.id !== "string") return null;
      if (o.secretAt !== undefined) {
        // A world of its own: the page's scripts can't say it is newer than it is.
        const world = await call("Page.createIsolatedWorld", { frameId: frame.id, worldName: "agentes-picture" });
        const born = await call("Runtime.evaluate", {
          expression: "performance.timeOrigin",
          contextId: world.executionContextId,
          returnByValue: true,
        });
        const at = isObject(born.result) ? born.result.value : undefined;
        if (typeof at !== "number" || at <= o.secretAt) return null;
      }
      const { root } = await call("DOM.getDocument", { depth: -1, pierce: true });
      for (const node of secretNodes(root as DomNode)) {
        // No box: not drawn (a sign-in form kept hidden, a tracker's frame).
        const box = await call("DOM.getBoxModel", { nodeId: node.nodeId }).catch(() => null);
        const model = isObject(box?.model) ? box.model : null;
        if (model && Number(model.width) > 2 && Number(model.height) > 2) return null;
      }
      return String(frame.loaderId ?? "");
    };

    const before = await look();
    if (before === null) return null;
    const { cssVisualViewport: view } = await call("Page.getLayoutMetrics");
    const at = isObject(view) ? view : {};
    const [width, height] = [Number(at.clientWidth), Number(at.clientHeight)];
    if (!(width > 0 && height > 0)) return null;
    const scale = Math.min(1, BROWSER_PICTURE.width / width);
    const shot = await call("Page.captureScreenshot", {
      format: "jpeg",
      quality: BROWSER_PICTURE.quality,
      clip: { x: Number(at.pageX) || 0, y: Number(at.pageY) || 0, width, height, scale },
    });
    // What came up while it was taken (a sign-in, another page) counts too.
    if (typeof shot.data !== "string" || (await look()) !== before) return null;
    if (Buffer.byteLength(shot.data, "base64") > BROWSER_PICTURE.maxBytes) return null;
    return { data: shot.data, width: Math.round(width * scale), height: Math.round(height * scale) };
  } catch {
    // The page went away or took too long: the picture from before stays.
    return null;
  } finally {
    cdp?.close();
  }
}
