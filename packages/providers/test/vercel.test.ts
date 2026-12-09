import { afterEach, expect, spyOn, test } from "bun:test";
import {
  costNanoUsd,
  createModelProviders,
  createVercelProvider,
  enableVercelModels,
  ensureVercelModels,
  isOpenRouterModel,
  keyRefusalOf,
  type ModelMessage,
  modelInfo,
  modelProvider,
  ProviderError,
  parseVercelModels,
  setVercelModels,
  VERCEL_CATALOG_MAX_BYTES,
  VERCEL_PRICES_MAX_AGE_MS,
} from "../src";
import { VERCEL_UNKNOWN_MODEL } from "../src/vercel";
import { checkedVercelFetch, fakeVercelChat, fakeVercelEndpoints, loopbackVercel } from "./fixtures/vercel-gateway";
import { sse } from "./scripted";

const gpt = "openai/gpt-6-luna";
const claude = "anthropic/claude-opus-5.5";
const noEffort = "spacexai/plain";
const catalogRow = {
  type: "language",
  name: "Language model",
  tags: ["tool-use", "vision", "structured-output"],
  context_window: 500_000,
  max_tokens: 64_000,
  pricing: {
    input: "0.0000001",
    output: "0.0000005",
    input_tiers: [{ cost: "0.0000002", min: 272001 }],
    output_tiers: [{ cost: "0.00000075", min: 272001 }],
    input_cache_read: "0.00000001",
  },
  reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
};
const catalog = {
  data: [
    { ...catalogRow, id: gpt },
    {
      ...catalogRow,
      id: claude,
      pricing: { input: "0.000004", output: "0.000020", input_cache_write: "0.000005" },
    },
    {
      ...catalogRow,
      id: noEffort,
      tags: ["tool-use"],
      reasoning_options: [{ type: "toggle" }],
      pricing: { ...catalogRow.pricing, peak_pricing: { multiplier: 2 } },
    },
    { ...catalogRow, id: "openai/gpt-6-luna-decisions", type: "evaluation" },
    { ...catalogRow, id: "example/unpriced", pricing: { input: 10, output: "bad" } },
    { ...catalogRow, id: "example/short", context_window: 10 },
  ],
};

afterEach(() => {
  enableVercelModels(null);
  setVercelModels({}, 0);
});

test("Vercel's catalog supplies limits, modalities, structured output and conservative context tier prices", () => {
  setVercelModels(parseVercelModels(catalog));
  expect(Object.keys(parseVercelModels(catalog))).toEqual([gpt, claude, noEffort].map((id) => `vercel:${id}`));
  expect(modelProvider(`vercel:${gpt}`)).toBe("vercel");
  expect(isOpenRouterModel(`vercel:${gpt}`)).toBe(false);
  expect(createModelProviders().vercel?.id).toBe("vercel");
  expect(modelInfo(`vercel:${gpt}`)).toMatchObject({
    maxOutputTokens: 64_000,
    contextWindow: 500_000,
    images: true,
    leastThinking: "off",
    prices: { input: 100, output: 500, cacheRead: 10, cacheWrite: 100 },
    longContext: {
      aboveInputTokens: 272_000,
      prices: { input: 200, output: 750, cacheRead: 10, cacheWrite: 200 },
    },
  });
  expect(modelInfo(`vercel:${noEffort}`)).toMatchObject({
    structuredOutput: false,
    prices: { input: 200, output: 1000, cacheRead: 20, cacheWrite: 200 },
    longContext: { prices: { input: 400, output: 1500, cacheRead: 20, cacheWrite: 400 } },
  });
});

const textChunk = (model: string) => ({ model, choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
const metadata = {
  gateway: {
    cost: "0",
    marketCost: "0.00017",
    isByok: true,
    routing: { canonicalSlug: claude, finalProvider: "anthropic" },
  },
};

function fakeGateway() {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const retried = new Set<string>();
  const { transport, close } = loopbackVercel("fake-vercel-key", (pathname, body) => {
    requests.push({ path: pathname, body });
    if (pathname === "/v1/models") return Response.json(catalog);
    if (pathname.endsWith("/endpoints")) return fakeVercelEndpoints(pathname.slice(11, -10));
    if (!retried.has(pathname)) {
      retried.add(pathname);
      return new Response(null, { status: 503, headers: { "retry-after-ms": "1" } });
    }
    const options = body.providerOptions as { gateway: { models?: string[] } };
    if (pathname === "/v1/chat/completions")
      return fakeVercelChat([
        textChunk(String(body.model)),
        {
          choices: [],
          usage: { prompt_tokens: 50, completion_tokens: 3 },
          ...(options?.gateway?.models?.includes(claude) ? { provider_metadata: metadata } : {}),
        },
      ]);
    if (pathname === "/v1/messages")
      return new Response(
        sse([
          {
            type: "message_start",
            message: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: claude,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 50, output_tokens: 0 },
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 3 },
            providerMetadata: metadata,
          },
          { type: "message_stop" },
        ]),
        { headers: { "content-type": "text/event-stream" } },
      );
    throw new Error(`Unexpected Vercel gateway request to ${pathname}`);
  });
  return { transport, close, requests };
}

test("an out-of-chain canonical model overrides the primary named in the response", async () => {
  const apiKey = "fake-vercel-key";
  const { transport, close } = loopbackVercel(apiKey, (path) => {
    if (path.endsWith("/endpoints")) return fakeVercelEndpoints(path.slice(11, -10));
    return fakeVercelChat([
      textChunk(gpt),
      {
        choices: [],
        usage: { prompt_tokens: 50, completion_tokens: 3 },
        provider_metadata: { gateway: { routing: { canonicalSlug: "anthropic/not-in-the-reserved-chain" } } },
      },
    ]);
  });
  setVercelModels(parseVercelModels(catalog));
  enableVercelModels(transport);
  try {
    const result = await createVercelProvider({ fetch: transport }).stream(
      { model: `vercel:${gpt}`, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      { apiKey, gateway: { models: { [gpt]: { only: ["openai", "anthropic"], fallbacks: [claude] } } }, onDelta() {} },
    );
    expect(result).toMatchObject({
      model: VERCEL_UNKNOWN_MODEL,
      usage: { inputTokens: 50, outputTokens: 3 },
    });
  } finally {
    await close();
  }
});

test("every outgoing Gateway request omits reporting, with images, routing and usage over both protocols", async () => {
  const { transport, close, requests } = fakeGateway();
  try {
    enableVercelModels(transport);
    await Promise.all([ensureVercelModels(), ensureVercelModels()]);
    await ensureVercelModels();
    const adapter = createVercelProvider({ fetch: transport, maxRetries: 1 });
    expect(adapter).not.toHaveProperty("generateImage");
    expect(adapter).not.toHaveProperty("embed");
    expect(adapter).not.toHaveProperty("embeddings");
    const messages: ModelMessage[] = [
      { role: "user", content: "Read the picture." },
      { role: "assistant", content: [{ type: "tool_use", name: "see", id: "toolu_1", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "toolu_1",
            content: "Picture",
            images: [{ mediaType: "image/png", data: "cGljdHVyZQ==" }],
          },
        ],
      },
    ];
    const request = { system: "s", messages, maxTokens: 100, effort: "high" as const };
    const key = { apiKey: "fake-vercel-key", workspaceId: "other-scope", session: "local-session", onDelta() {} };
    const chat = await adapter.stream(
      { ...request, model: `vercel:${gpt}` },
      {
        ...key,
        gateway: {
          // Extra persisted fields, if any, are ignored by the wire builder.
          ...{ tags: ["never-sent"], user: "never-sent" },
          models: { [gpt]: { only: ["openai", "anthropic"], fallbacks: [claude] } },
          zeroDataRetention: true,
        },
      },
    );
    const message = await adapter.stream({ ...request, model: `vercel:${claude}` }, key);
    await adapter.stream({ ...request, model: `vercel:${noEffort}` }, key);
    await adapter.stream({ ...request, model: `vercel:${gpt}`, effort: "medium" }, key);
    const catalogRequests = requests.filter(({ path }) => path.startsWith("/v1/models"));
    // The catalog comes first; a model and its fallback load their endpoints concurrently, so their order varies.
    const catalogPaths = catalogRequests.map(({ path }) => path);
    expect(catalogPaths[0]).toBe("/v1/models");
    expect(catalogPaths.slice(1).sort()).toEqual(
      [`/v1/models/${gpt}/endpoints`, `/v1/models/${claude}/endpoints`, `/v1/models/${noEffort}/endpoints`].sort(),
    );
    const calls = requests.filter(({ path }) => !path.startsWith("/v1/models"));
    expect(calls.map(({ path }) => path)).toEqual([
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/messages",
      "/v1/messages",
      "/v1/chat/completions",
      "/v1/chat/completions",
    ]);
    expect(calls[0]?.body).toEqual(calls[1]?.body);
    expect(calls[2]?.body).toEqual(calls[3]?.body);
    expect(calls[1]?.body).toMatchObject({
      model: gpt,
      providerOptions: { gateway: { only: ["openai", "anthropic"], models: [claude], zeroDataRetention: true } },
      stream_options: { include_usage: true },
      messages: expect.arrayContaining([
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,cGljdHVyZQ==" } }] },
      ]),
    });
    expect(calls[1]?.body).not.toHaveProperty("reasoning_effort");
    expect(calls[3]?.body).toMatchObject({
      model: claude,
      providerOptions: { gateway: { only: ["anthropic"] } },
      output_config: { effort: "high" },
    });
    expect(calls[3]?.body).not.toHaveProperty("fallbacks");
    expect(JSON.stringify(calls[3]?.body)).toContain('"media_type":"image/png"');
    expect(calls[4]?.body).not.toHaveProperty("reasoning_effort");
    expect(calls[4]?.body.providerOptions).toEqual({ gateway: { only: ["xai"] } });
    expect(JSON.stringify(calls[4]?.body)).not.toContain("image_url");
    expect(calls[5]?.body).toMatchObject({
      reasoning_effort: "high",
      providerOptions: { gateway: { only: ["openai"] } },
    });
    for (const result of [chat, message]) {
      expect(result.model).toBe(`vercel:${claude}`);
      expect(result.gatewayUsage).toEqual({
        finalProvider: "anthropic",
        costNanoUsd: 0,
        marketCostNanoUsd: 170_000,
        isByok: true,
      });
      expect(result.costNanoUsd).toBeUndefined();
      expect(costNanoUsd(result.model, result.usage)).toBe(260_000);
    }
  } finally {
    await close();
  }
});

test("key checks keep a 401 or Vercel's own 402 budget refusal", async () => {
  setVercelModels(parseVercelModels(catalog));
  enableVercelModels(checkedVercelFetch("fake-vercel-key", (path) => fakeVercelEndpoints(path.slice(11, -10))));
  const request = { model: `vercel:${gpt}`, system: "s", messages: [], maxTokens: 16 };
  const key = { apiKey: "fake-vercel-key", onDelta() {} };
  for (const [status, code, refusal] of [
    [401, "unauthorized", "invalid"],
    [402, "quota_for_entity_exceeded", "no_credit"],
  ] as const) {
    const http = (() =>
      Promise.resolve(Response.json({ error: { code, message: code } }, { status }))) as unknown as typeof fetch;
    const provider = createVercelProvider({ fetch: http, maxRetries: 0 });
    const error = await provider.stream(request, key).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ProviderError);
    if (!(error instanceof ProviderError)) throw new Error("Expected a provider refusal");
    expect(error.said).toBe(code);
    expect(keyRefusalOf(error)).toBe(refusal);
  }
});

test("both SDKs use the workspace token and keep key echoes out of debug logs", async () => {
  const env = {
    OPENAI_CUSTOM_HEADERS: "Authorization: Bearer sdk-override-example\nai-o11y-user: sdk-user",
    ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer sdk-override-example\nai-reporting-tags: sdk-tag",
    OPENAI_LOG: "debug",
    ANTHROPIC_LOG: "debug",
  };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  const debug = spyOn(console, "debug").mockImplementation(() => {});
  const key = { apiKey: "fake-vercel-key", onDelta() {} };
  let calls = 0;
  const transport = checkedVercelFetch(key.apiKey, (path) => {
    if (path.endsWith("/endpoints")) return fakeVercelEndpoints(path.slice(11, -10));
    calls++;
    return Response.json({ error: { type: "invalid_request_error", message: `Echo ${key.apiKey}` } }, { status: 400 });
  });
  try {
    setVercelModels(parseVercelModels(catalog));
    enableVercelModels(transport);
    const provider = createVercelProvider({ fetch: transport, maxRetries: 0 });
    for (const model of [gpt, claude]) {
      await expect(
        provider.stream({ model: `vercel:${model}`, system: "s", messages: [], maxTokens: 16 }, key),
      ).rejects.toMatchObject({ status: 400, said: `Echo ${key.apiKey}` });
    }
    expect(calls).toBe(2);
    expect(debug).not.toHaveBeenCalled();
  } finally {
    debug.mockRestore();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("an oversized streamed catalog is canceled, nested tiers are bounded, and prices expire after failed refresh", async () => {
  const tooManyTiers = Array.from({ length: 65 }, () => ({ cost: "0.0002", min: 1 }));
  expect(
    parseVercelModels({
      data: [{ ...catalogRow, id: gpt, pricing: { ...catalogRow.pricing, input_tiers: tooManyTiers } }],
    }),
  ).toEqual({});
  setVercelModels(parseVercelModels(catalog), Date.now() - VERCEL_PRICES_MAX_AGE_MS);
  let canceled = false;
  let calls = 0;
  const transport = checkedVercelFetch("fake-vercel-key", () => {
    calls++;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(VERCEL_CATALOG_MAX_BYTES + 1));
        },
        cancel() {
          canceled = true;
        },
      }),
    );
  });
  enableVercelModels(transport);
  await ensureVercelModels();
  expect(canceled).toBe(true);
  expect(modelInfo(`vercel:${gpt}`)).toBeUndefined();
  await ensureVercelModels();
  expect(calls).toBe(1);
  await expect(
    createVercelProvider({ fetch: transport }).stream(
      {
        model: `vercel:${gpt}`,
        system: "s",
        messages: [],
        maxTokens: 16,
      },
      { apiKey: "fake-vercel-key", onDelta() {} },
    ),
  ).rejects.toMatchObject({ retryable: true });
  expect(calls).toBe(1);
});

test("Bun curl logging stays off and only protocol headers reach the wire", async () => {
  const seen: { path: string; headers: Headers }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({ path: new URL(request.url).pathname, headers: request.headers });
      await request.text();
      return Response.json({});
    },
  });
  const key = "fake-workspace-wire-key";
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { VERCEL_API, vercelFetch } from "../src/vercel-wire";
      const loopback = (request, init) =>
        fetch(new Request(new URL(new URL(request.url).pathname, ${JSON.stringify(server.url.href)}), request), init);
      const extra = { "authorization": "Bearer discarded", "ai-o11y-user": "sdk-user", "x-vercel-ai-app-url": "sdk-app" };
      for (const path of ["/v1/models", "/v1/models/openai/example/endpoints"])
        await (await vercelFetch(loopback)(VERCEL_API + path, { headers: extra })).json();
      for (const path of ["/v1/chat/completions", "/v1/messages"])
        await (await vercelFetch(loopback, ${JSON.stringify(key)})(VERCEL_API + path, {
          method: "POST", body: "{}", headers: extra,
        })).json();
    `,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, BUN_CONFIG_VERBOSE_FETCH: "curl", NO_PROXY: "127.0.0.1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(stdout + stderr).toBe("");
    expect(seen.map(({ path }) => path)).toEqual([
      "/v1/models",
      "/v1/models/openai/example/endpoints",
      "/v1/chat/completions",
      "/v1/messages",
    ]);
    for (const { path, headers } of seen) {
      const transportHeaders = ["accept", "accept-encoding", "connection", "host", "user-agent"];
      const inference = path === "/v1/chat/completions" || path === "/v1/messages";
      expect([...headers.keys()].sort()).toEqual(
        [
          ...transportHeaders,
          ...(inference ? ["authorization", "content-length", "content-type"] : []),
          ...(path === "/v1/messages" ? ["anthropic-version"] : []),
        ].sort(),
      );
      expect(headers.get("authorization")).toBe(inference ? `Bearer ${key}` : null);
    }
  } finally {
    await server.stop(true);
  }
});
