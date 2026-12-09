import { expect } from "bun:test";

export function fakeVercelEndpoints(id: string) {
  const maker = id.split("/")[0];
  return Response.json({ data: { endpoints: [{ provider_name: maker === "spacexai" ? "xai" : maker, status: 0 }] } });
}

export function fakeVercelChat(chunks: unknown[]) {
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

type Handler = (path: string, body: Record<string, unknown>) => Response | Promise<Response>;

async function inspect(request: Request, key: string, handle: Handler, loopback = false): Promise<Response> {
  const { pathname } = new URL(request.url);
  const wireHeaders = loopback ? ["accept", "accept-encoding", "connection", "host", "user-agent"] : [];
  if (request.method === "GET") {
    expect([...request.headers.keys()].sort()).toEqual(wireHeaders);
    expect(pathname).toMatch(/^\/v1\/models(?:\/[\w.-]+\/[\w.:-]+\/endpoints)?$/);
    expect(request.body).toBeNull();
    return handle(pathname, {});
  }
  expect(request.method).toBe("POST");
  expect(["/v1/chat/completions", "/v1/messages"]).toContain(pathname);
  const messages = pathname === "/v1/messages";
  expect([...request.headers.keys()].sort()).toEqual(
    [
      ...wireHeaders,
      ...(messages ? ["anthropic-version"] : []),
      ...(loopback ? ["content-length"] : []),
      "authorization",
      "content-type",
    ].sort(),
  );
  expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
  expect(request.headers.get("content-type")).toBe("application/json");
  if (messages) expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
  const body = (await request.json()) as Record<string, unknown>;
  const options = body.providerOptions as {
    gateway: { only: string[]; models?: string[]; zeroDataRetention?: true };
  };
  expect(Object.keys(options)).toEqual(["gateway"]);
  expect(Object.keys(options.gateway).sort()).toEqual([
    ...(options.gateway.models ? ["models"] : []),
    "only",
    ...(options.gateway.zeroDataRetention ? ["zeroDataRetention"] : []),
  ]);
  expect(Object.keys(body).sort()).toEqual(
    ["max_tokens", "messages", "model", "providerOptions", "stream", "system"]
      .filter((name) => messages || name !== "system")
      .concat(
        messages
          ? ["cache_control", "output_config", "thinking", "tools"].filter((name) => Object.hasOwn(body, name))
          : ["stream_options", "reasoning_effort", "response_format", "tools"].filter((name) =>
              Object.hasOwn(body, name),
            ),
      )
      .sort(),
  );
  return handle(pathname, body);
}

function transportFor(send: (request: Request, init: RequestInit) => Promise<Response>): typeof fetch {
  return (async (input, init) => {
    expect(init && "verbose" in init && init.verbose).toBe(false);
    const request = input instanceof Request ? input : new Request(input.toString());
    expect(new URL(request.url).origin).toBe("https://ai-gateway.vercel.sh");
    return send(request, init ?? {});
  }) as typeof fetch;
}

export function checkedVercelFetch(key: string, handle: Handler) {
  return transportFor((request) => inspect(request, key, handle));
}

/** Send SDK traffic over Bun HTTP before checking it, so runtime-added headers are visible too. */
export function loopbackVercel(key: string, handle: Handler) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => inspect(request, key, handle, true),
  });
  return {
    transport: transportFor((request, init) =>
      fetch(new Request(new URL(new URL(request.url).pathname, server.url).href, request), init),
    ),
    close: () => server.stop(true),
  };
}
