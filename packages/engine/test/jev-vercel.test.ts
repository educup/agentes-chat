import { afterEach, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import {
  callJev,
  createJevJudge,
  createJevKey,
  createJevRouterStrategy,
  createLocalKeyWrapper,
  type JudgeRequest,
  jevStateOf,
  routeChain,
  withJudgeFallback,
} from "../src";
import { type Fixture, SECRET, setup } from "./fixtures";

const PRIMARY = "openai/gpt-6-luna-decisions";
const JEV = "typesafe-ai/jev";
const VISION = "typesafe-ai/jev-1.14.0";
const LANGUAGE = "openai/gpt-6-luna";
const KEY = "gateway_fake_secret_1234";
const HOST = "https://ai-gateway.vercel.sh";
const CATALOG = [
  { id: PRIMARY, name: "GPT-6 Luna Decisions", type: "evaluation", modalities: { input: ["text"] } },
  { id: JEV, type: "evaluation" },
  { id: VISION, type: "evaluation", modalities: { input: ["text", "image"] } },
  { id: LANGUAGE, type: "language", modalities: { input: ["text", "image"] } },
  { id: false, type: "evaluation" },
];
const TEXT_HEADERS = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const TEXT_FIELDS = ["model", "providerOptions", "questions", "state"];

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function fakeGateway() {
  const fake = {
    reads: 0,
    posts: [] as { model: string; state: unknown; questions: object; providerOptions: { gateway: object } }[],
    listStatus: 200,
    status: 200 as number | "timeout",
    answerOverrides: {} as Record<string, unknown>,
    noConfidence: false,
    served: undefined as string | undefined,
    servedHeader: undefined as string | undefined,
    servedBody: undefined as string | undefined,
    reportsModel: true,
  };
  const handle = async (url: string, init?: BunFetchRequestInit) => {
    const headers = new Headers(init?.headers);
    expect(init?.verbose).toBe(false);
    if (url === `${HOST}/v1/models`) {
      fake.reads++;
      expect([...headers]).toEqual([]);
      return Response.json({ data: CATALOG }, { status: fake.listStatus });
    }

    expect(url).toBe(`${HOST}/typesafe/v1/systemone`);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    // Identify the request by its questions, then inspect exact field and header sets.
    const body = JSON.parse(String(init?.body));
    const questions = Object.entries(body.questions ?? {}) as [
      string,
      { type: string; criteria?: Record<string, string> | string[] },
    ][];
    const vision = questions.some(([, question]) => question.type === "box");
    expect(Object.fromEntries(headers)).toEqual(
      vision ? { ...TEXT_HEADERS, "typesafe-danger-zone-images": "true" } : TEXT_HEADERS,
    );
    expect(Object.keys(body).sort()).toEqual(vision ? ["assets", ...TEXT_FIELDS] : TEXT_FIELDS);
    expect(Object.keys(body.providerOptions)).toEqual(["gateway"]);
    expect(Object.keys(body.providerOptions.gateway).sort()).toEqual(
      Array.isArray(body.providerOptions.gateway.models) ? ["models", "only"] : ["only"],
    );
    fake.posts.push(body);
    if (fake.status === "timeout") throw new DOMException("Test timeout", "TimeoutError");
    // A provider might mention billing during an outage without having rejected the key for credit.
    if (fake.status !== 200)
      return Response.json(
        {
          error: {
            message: fake.status >= 500 || fake.status === 429 ? "Billing service temporarily unavailable" : "Refused",
          },
        },
        { status: fake.status },
      );
    return Response.json(
      {
        ...(fake.servedBody ? { model: fake.servedBody } : {}),
        answers: Object.fromEntries(
          questions.map(([id, q]) => [
            id,
            fake.answerOverrides[id] ??
              (q.type === "noul"
                ? { noul: 0.91 }
                : q.type === "box"
                  ? { box: { top: 0.1, left: 0.2, bottom: 0.3, right: 0.4 }, confidence: 0.9 }
                  : q.type === "score"
                    ? { score: 0.5, confidence: 0.9, probabilities: { "0": 0.5, "1": 0.5 } }
                    : {
                        choice: Object.keys(q.criteria ?? {})[0],
                        confidence: fake.noConfidence ? 0 : 0.9,
                        probabilities: { [Object.keys(q.criteria ?? {})[0] ?? ""]: 0.9 },
                      }),
          ]),
        ),
        usage: { input_tokens: 30, output_tokens: 2 },
        provider_metadata: {
          gateway: {
            ...(fake.reportsModel ? { routing: { canonicalSlug: fake.served ?? body.model } } : {}),
            cost: "0.000010",
          },
        },
      },
      fake.servedHeader ? { headers: { "x-ai-gateway-decision-fallback-final-model": fake.servedHeader } } : {},
    );
  };
  return Object.assign(fake, { fetch: handle as unknown as typeof fetch });
}

function makeKey(f: Fixture, fetch: typeof globalThis.fetch, now?: () => number) {
  const keyWrapper = createLocalKeyWrapper(SECRET);
  return createJevKey({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch, now });
}

const routingInput = (f: Fixture) => ({
  orgId: f.org.id,
  channel: { id: f.general.id, name: "general", topic: "" },
  message: { id: "message", author: "Example", body: "Who can help?" },
  candidates: [{ agentId: f.agent.id, handle: "helper", name: "Helper", role: "Help", about: "" }],
  thread: [],
});

test("every gateway request uses a decision-only chain and excludes reporting and reasoning", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  const settings = { model: PRIMARY, fallbacks: [VISION, JEV] };

  const view = await key.save(KEY, f.owner.id, undefined, settings);
  expect(view).toEqual({ source: "settings", via: "vercel", gateway: settings, hint: "1234", state: "ok" });
  expect(await key.check()).toEqual(view);
  const [sealed] = await f.db.select().from(schema.instanceSecrets);
  expect(JSON.stringify(sealed)).not.toContain(KEY);
  expect(JSON.stringify(sealed)).not.toContain(PRIMARY);
  expect(await makeKey(f, gateway.fetch).view()).toEqual(view);

  await callJev(key, {
    body: {
      model: "jev-latest",
      state: "ok",
      questions: { ok: { type: "noul" } },
      user: "private",
      reasoning_effort: "medium",
      providerOptions: { gateway: { user: "private", tags: ["private"] } },
    },
    headers: { "AI-Reporting-User": "private", "ai-reporting-tags": "private", "x-vercel-ai-gateway-user": "private" },
    timeoutMs: 2000,
    fetch: gateway.fetch,
  });

  const judge = createJevJudge({ key, gateway: f.gateway, fetch: gateway.fetch });
  const question = {
    orgId: f.org.id,
    kind: "gateway_test",
    state: { note: "example" },
    questions: { result: { type: "choice", instructions: "Pick one", criteria: { yes: "Yes", no: "No" } } },
  } satisfies JudgeRequest;
  gateway.noConfidence = true;
  await expect(judge.ask({ ...question, calibrated: true })).rejects.toMatchObject({ code: "jev_model_refused" });
  expect(await judge.ask(question)).toMatchObject({ result: { choice: "yes" } });
  gateway.noConfidence = false;
  gateway.served = LANGUAGE;
  await expect(judge.ask({ ...question, calibrated: true })).rejects.toMatchObject({ code: "jev_model_refused" });
  gateway.served = undefined;

  const result = await judge.ask({
    ...question,
    state: { image: "screen" },
    questions: { box: { type: "box", instructions: "Find the button" } },
    images: { screen: { data: "ZmFrZQ==", format: "png" } },
  });
  expect(result.box?.box).toEqual({ top: 0.1, left: 0.2, bottom: 0.3, right: 0.4 });
  const recordUsage = (usage: unknown) => {
    routerUsage.push(usage);
    return Promise.resolve();
  };
  const routerUsage: unknown[] = [];
  const strategy = createJevRouterStrategy({ key, fetch: gateway.fetch, recordUsage });
  gateway.served = JEV;
  const scored = await strategy.decide(routingInput(f));
  expect(scored.needsAgent).toBe(0.91);
  expect(routerUsage).toMatchObject([{ model: JEV, provider: "vercel", costNanoUsd: 10_000 }]);
  expect(gateway.posts).toHaveLength(8);
  const routing = { only: ["openai", "typesafe-ai"], models: [VISION, JEV] };
  for (const [index, request] of gateway.posts.entries()) {
    if (index === 6) {
      expect(request).toMatchObject({
        model: VISION,
        assets: { screen: { data_base64: "ZmFrZQ==", format: "png" } },
      });
      expect(request.providerOptions.gateway).toEqual({ only: ["typesafe-ai"] });
    } else {
      expect(request.model).toBe(PRIMARY);
      expect(request.providerOptions.gateway).toEqual(routing);
    }
  }
  expect(gateway.reads).toBe(1);
});

test("catalog filters language models, coalesces callers and keeps the last good list if a refresh fails", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  let now = 0;
  const key = makeKey(f, gateway.fetch, () => now);
  gateway.listStatus = 503;
  await expect(key.decisionModels()).rejects.toMatchObject({ code: "jev_models_unavailable" });
  await expect(key.decisionModels()).rejects.toMatchObject({ code: "jev_models_unavailable" });
  expect(gateway.reads).toBe(1);

  now += 60_000;
  gateway.listStatus = 200;
  const lists = await Promise.all([key.decisionModels(), key.decisionModels()]);
  for (const models of lists) expect(models.map((m) => m.id)).toEqual([PRIMARY, JEV, VISION]);
  expect(gateway.reads).toBe(2);
  await expect(key.save(KEY, f.owner.id, undefined, { model: PRIMARY, fallbacks: [LANGUAGE] })).rejects.toMatchObject({
    code: "jev_model_invalid",
  });
  await expect(key.save(KEY, f.owner.id, undefined, { model: PRIMARY, fallbacks: [PRIMARY] })).rejects.toMatchObject({
    code: "jev_model_invalid",
  });
  expect(gateway.posts).toEqual([]);

  now += 60 * 60_000;
  gateway.listStatus = 503;
  expect(await key.decisionModels()).toEqual(lists[0]);
  expect(gateway.reads).toBe(3);
});

test("gateway model refusals and invalid keys leave the previous settings in place", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  const settings = { model: PRIMARY, fallbacks: [] };
  gateway.status = 400;
  await expect(key.save(KEY, f.owner.id, undefined, settings)).rejects.toMatchObject({ code: "jev_model_refused" });
  gateway.status = 401;
  await expect(key.save(KEY, f.owner.id, undefined, settings)).rejects.toMatchObject({
    code: "jev_gateway_key_invalid",
  });
  expect((await key.view()).state).toBe("off");

  gateway.status = 200;
  await key.save(KEY, f.owner.id, undefined, settings);
  const edited = await key.save(undefined, f.owner.id, undefined, { model: JEV, fallbacks: [PRIMARY] });
  expect(edited.gateway).toEqual({ model: JEV, fallbacks: [PRIMARY] });
  expect(edited.hint).toBe("1234");

  gateway.status = 402;
  expect((await key.check()).state).toBe("no_credit");
  expect(await key.key()).toBeNull();
  gateway.status = 503;
  await expect(key.check()).rejects.toMatchObject({ code: "jev_gateway_check_unavailable" });
  expect((await key.view()).state).toBe("no_credit");
  expect(await key.key()).toBeNull();
  gateway.status = 200;
  expect((await key.check()).state).toBe("ok");
  expect(gateway.posts[0]?.providerOptions.gateway).toEqual({ only: ["openai"] });
});

test("a cold catalog warms off the routing path and the next step decides immediately", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const saved = makeKey(f, gateway.fetch);
  await saved.save(KEY, f.owner.id, undefined, { model: PRIMARY, fallbacks: [] });

  const list = Promise.withResolvers<Response>();
  let loads = 0;
  const fetchCold = ((url: string, options?: BunFetchRequestInit) => {
    if (url.endsWith("/v1/models")) {
      loads++;
      return list.promise;
    }
    return gateway.fetch(url, options);
  }) as unknown as typeof fetch;
  const key = makeKey(f, fetchCold);
  await key.ready();
  const jev = createJevRouterStrategy({ key, fetch: fetchCold, recordUsage: async () => {} });
  const chain = routeChain([jev, { name: "next", decide: async () => ({ agents: [] }) }]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      chain.decide(routingInput(f)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("routing waited for the catalog")), 250);
      }),
    ]);
    expect(result.strategy).toBe("next");
    expect(loads).toBe(1);
    expect(gateway.posts).toHaveLength(1);
  } finally {
    clearTimeout(timer);
    list.resolve(Response.json({ data: CATALOG }));
  }
  await key.decisionModels();
  expect((await chain.decide(routingInput(f))).strategy).toBe("jev");
});

test("an inconclusive gateway probe preserves the working key and models", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  const original = await key.save(KEY, f.owner.id, undefined, { model: PRIMARY, fallbacks: [] });
  const originalRows = await f.db.select().from(schema.instanceSecrets);
  for (const status of ["timeout", 408, 429, 503] as const) {
    gateway.status = status;
    await expect(
      key.save(undefined, f.owner.id, undefined, { model: JEV, fallbacks: [PRIMARY] }),
    ).rejects.toMatchObject({
      code: "jev_gateway_check_unavailable",
    });
    expect(await key.view()).toEqual(original);
    expect(await f.db.select().from(schema.instanceSecrets)).toEqual(originalRows);
    expect(key.usable()).toBe(true);
  }
  gateway.status = 402;
  expect((await key.save(undefined, f.owner.id, undefined, { model: JEV, fallbacks: [] })).state).toBe("no_credit");
});

test("a malformed 200 lets the next router step decide and is absent for each judgment type", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  await key.save(KEY, f.owner.id, undefined, { model: VISION, fallbacks: [] });
  const jev = createJevRouterStrategy({ key, fetch: gateway.fetch, recordUsage: async () => {} });
  const chain = routeChain([jev, { name: "next", decide: async () => ({ agents: [] }) }]);
  gateway.answerOverrides = { needs_agent: {} };
  expect(await chain.decide(routingInput(f))).toMatchObject({ strategy: "next" });

  const judge = createJevJudge({ key, gateway: f.gateway, fetch: gateway.fetch });
  const questions = [
    { type: "noul", instructions: "", criteria: { true: "Yes", false: "No" } },
    { type: "choice", instructions: "", criteria: { yes: "Yes", no: "No" } },
    { type: "score", instructions: "", criteria: ["Low", "High"] },
    { type: "box", instructions: "" },
  ] satisfies JudgeRequest["questions"][string][];
  const malformed = [
    { noul: "0.91" },
    { choice: "unknown", probabilities: { yes: 0.9 } },
    { score: 9, probabilities: { "0": 0.5, "1": 0.5 } },
    { box: { top: 0.8, left: 0.2, bottom: 0.3, right: 0.4 } },
  ];
  for (const [index, question] of questions.entries()) {
    const request: JudgeRequest = {
      orgId: f.org.id,
      kind: "typed",
      state: { image: "screen" },
      questions: { result: question },
      ...(question.type === "box" ? { images: { screen: { data: "ZmFrZQ==", format: "png" } } } : {}),
    };
    gateway.answerOverrides = {};
    // An accepted answer resets the consecutive-outage counter.
    expect(await judge.ask(request)).toHaveProperty("result");
    gateway.answerOverrides = { result: malformed[index] };
    await expect(judge.ask(request)).rejects.toThrow("Vercel AI Gateway returned invalid decision answers");
  }
});

test("Bun's wire headers are exact and its verbose mode cannot log gateway requests", async () => {
  const requests: Record<string, string>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/logging-control") return new Response("ok");
      requests.push(Object.fromEntries(request.headers));
      if (path === "/v1/models") return Response.json({ data: CATALOG });
      if (path === "/typesafe/v1/systemone") {
        const body = await request.json();
        expect(body).toEqual({
          model: PRIMARY,
          questions: { ok: { type: "noul" } },
          state: "ok",
          providerOptions: { gateway: { only: ["openai"] } },
        });
        return Response.json({ model: PRIMARY, answers: { ok: { noul: 1 } } });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const script = `
      import { callJev } from "./src/jev-key";
      import { createJevDecisionCatalog, VERCEL_DECISIONS_URL } from "./src/jev-vercel";
      const origin = ${JSON.stringify(server.url.origin)};
      const apiKey = ${JSON.stringify(KEY)};
      const model = ${JSON.stringify(PRIMARY)};
      const redirectToFixture = (url, options) => {
        if (new URL(url).origin !== VERCEL_DECISIONS_URL) throw new Error("unexpected gateway origin");
        return fetch(origin + new URL(url).pathname, options);
      };
      // Control proves that verbose logging was actually enabled in this process.
      await (await fetch(origin + "/logging-control")).text();
      const decisionModels = createJevDecisionCatalog(redirectToFixture, Date.now);
      await decisionModels();
      await callJev("unused", {
        body: { model, state: "ok", questions: { ok: { type: "noul" } } },
        timeoutMs: 2000, fetch: redirectToFixture,
      }, Promise.resolve({
        via: "vercel", apiKey, gateway: { model, fallbacks: [] }, decisionModels, identity: "fixture",
      }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, BUN_CONFIG_VERBOSE_FETCH: "curl", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const logs = stdout + stderr;
    expect(code).toBe(0);
    expect(logs).toContain("/logging-control");
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain("/v1/models");
    expect(logs).not.toContain("/typesafe/v1/systemone");
    const runtime = {
      accept: "*/*",
      "accept-encoding": "gzip, deflate, br, zstd",
      connection: "keep-alive",
      host: server.url.host,
      "user-agent": `Bun/${Bun.version}`,
    };
    expect(requests).toEqual([
      runtime,
      { ...runtime, ...TEXT_HEADERS, "content-length": expect.stringMatching(/^\d+$/) },
    ]);
  } finally {
    server.stop(true);
  }
});

test("routing falls through on empty or incomplete probabilities and accepts zero", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  await key.save(KEY, f.owner.id, undefined, { model: JEV, fallbacks: [] });
  const jev = createJevRouterStrategy({ key, fetch: gateway.fetch, recordUsage: async () => {} });
  const chain = routeChain([jev, { name: "next", decide: async () => ({ agents: [] }) }]);

  gateway.answerOverrides = { social: { choice: "none", confidence: 0.9, probabilities: {} } };
  expect((await chain.decide(routingInput(f))).strategy).toBe("next");
  // The other probability belongs to a real choice, but the selected choice must also have a value.
  const input = routingInput(f);
  input.candidates.push({ agentId: "another", handle: "other", name: "Other", role: "Help", about: "" });
  gateway.answerOverrides = {
    best_agent: { choice: "helper", confidence: 0.9, probabilities: { other: 1 } },
  };
  expect((await chain.decide(input)).strategy).toBe("next");

  gateway.answerOverrides = {
    best_agent: { choice: "helper", confidence: 0.9, probabilities: { helper: 0, other: 1 } },
  };
  expect((await chain.decide(input)).strategy).toBe("jev");

  const judge = createJevJudge({ key, gateway: f.gateway, fetch: gateway.fetch });
  const request = {
    orgId: f.org.id,
    kind: "typed",
    state: {},
    questions: { result: { type: "score", instructions: "", criteria: ["None", "Some", "All"] } },
  } satisfies JudgeRequest;
  gateway.answerOverrides = { result: { score: 0.5, probabilities: {} } };
  await expect(judge.ask(request)).rejects.toThrow("invalid decision answers");
  gateway.answerOverrides = { result: { score: 0.5, probabilities: { "0": 0.5, "1": 0.5, "2": 0 } } };
  expect((await judge.ask(request)).result).toMatchObject({ score: 0.5, probabilities: { "2": 0 } });
});

test("a model outside the eligible chain is refused even for an uncalibrated or vision judgment", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  await key.save(KEY, f.owner.id, undefined, { model: JEV, fallbacks: [PRIMARY, VISION] });

  const judge = createJevJudge({ key, gateway: f.gateway, fetch: gateway.fetch });
  const request = {
    orgId: f.org.id,
    kind: "typed",
    state: {},
    questions: { result: { type: "noul", instructions: "", criteria: { true: "Yes", false: "No" } } },
  } satisfies JudgeRequest;
  gateway.served = LANGUAGE;
  await expect(judge.ask(request)).rejects.toMatchObject({ code: "jev_model_refused" });
  gateway.served = undefined;
  gateway.servedHeader = JEV;
  gateway.servedBody = LANGUAGE;
  await expect(judge.ask(request)).rejects.toMatchObject({ code: "jev_model_refused" });
  gateway.servedBody = undefined;
  gateway.servedHeader = undefined;

  const vision = {
    ...request,
    state: { image: "screen" },
    questions: { result: { type: "box", instructions: "" } },
    images: { screen: { data: "ZmFrZQ==", format: "png" } },
  } satisfies JudgeRequest;
  gateway.served = PRIMARY;
  await expect(judge.ask(vision)).rejects.toMatchObject({ code: "jev_model_refused" });
  gateway.served = VISION;
  expect((await judge.ask(vision)).result?.box).toEqual({ top: 0.1, left: 0.2, bottom: 0.3, right: 0.4 });
});

test("only explicit credit and authentication errors change the gateway key's health", () => {
  expect(
    jevStateOf(400, { error_type: "validation_error", message: "Question asks about billing" }, "vercel"),
  ).toBeNull();
  expect(jevStateOf(403, { error: { type: "model_not_allowed", message: "Model restricted" } }, "vercel")).toBeNull();
  expect(jevStateOf(403, { error: { message: "Forbidden" } }, "vercel")).toBeNull();
  expect(jevStateOf(403, { error_type: "authentication_error", message: "Authentication failed" }, "vercel")).toBe(
    "invalid",
  );
  expect(jevStateOf(403, { error: { type: "invalid_api_key" } }, "vercel")).toBe("invalid");
  expect(jevStateOf(401, undefined, "vercel")).toBe("invalid");
  expect(jevStateOf(402, undefined, "vercel")).toBe("no_credit");
  expect(jevStateOf(403, { error: { type: "quota_for_entity_exceeded" } }, "vercel")).toBe("no_credit");
  expect(jevStateOf(400, { error_type: "insufficient_credits" }, "vercel")).toBe("no_credit");
  expect(jevStateOf(429, { error: { type: "quota_for_entity_exceeded" } }, "vercel")).toBe("rate_limited");
  expect(jevStateOf(503, { error: { type: "authentication_error" } }, "vercel")).toBe("down");
});

test("answers without a reported decision model fall through for the router and the judge", async () => {
  const f = await setup();
  fixture = f;
  const gateway = fakeGateway();
  const key = makeKey(f, gateway.fetch);
  await key.save(KEY, f.owner.id, undefined, { model: JEV, fallbacks: [] });

  const router = createJevRouterStrategy({ key, fetch: gateway.fetch, recordUsage: async () => {} });
  const chain = routeChain([router, { name: "next", decide: async () => ({ agents: [] }) }]);
  const judge = createJevJudge({ key, gateway: f.gateway, fetch: gateway.fetch });
  const guarded = withJudgeFallback(judge, { name: "next", ask: async () => ({ result: { noul: 0.2 } }) });
  const request = {
    orgId: f.org.id,
    kind: "attribution",
    state: {},
    questions: { result: { type: "noul", instructions: "", criteria: { true: "Yes", false: "No" } } },
  } satisfies JudgeRequest;

  gateway.reportsModel = false;
  const routed = await chain.decide(routingInput(f));
  const judgment = await guarded.ask(request);
  expect([routed.strategy, judgment.result?.noul]).toEqual(["next", 0.2]);

  gateway.servedBody = JEV;
  expect((await chain.decide(routingInput(f))).strategy).toBe("jev");
  expect(await guarded.ask(request)).toEqual({ result: { noul: 0.91 } });
});
