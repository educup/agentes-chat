import { afterEach, describe, expect, test } from "bun:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  connectCustomServer,
  connectOverHttp,
  type McpConnect,
  mcpSessionOver,
  refreshCustomServer,
  tolerantMcpFetch,
} from "../src";
import { createMcpResponseBudget, McpResponseBusy } from "../src/connectors/mcp-response-budget";
import { type Fixture, setup } from "./fixtures";

const SERVER = "https://cnpj.example.com/mcp";

type Sse = "crlf" | "multiline" | "cr";

/**
 * An MCP server over HTTP (no network) that, like some public servers, adds its own top-level member (`fonte`) to
 * every JSON-RPC answer. `sse`: answers as an event stream cut in the middle of its lines, with \r\n line endings, the
 * message pretty-printed over several `data:` lines, or bare \r line endings.
 */
function chattyServer(mode: { sse?: Sse; down?: boolean; twice?: boolean } = {}) {
  const fetch: FetchLike = async (_url, init) => {
    if (mode.down) return new Response("upstream timed out", { status: 502 });
    if ((init?.method ?? "GET") !== "POST") return new Response(null, { status: 405 });
    const msg = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const result =
      msg.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "cnpj", version: "1" },
          }
        : {
            tools: [
              { name: "consultar_cnpj", description: "Consulta um CNPJ", inputSchema: { type: "object" } },
              { name: "buscar_empresas", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
              ...(mode.twice ? [{ name: "buscar_empresas", inputSchema: { type: "object" } }] : []),
            ],
          };
    const text = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result, fonte: { nome: "Receita", em: "2026" } });
    if (!mode.sse) return new Response(text, { headers: { "content-type": "application/json" } });
    const event =
      mode.sse === "multiline"
        ? `event: message\n${JSON.stringify(JSON.parse(text), null, 2)
            .split("\n")
            .map((l) => `data: ${l}\n`)
            .join("")}\n`
        : mode.sse === "cr"
          ? `event: message\rdata: ${text}\r\r`
          : `event: message\r\ndata: ${text}\r\n\r\n`;
    const cut = Math.floor(event.length / 2);
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(event.slice(0, cut)));
        c.enqueue(enc.encode(event.slice(cut)));
        c.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  return fetch;
}

const over = (fetch: FetchLike) =>
  mcpSessionOver(new StreamableHTTPClientTransport(new URL(SERVER), { fetch: tolerantMcpFetch(fetch) }));

describe("MCP servers that add their own members to JSON-RPC", () => {
  for (const sse of [undefined, "crlf", "multiline", "cr"] as const) {
    test(`their tools are listed (${sse ? `event stream, ${sse}` : "JSON"})`, async () => {
      const session = await over(chattyServer({ sse }));
      const tools = await session.listTools();
      expect(tools.map((t) => [t.name, t.readOnlyHint])).toEqual([
        ["consultar_cnpj", null],
        ["buscar_empresas", true],
      ]);
      expect(session.serverInfo?.()?.name).toBe("cnpj");
      await session.close();
    });
  }

  test("an event with bare \\r line endings is passed on before the stream ends", async () => {
    const enc = new TextEncoder();
    const msg = `{"jsonrpc":"2.0","method":"notifications/tools/list_changed","fonte":{}}`;
    const open = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(enc.encode(`data: ${msg}\r\rdata: next`)),
    });
    const fetch = tolerantMcpFetch(
      async () => new Response(open, { headers: { "content-type": "text/event-stream" } }),
    );
    const res = await fetch(SERVER);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("\n\n")) seen += decoder.decode((await reader.read()).value, { stream: true });
    expect(seen).toBe(`data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n`);
    await reader.cancel();
  });

  test("the SDK alone refuses them: what the tolerant fetch is for", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(SERVER), { fetch: chattyServer() });
    await expect(mcpSessionOver(transport)).rejects.toThrow();
  });
});

describe("MCP response limits", () => {
  for (const kind of ["JSON body", "redirect body", "SSE line", "multiline SSE event"] as const) {
    test(`stops reading an oversized ${kind} without waiting for EOF`, async () => {
      const redirect = kind === "redirect body";
      const json = kind === "JSON body" || redirect;
      const multiline = kind === "multiline SSE event";
      const text = "é".repeat(512 * 1024);
      const chunk = new TextEncoder().encode(multiline ? `data: ${text}\n` : text);
      let pulled = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulled <= 80) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const fetch = tolerantMcpFetch(
        async () =>
          new Response(body, {
            status: redirect ? 302 : 200,
            headers: { "content-type": json ? "application/json" : "text/event-stream" },
          }),
      );
      await expect(fetch(SERVER).then((response) => response.text())).rejects.toThrow("72.0 MB");
      expect(pulled).toBeLessThan(80);
      expect(cancelled).toBe(true);
    });
  }

  test("successive SSE events and JSON replies draw from the same session byte budget", async () => {
    const chunk = new TextEncoder().encode(`:${"x".repeat(1024 ** 2 - 3)}\n\n`);
    const body = (count: number) =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (count-- > 0) controller.enqueue(chunk);
          else controller.close();
        },
      });
    const fetch = tolerantMcpFetch(async (_url, init) =>
      init?.method === "GET"
        ? new Response(body(40), { headers: { "content-type": "text/event-stream" } })
        : new Response(body(33), { headers: { "content-type": "application/json" } }),
    );
    const sse = await fetch(SERVER, { method: "GET" });
    await sse.body?.pipeTo(new WritableStream());
    await expect(fetch(SERVER, { method: "POST" })).rejects.toThrow("72.0 MB");
  });

  test("a CRLF split across chunks keeps separate SSE events separate", async () => {
    const encoder = new TextEncoder();
    const chunks = ["data: first\r", "\n\r", "\ndata: second\r", "\n\r\n"];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const fetch = tolerantMcpFetch(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    const response = await fetch(SERVER);
    expect(await response.text()).toBe("data: first\n\ndata: second\n\n");
  });
});

test("a workspace at its share of the response budget cannot block a small response elsewhere", async () => {
  const budget = createMcpResponseBudget(24);
  const first = budget.open("workspace-a", undefined, 1);
  const second = budget.open("workspace-a", undefined, 1);
  const other = budget.open("workspace-b", undefined, 1);
  try {
    await first.charge(12);
    const waitingFetch = tolerantMcpFetch(async () => Response.json(1), second);
    let served = false;
    const waiting = waitingFetch(SERVER).then(async (response) => {
      served = true;
      return response.json();
    });
    const fastFetch = tolerantMcpFetch(async () => Response.json("ok"), other);
    expect(await (await fastFetch(SERVER)).json()).toBe("ok");
    expect(served).toBe(false);
    first.close();
    expect(await waiting).toBe(1);
  } finally {
    first.close();
    second.close();
    other.close();
  }
});

test("memory waiters are removed on abort or deadline and cannot acquire bytes later", async () => {
  const budget = createMcpResponseBudget(20, 20);
  const held = budget.open("workspace-a", undefined, 1);
  const stop = new AbortController();
  const cancelled = budget.open("workspace-a", stop.signal, 1);
  const expired = budget.open("workspace-a", undefined, 1);
  const next = budget.open("workspace-a", undefined, 1);
  try {
    await held.charge(10);
    const cancelledResult = cancelled.charge(5).catch((error: unknown) => error);
    const expiredResult = expired.charge(5).catch((error: unknown) => error);
    stop.abort(new Error("the run was cancelled"));
    expect(await cancelledResult).toHaveProperty("message", "the run was cancelled");
    expect(await expiredResult).toMatchObject({
      retryable: true,
      message: "Timed out waiting for connector response memory.",
    });
    const waiting = next.charge(10);
    held.close();
    await waiting;
  } finally {
    held.close();
    cancelled.close();
    expired.close();
    next.close();
  }
});

test("a workspace cannot fill the connector memory queue for other workspaces", async () => {
  const budget = createMcpResponseBudget(200);
  const first = budget.open("a", undefined, 1);
  const second = budget.open("b", undefined, 1);
  const flood = Array.from({ length: 64 }, () => budget.open("a", undefined, 1));
  const other = budget.open("b", undefined, 1);
  try {
    await first.charge(100);
    await second.charge(100);
    let rejected = 0;
    const pending = flood.map((call) =>
      call.charge(1).catch((error: unknown) => {
        if (error instanceof McpResponseBusy) rejected++;
      }),
    );
    await Promise.resolve();
    expect(rejected).toBe(48);
    const next = other.charge(5);
    second.close();
    await next;
    for (const call of flood) call.close();
    await Promise.all(pending);
  } finally {
    first.close();
    second.close();
    other.close();
    for (const call of flood) call.close();
  }
});

test("a workspace's older large waiter gets released bytes before later small waiters", async () => {
  const budget = createMcpResponseBudget(200, 100, 75);
  const held = budget.open("a", undefined, 1);
  const partial = budget.open("a", undefined, 1);
  const rest = budget.open("a", undefined, 1);
  const large = budget.open("a", undefined, 1);
  const small = budget.open("a", undefined, 1);
  const newcomer = budget.open("a", undefined, 1);
  const other = budget.open("b", undefined, 1);
  const admitted: string[] = [];
  try {
    await held.charge(60);
    await partial.charge(10);
    await rest.charge(15);
    const head = large.charge(20).then(() => admitted.push("large"));
    const tail = small.charge(3).then(() => admitted.push("small"));
    partial.close();
    const last = newcomer.charge(2).then(() => admitted.push("newcomer"));
    const done = Promise.all([head, tail, last]);
    void done.catch(() => {});
    await other.charge(10);
    expect(admitted).toEqual([]);
    rest.close();
    await done;
    expect(admitted).toEqual(["large", "small", "newcomer"]);
  } finally {
    for (const buffer of [held, partial, rest, large, small, newcomer, other]) buffer.close();
  }
});

test("a globally blocked workspace head gets released bytes before newer workspaces", async () => {
  const budget = createMcpResponseBudget(200, 100, 75);
  const globalOldest = budget.open("oldest", undefined, 1);
  const heldA = budget.open("a", undefined, 1);
  const heldB = budget.open("b", undefined, 1);
  const partialB = budget.open("b", undefined, 1);
  const large = budget.open("a", undefined, 1);
  const small = budget.open("b", undefined, 1);
  const admitted: string[] = [];
  try {
    await globalOldest.charge(20);
    await heldA.charge(75);
    await heldB.charge(35);
    await partialB.charge(15);
    const head = large.charge(25).then(() => admitted.push("large"));
    partialB.close();
    const tail = small.charge(5).then(() => admitted.push("small"));
    const done = Promise.all([head, tail]);
    void done.catch(() => {});
    await Promise.resolve();
    expect(admitted).toEqual([]);
    // The oldest active response can still charge its reserved bytes.
    await globalOldest.charge(55);
    globalOldest.close();
    await done;
    expect(admitted).toEqual(["large", "small"]);
  } finally {
    for (const buffer of [globalOldest, heldA, heldB, partialB, large, small]) buffer.close();
  }
});

test("the oldest response can complete despite multiple partial bodies from its workspace", async () => {
  const budget = createMcpResponseBudget(200, 100, 75);
  const oldest = budget.open("a", undefined, 1);
  const younger = budget.open("a", undefined, 1);
  const download = oldest.fork(2);
  try {
    await oldest.charge(35);
    await younger.charge(20);
    const remaining = younger.charge(50);
    await download.charge(20);
    download.close();
    oldest.close();
    await remaining;
  } finally {
    download.close();
    oldest.close();
    younger.close();
  }
});

test("a chunked SSE reply above the byte limit explicitly aborts the tool call", async () => {
  const budget = createMcpResponseBudget();
  const buffer = budget.open("workspace");
  const piece = new Uint8Array(1024 * 1024).fill(0x78);
  const fetch = tolerantMcpFetch(async (url, init) => {
    if (init?.method !== "POST" || JSON.parse(String(init.body)).method !== "tools/call")
      return chattyServer()(url, init);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(out) {
        if (sent++ === 0) out.enqueue(new TextEncoder().encode("data: "));
        else if (sent <= 74) out.enqueue(piece);
        else out.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }, buffer);
  const transport = new StreamableHTTPClientTransport(new URL(SERVER), { fetch });
  try {
    const session = await mcpSessionOver(transport, buffer.signal);
    try {
      const failure = await session.callTool("large", {}).catch((error: unknown) => error);
      expect(failure).toBe(buffer.signal.reason);
      expect(failure).toMatchObject({ code: "mcp.response_too_large", message: expect.stringContaining("72.0 MB") });
    } finally {
      await session.close();
    }
  } finally {
    buffer.close();
  }
});

test("an already cancelled session fails before constructing the HTTP transport", async () => {
  const signal = AbortSignal.abort(new Error("cancelled before opening"));
  await expect(connectOverHttp({ serverUrl: "invalid url" }, {}, signal)).rejects.toThrow("cancelled before opening");
});

test("an SSE tool call stops when its response cannot get memory before the deadline", async () => {
  const budget = createMcpResponseBudget(10_000, 20, 4_000);
  const held = budget.open("workspace", undefined, 1);
  const buffer = budget.open("workspace", undefined, 1);
  const fetch = tolerantMcpFetch(async (_url, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const call = JSON.parse(String(init.body));
    if (call.method !== "tools/call") return chattyServer()(_url, init);
    const event = JSON.stringify({
      jsonrpc: "2.0",
      id: call.id,
      result: { content: [{ type: "text", text: "x".repeat(1_200) }] },
    });
    return new Response(`data: ${event}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }, buffer);
  await held.charge(4_000);
  try {
    const transport = new StreamableHTTPClientTransport(new URL(SERVER), { fetch });
    const session = await mcpSessionOver(transport, buffer.signal);
    try {
      await expect(session.callTool("large", {})).rejects.toThrow();
      expect(buffer.signal.reason).toBeInstanceOf(McpResponseBusy);
      expect(buffer.signal.reason).toMatchObject({ retryable: true });
    } finally {
      await session.close();
    }
  } finally {
    buffer.close();
    held.close();
  }
});

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

describe("a server whose tools can't be read", () => {
  test("says why (and logs it) instead of 0 tools; Tentar de novo that works clears it", async () => {
    f = await setup();
    const mode = { down: true };
    const connect: McpConnect = async () => over(chattyServer(mode));
    const warned: unknown[] = [];
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      resolveHost: async () => ["93.184.216.34"],
      connect,
      log: { warn: (_m: string, data?: Record<string, unknown>) => warned.push(data) },
    };
    const started = await connectCustomServer(deps, f.owner.id, f.org.id, {
      serverUrl: SERVER,
      apiKey: "fake-key-not-real",
      label: "CNPJ",
    });
    if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
    expect(started.server.tools).toEqual([]);
    expect(started.server.toolsError).toContain("upstream timed out");
    expect(warned).toHaveLength(1);

    mode.down = false;
    const fresh = await refreshCustomServer(deps, f.owner.id, f.org.id, started.server.id);
    expect(fresh.toolsError).toBeNull();
    expect(fresh.tools.map((t) => t.name)).toEqual(["buscar_empresas", "consultar_cnpj"]);
  });

  test("a failure after the tools were read is still an error, not a quiet refresh", async () => {
    f = await setup();
    const mode = { down: true, twice: false };
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      resolveHost: async () => ["93.184.216.34"],
      connect: (async () => over(chattyServer(mode))) as McpConnect,
    };
    const started = await connectCustomServer(deps, f.owner.id, f.org.id, {
      serverUrl: SERVER,
      apiKey: "fake-key-not-real",
      label: "CNPJ",
    });
    if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
    Object.assign(mode, { down: false, twice: true });
    await expect(refreshCustomServer(deps, f.owner.id, f.org.id, started.server.id)).rejects.toThrow();
  });
});
