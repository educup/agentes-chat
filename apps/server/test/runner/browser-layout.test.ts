import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import {
  BROWSER_LAYOUT_PROTOCOL,
  MACHINE_OPS,
  MACHINE_PROTOCOL_VERSION,
  type MachineRequest,
  parseServerFrame,
  type RunnerAccess,
} from "@agenteschat/adapters/machine-protocol";
import {
  PAGE_LAYOUT_LIMITS,
  type PageLayout,
  type PageLayoutRequest,
  type PageSnapshot,
} from "@agenteschat/adapters/page-layout";
import { BrowserManager, type BrowserManagerOptions, type StreamSocket } from "../../runner/browser";
import { fitLayout, layoutPage, layoutRequestProblem } from "../../runner/browser-layout";
import { secretNodes } from "../../runner/browser-picture";
import { RunnerError } from "../../runner/errors";
import { handleRequest, type RequestScope } from "../../runner/handlers";
import { agentWorkspace } from "../../runner/paths";
import { errorCode, removeDirs, tempDir } from "./helpers";

// Screens laid out by the agent's browser and its tab captured as markup (ADR 0276), against a scripted DevTools.

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-agent-browser.mjs");
const dev = { id: "01a142cb-489d-7000-87a3-efb5adb382ca", handle: "dev" };
const PROFILE = "0b7c6a52-3f4e-4c1d-9a8b-2e5f6d7c8b9a";

const REQUEST: PageLayoutRequest = {
  html: "<p>Hi</p>",
  width: 390,
  fonts: [],
  base: { family: "Source Sans 3", size: 16, color: "#1a1a1a" },
};
const LAYOUT: PageLayout = {
  width: 390,
  height: 900,
  source: "<p>Hi</p>",
  elements: [{ parent: -1, tag: "p" }],
  nodes: [],
  notes: [],
};
const SNAPSHOT: PageSnapshot = {
  html: "<p>Hi</p>",
  width: 1280,
  height: 800,
  url: "https://shop.example.com",
  notes: [],
};

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}
const NEVER = Symbol("never");
type Answer = (m: Sent, socket: FakeCdp) => unknown;

/** A DevTools socket that answers each call with what `answer` gives (an Error: a refusal; `NEVER`: no answer). */
class FakeCdp implements StreamSocket {
  sent: Sent[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    readonly url: string,
    private readonly answer: Answer,
  ) {
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    const m = JSON.parse(data) as Sent;
    this.sent.push(m);
    const a = this.answer(m, this);
    if (a === NEVER) return;
    const reply = a instanceof Error ? { id: m.id, error: { message: a.message } } : { id: m.id, result: a ?? {} };
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(reply) }));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  push(o: unknown) {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
  methods() {
    return this.sent.map((m) => m.method);
  }
}

/** A Chrome's answers to a layout: its context, page, session and frame, and the reader's result. */
function layoutAnswers(evaluate: (m: Sent, socket: FakeCdp) => unknown = () => ({ result: { value: LAYOUT } })) {
  return (m: Sent, socket: FakeCdp): unknown => {
    switch (m.method) {
      case "Target.createBrowserContext":
        return { browserContextId: "ctx1" };
      case "Target.createTarget":
        return { targetId: "T1" };
      case "Target.attachToTarget":
        return m.params.targetId === "T1" ? { sessionId: "S1" } : { sessionId: `S-${String(m.params.targetId)}` };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "F1", url: "about:blank" } } };
      case "Runtime.evaluate":
        return evaluate(m, socket);
      default:
        return {};
    }
  };
}

const run = (answer: Answer, request: PageLayoutRequest = REQUEST, signal?: AbortSignal) => {
  const sockets: FakeCdp[] = [];
  const contexts = new Set<string>();
  const pages = new Set<string>();
  const done = layoutPage({
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
    connect: (url) => {
      const s = new FakeCdp(url, answer);
      sockets.push(s);
      return s;
    },
    request,
    contexts,
    pages,
    ...(signal ? { signal } : {}),
  });
  return { done, sockets, contexts, pages };
};

test("a screen's layout version is in the protocol, and its requests pass the frame check", () => {
  expect(MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(BROWSER_LAYOUT_PROTOCOL);
  expect(MACHINE_OPS).toContain("browser.layout");
  expect(MACHINE_OPS).toContain("browser.snapshot");
  const frame = { type: "request", id: "r1", op: "browser.layout", agent: dev, request: REQUEST };
  expect(parseServerFrame(JSON.stringify(frame))).toMatchObject({ op: "browser.layout" });
});

test("a layout runs in a context of its own, with every request failed, and the context is always disposed", async () => {
  let during: { contexts: string[]; pages: string[] } | null = null;
  let failed: Sent | undefined;
  const t = run(
    layoutAnswers((_m, socket) => {
      during = { contexts: [...t.contexts], pages: [...t.pages] };
      // The markup asked for something on the network: it fails at once, on the page's own session.
      socket.push({
        method: "Fetch.requestPaused",
        sessionId: "S1",
        params: { requestId: "r9", request: { url: "x" } },
      });
      failed = socket.sent.find((m) => m.method === "Fetch.failRequest");
      return { result: { value: LAYOUT } };
    }),
  );
  expect(await t.done).toEqual(LAYOUT);
  const cdp = t.sockets[0] as FakeCdp;
  expect(cdp.url).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
  expect(cdp.methods()).toEqual([
    "Target.createBrowserContext",
    "Target.createTarget",
    "Target.attachToTarget",
    "Fetch.enable",
    "Emulation.setDeviceMetricsOverride",
    "Emulation.setScrollbarsHidden",
    "Emulation.setEmulatedMedia",
    "Page.getFrameTree",
    "Page.setDocumentContent",
    "Runtime.evaluate",
    "Fetch.failRequest",
    "Target.disposeBrowserContext",
  ]);
  const sent = (method: string) => cdp.sent.find((m) => m.method === method);
  expect(sent("Target.createBrowserContext")?.params).toEqual({ disposeOnDetach: true });
  expect(sent("Target.createTarget")?.params).toEqual({
    url: "about:blank",
    browserContextId: "ctx1",
    background: true,
    hidden: true,
  });
  expect(sent("Fetch.enable")).toMatchObject({ sessionId: "S1", params: { patterns: [{ urlPattern: "*" }] } });
  expect(failed).toMatchObject({ sessionId: "S1", params: { requestId: "r9", errorReason: "BlockedByClient" } });
  expect(sent("Emulation.setDeviceMetricsOverride")?.params).toEqual({
    width: 390,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  expect(String(sent("Page.setDocumentContent")?.params.html)).toStartWith("<!DOCTYPE html>");
  const expression = String(sent("Runtime.evaluate")?.params.expression);
  expect(expression).toContain('"html":"<p>Hi</p>"');
  expect(sent("Runtime.evaluate")?.params).toMatchObject({ awaitPromise: true, returnByValue: true });
  expect(sent("Target.disposeBrowserContext")?.params).toEqual({ browserContextId: "ctx1" });
  // While it ran its context and page were known (the agent's traffic counter and tab list leave them out); not after.
  expect(during as unknown).toEqual({ contexts: ["ctx1"], pages: ["T1"] });
  expect([...t.contexts, ...t.pages]).toEqual([]);
  expect(cdp.closed).toBe(true);
});

test("a layout that fails, answers nothing usable, or is stopped still disposes its context", async () => {
  const cases: [string, Answer, string][] = [
    [
      "the reader threw",
      layoutAnswers(() => ({ result: {}, exceptionDetails: { exception: { description: "TypeError: x\n at y" } } })),
      "The page couldn't be laid out: TypeError: x",
    ],
    ["the reader answered junk", layoutAnswers(() => ({ result: { value: "junk" } })), "came back empty"],
    [
      "Chrome refused the page",
      (m) => (m.method === "Target.createTarget" ? new Error("nope") : layoutAnswers()(m, null as never)),
      "nope",
    ],
  ];
  for (const [, answer, words] of cases) {
    const t = run(answer);
    const error = await t.done.then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain(words);
    const cdp = t.sockets[0] as FakeCdp;
    expect(cdp.methods().at(-1)).toBe("Target.disposeBrowserContext");
    expect(cdp.closed).toBe(true);
    expect([...t.contexts, ...t.pages]).toEqual([]);
  }
  // Stopped mid-way (the request canceled, or its time up): the reader's call fails, the context is still disposed.
  const stop = new AbortController();
  const t = run(
    layoutAnswers(() => {
      queueMicrotask(() => stop.abort());
      return NEVER;
    }),
    REQUEST,
    stop.signal,
  );
  expect(await errorCode(() => t.done)).toBe("internal");
  const cdp = t.sockets[0] as FakeCdp;
  expect(cdp.methods().slice(-2)).toEqual(["Runtime.evaluate", "Target.disposeBrowserContext"]);
  expect(cdp.closed).toBe(true);
});

test("a layout request is checked before anything opens", () => {
  expect(layoutRequestProblem(REQUEST)).toBeNull();
  expect(layoutRequestProblem({ ...REQUEST, height: 700, pictures: { "a.png": { w: 10, h: 20 } } })).toBeNull();
  const bad: unknown[] = [
    null,
    { ...REQUEST, html: 5 },
    { ...REQUEST, html: "x".repeat(PAGE_LAYOUT_LIMITS.html + 1) },
    { ...REQUEST, width: PAGE_LAYOUT_LIMITS.minWidth - 1 },
    { ...REQUEST, width: PAGE_LAYOUT_LIMITS.maxWidth + 1 },
    { ...REQUEST, width: Number.NaN },
    { ...REQUEST, height: 0 },
    { ...REQUEST, height: PAGE_LAYOUT_LIMITS.maxHeight + 1 },
    { ...REQUEST, base: undefined },
    { ...REQUEST, base: { family: "x", size: -1, color: "#000" } },
    { ...REQUEST, fonts: "none" },
    { ...REQUEST, fonts: [{ family: "A", weight: "400", style: "normal", format: "woff2" }] },
    {
      ...REQUEST,
      fonts: [
        {
          family: "A",
          weight: "400",
          style: "normal",
          format: "woff2",
          data: "x".repeat(PAGE_LAYOUT_LIMITS.fontChars + 1),
        },
      ],
    },
    { ...REQUEST, pictures: { "a.png": { w: 0, h: 10 } } },
    {
      ...REQUEST,
      pictures: Object.fromEntries(
        Array.from({ length: PAGE_LAYOUT_LIMITS.pictures + 1 }, (_, i) => [`p${i}.png`, { w: 1, h: 1 }]),
      ),
    },
  ];
  for (const request of bad) expect(layoutRequestProblem(request)).toBeString();
});

test("a layout too large for a frame loses its last pieces, and says so", () => {
  const box = (i: number) => ({
    kind: "svg" as const,
    el: i,
    box: { x: 0, y: i, w: 10, h: 10 },
    svg: "x".repeat(1000),
  });
  const big: PageLayout = { ...LAYOUT, nodes: Array.from({ length: 200 }, (_, i) => box(i)) };
  const fitted = fitLayout(big, 50_000);
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(50_000);
  expect(fitted.nodes.length).toBeGreaterThan(40);
  expect(fitted.nodes).toEqual(big.nodes.slice(0, fitted.nodes.length));
  expect(fitted.notes.at(-1)).toBe(
    `The layout was too large to send: its last ${200 - fitted.nodes.length} pieces were left out`,
  );
  // One that fits goes as it is.
  expect(fitLayout(LAYOUT, 50_000)).toBe(LAYOUT);
  expect(() => fitLayout({ ...LAYOUT, source: "x".repeat(60_000) }, 50_000)).toThrow(RunnerError);
});

// ── Through the runner ────────────────────────────────────────────────────────

function setup(answer: Answer, over: Partial<BrowserManagerOptions> = {}) {
  const ws = tempDir();
  const home = tempDir("runner-home-");
  dirs.push(ws, home);
  process.env.FAKE_AB_LOG = path.join(home, "ab.log");
  process.env.FAKE_AB_STATE = path.join(home, "ab-state.json");
  const devtools: FakeCdp[] = [];
  const pages: FakeCdp[] = [];
  const chromes: { port: number; desktop: boolean }[] = [];
  const listed: { list: unknown[] } = { list: [] };
  const manager = new BrowserManager({
    home,
    log: () => {},
    send: () => true,
    secret: async () => null,
    command: [process.execPath, FAKE],
    chrome: () => "/opt/google/chrome/chrome",
    chromeVersion: () => "156.0.8078.79",
    userHome: home,
    isOurChrome: async () => false,
    startChrome: async () => {
      const port = 9500 + chromes.length;
      chromes.push({ port, desktop: false });
      let quit = () => {};
      const exited = new Promise<void>((resolve) => {
        quit = resolve;
      });
      return { pid: 41_000 + chromes.length, port, wsPath: "/devtools/browser/abc", kill: () => quit(), exited };
    },
    connectStream: (url) => new FakeCdp(url, () => NEVER),
    connectDevtools: (url) => {
      const s = new FakeCdp(url, answer);
      devtools.push(s);
      return s;
    },
    connectPage: (url) => {
      const s = new FakeCdp(url, answer);
      pages.push(s);
      return s;
    },
    fetch: (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/json/list")) return Response.json(listed.list);
      return new Response("ok");
    }) as typeof fetch,
    ...over,
  });
  const folder = () => agentWorkspace(ws, dev);
  const open = async (url: string) =>
    manager.act(dev, await folder(), { op: "browser.act", command: "open", args: [url], timeoutSeconds: 30 });
  return { ws, manager, devtools, pages, chromes, listed, folder, open };
}

test.if(posix)(
  "browser.layout: the browser switch, a checked request, the agent's Chrome started for it, never a profile's",
  async () => {
    let onEvaluate = () => {};
    const t = setup(
      layoutAnswers(() => {
        onEvaluate();
        return { result: { value: LAYOUT } };
      }),
    );
    let access: RunnerAccess = { folders: [], tools: { claude: false, codex: false, commands: true } };
    const scope: RequestScope = { signal: new AbortController().signal, output: () => {} };
    const ctx = { workspaceReal: t.ws, exec: true, token: "agm_x", access: () => access, browser: t.manager };
    const call = (req: MachineRequest) => handleRequest(ctx, req, scope);
    const layout: MachineRequest = { agent: dev, op: "browser.layout", request: REQUEST };
    expect(await errorCode(() => call(layout))).toBe("not_allowed");
    access = { ...access, tools: { ...access.tools, browser: true } };
    expect(await errorCode(() => call({ ...layout, request: { ...REQUEST, width: 50 } }))).toBe("bad_request");
    expect(await errorCode(() => call({ ...layout, profile: { id: PROFILE } }))).toBe("bad_request");
    expect(t.chromes).toHaveLength(0);
    // The agent's traffic counter, on its own socket, hears of the layout's page and leaves it alone.
    onEvaluate = () => {
      const counter = t.devtools[0] as FakeCdp;
      counter.push({
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "T1", type: "page", browserContextId: "ctx1" } },
      });
      counter.push({
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "T7", type: "page", browserContextId: "own" } },
      });
    };
    expect(await call(layout)).toEqual({ layout: LAYOUT });
    expect(t.chromes).toHaveLength(1);
    const [counter, cdp] = t.devtools as [FakeCdp, FakeCdp];
    expect(cdp.url).toBe(`ws://127.0.0.1:${t.chromes[0]?.port}/devtools/browser/abc`);
    expect(cdp.methods()).toContain("Target.disposeBrowserContext");
    const attached = counter.sent.filter((m) => m.method === "Target.attachToTarget").map((m) => m.params.targetId);
    expect(attached).toContain("T7");
    expect(attached).not.toContain("T1");
    // A second layout uses the Chrome that runs, and never went through agent-browser's tabs.
    expect(await call(layout)).toEqual({ layout: LAYOUT });
    expect(t.chromes).toHaveLength(1);
    // A paused computer starts none.
    expect(await errorCode(() => handleRequest({ ...ctx, paused: () => true }, layout, scope))).toBe("paused");
  },
);

test.if(posix)(
  "browser.snapshot: refused while nothing is open, off the agent's sites, or while a person drives",
  async () => {
    const t = setup(layoutAnswers());
    const folder = await t.folder();
    expect(await errorCode(() => t.manager.snapshot(dev, folder))).toBe("bad_request");
    await t.open("https://shop.example.com");
    expect(await errorCode(() => t.manager.snapshot(dev, folder, ["other.example"]))).toBe("not_allowed");
    await t.open("https://shop.example.com");
    await t.manager.streamStart(dev, "control");
    const driving = await t.manager.snapshot(dev, folder).then(
      () => "ok",
      (e: Error) => e.message,
    );
    expect(driving).toContain("A person has control of your browser");
    expect(t.pages).toHaveLength(0);
  },
);

test.if(posix)(
  "browser.snapshot: the agent's tab on its own socket, in a world of its own, with the sheets the page can't read",
  async () => {
    const t = setup((m, socket) => {
      switch (m.method) {
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "F1", url: "https://shop.example.com/" } } };
        case "CSS.enable":
          for (const [id, url, origin] of [
            ["s1", "https://shop.example.com/own.css", "regular"],
            ["s2", "https://cdn.example.net/theme.css", "regular"],
            ["s3", "chrome-extension://abc/x.css", "injected"],
          ]) {
            socket.push({
              method: "CSS.styleSheetAdded",
              params: { header: { styleSheetId: id, sourceURL: url, origin } },
            });
          }
          return {};
        case "CSS.getStyleSheetText":
          return { text: ".b{color:red}" };
        case "Page.createIsolatedWorld":
          return { executionContextId: 7 };
        case "Runtime.evaluate":
          return { result: { value: SNAPSHOT } };
        default:
          return {};
      }
    });
    await t.open("https://shop.example.com");
    t.listed.list = [
      { type: "page", id: "P2", url: "https://other.example/" },
      { type: "page", id: "P1", url: "https://shop.example.com" },
      { type: "other", id: "H1", url: "about:blank" },
    ];
    expect(await t.manager.snapshot(dev, await t.folder())).toEqual({ snapshot: SNAPSHOT });
    const page = t.pages.at(-1) as FakeCdp;
    // The tab agent-browser is on, though another was active more recently.
    expect(page.url).toBe(`ws://127.0.0.1:${t.chromes[0]?.port}/devtools/page/P1`);
    expect(page.sent.filter((m) => m.method === "CSS.getStyleSheetText").map((m) => m.params)).toEqual([
      { styleSheetId: "s2" },
    ]);
    const evaluate = page.sent.find((m) => m.method === "Runtime.evaluate");
    expect(evaluate?.params).toMatchObject({ contextId: 7, awaitPromise: true, returnByValue: true });
    expect(String(evaluate?.params.expression)).toContain(
      '{"sheets":{"https://cdn.example.net/theme.css":".b{color:red}"}}',
    );
    expect(page.closed).toBe(true);
  },
);

// ── The last picture (ADR 0040 §22) ───────────────────────────────────────────

test.if(posix)("a Chrome only warmed has no live view; `tab` connects to it, going nowhere", async () => {
  const t = setup(layoutAnswers());
  const folder = await t.folder();
  await t.manager.warm(dev, folder, false);
  expect(await errorCode(() => t.manager.streamStart(dev, "watch"))).toBe("browser_closed");
  const tab = { op: "browser.act" as const, command: "tab", args: [], timeoutSeconds: 30, person: true };
  expect(await t.manager.act(dev, folder, tab)).toMatchObject({ success: true });
  expect(await t.manager.streamStart(dev, "watch")).toEqual({ mode: "watch" });
  expect(t.chromes).toHaveLength(1);
});

const node = (nodeName: string, attributes: string[] = [], rest: object = {}) => ({
  nodeId: 1,
  nodeName,
  attributes,
  ...rest,
});

test("a page's secrets: password, code and card fields, in shadow roots and frames too, and frames it can't look into", () => {
  const found = (...children: ReturnType<typeof node>[]) => secretNodes(node("BODY", [], { children })).length;
  expect(found(node("INPUT", ["type", "search", "name", "q"]), node("P"), node("TEXTAREA", ["name", "note"]))).toBe(0);
  expect(found(node("INPUT", ["type", "Password"]))).toBe(1);
  expect(found(node("INPUT", ["autocomplete", "section-a one-time-code"]))).toBe(1);
  expect(found(node("INPUT", ["autocomplete", "cc-number"]))).toBe(1);
  // A password its page shows as text, and a code's plain input.
  expect(found(node("INPUT", ["type", "text", "id", "user_password"]), node("INPUT", ["name", "otp"]))).toBe(2);
  const secret = node("INPUT", ["type", "password"]);
  expect(found(node("MY-FORM", [], { shadowRoots: [node("#document-fragment", [], { children: [secret] })] }))).toBe(1);
  expect(found(node("IFRAME", [], { contentDocument: node("#document", [], { children: [secret] }) }))).toBe(1);
  expect(found(node("IFRAME", ["src", "https://pay.example.net"]))).toBe(1);
  expect(found(node("IFRAME", [], { contentDocument: node("#document") }))).toBe(0);
});

test.if(posix)("browser.picture: small, of the agent's own page, and none of what isn't kept", async () => {
  const shot = Buffer.from("jpeg").toString("base64");
  const page = {
    context: "own",
    url: "https://shop.example.com/",
    body: [] as object[],
    box: true,
    born: 0,
    size: shot,
  };
  const t = setup((m) => {
    switch (m.method) {
      case "Target.getTargetInfo":
        return { targetInfo: { browserContextId: page.context } };
      case "Target.getBrowserContexts":
        return { browserContextIds: [], defaultBrowserContextId: "own" };
      case "Target.attachToTarget":
        return { sessionId: "S1" };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "F1", loaderId: "L1", url: page.url } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 7 };
      case "Runtime.evaluate":
        return { result: { value: page.born } };
      case "DOM.getDocument":
        return { root: node("#document", [], { children: page.body }) };
      case "DOM.getBoxModel":
        return page.box ? { model: { width: 200, height: 30 } } : new Error("Could not compute box model.");
      case "Page.getLayoutMetrics":
        return { cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 1280, clientHeight: 800 } };
      case "Page.captureScreenshot":
        return { data: page.size };
      default:
        return {};
    }
  });
  const take = (domains?: string[]) => t.manager.picture(dev, domains);
  // Nothing open: none, and no browser is started for it.
  expect(await take()).toBeNull();
  expect(t.chromes).toHaveLength(0);
  await t.open(page.url);
  t.listed.list = [{ type: "page", id: "P1", url: page.url }];
  expect(await take(["shop.example.com"])).toEqual({ data: shot, width: 640, height: 400 });
  const asked = t.devtools.at(-1)?.sent.find((m) => m.method === "Page.captureScreenshot");
  expect(asked?.params).toMatchObject({ format: "jpeg", quality: 50, clip: { y: 300, width: 1280, scale: 0.5 } });

  const without = async (change: Partial<typeof page>) => {
    const before = { ...page };
    Object.assign(page, change);
    const picture = await take();
    Object.assign(page, before);
    return picture === null;
  };
  expect(await take(["other.example"])).toBeNull();
  expect(await without({ url: "about:blank" })).toBe(true);
  expect(await without({ context: "private" })).toBe(true);
  expect(await without({ size: Buffer.alloc(65 * 1024).toString("base64") })).toBe(true);
  const body = [node("INPUT", ["type", "password"])];
  expect(await without({ body })).toBe(true);
  // A sign-in form kept hidden isn't on the picture.
  expect(await without({ body, box: false })).toBe(false);

  // A secret typed: no picture until a document loaded after it.
  await t.manager
    .act(dev, await t.folder(), {
      op: "browser.act",
      command: "agentes:type_secret",
      args: ["@e1", "CODE", page.url],
      timeoutSeconds: 30,
    })
    .catch(() => undefined);
  page.born = Date.now() - 60_000;
  expect(await take()).toBeNull();
  page.born = Date.now() + 60_000;
  expect(await take()).not.toBeNull();
  // A person in control.
  await t.manager.streamStart(dev, "control");
  expect(await take()).toBeNull();
});
