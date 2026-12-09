import { afterEach, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import {
  callJev,
  createJevJudge,
  createJevKey,
  createJevRouterStrategy,
  createLocalKeyWrapper,
  type JudgeRequest,
} from "../src";
import { type Fixture, SECRET, setup } from "./fixtures";

const PRIMARY = "openai/gpt-6-luna-decisions";
const JEV = "typesafe-ai/jev";
const VISION = "typesafe-ai/jev-1.14.0";
const LANGUAGE = "openai/gpt-6-luna";
const KEY = "gateway_fake_secret_1234";
const HOST = "https://ai-gateway.vercel.sh";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function fakeGateway() {
  const data = [
    { id: PRIMARY, name: "GPT-6 Luna Decisions", type: "evaluation", modalities: { input: ["text"] } },
    { id: JEV, type: "evaluation" },
    { id: VISION, type: "evaluation", modalities: { input: ["text", "image"] } },
    { id: LANGUAGE, type: "language", modalities: { input: ["text", "image"] } },
    { id: false, type: "evaluation" },
  ];
  const fake = {
    reads: 0,
    posts: [] as { model: string; state: unknown; questions: object; providerOptions: { gateway: object } }[],
    listStatus: 200,
    status: 200,
    noConfidence: false,
    served: undefined as string | undefined,
  };
  const handle = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (url === `${HOST}/v1/models`) {
      fake.reads++;
      expect([...headers]).toEqual([]);
      return Response.json({ data }, { status: fake.listStatus });
    }

    expect(url).toBe(`${HOST}/typesafe/v1/systemone`);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    // Every outgoing request is checked here, including the probes, vision, router and judge.
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    for (const [header] of headers) {
      expect(["authorization", "content-type", "typesafe-danger-zone-images"]).toContain(header);
    }
    const body = JSON.parse(String(init?.body));
    for (const field of Object.keys(body)) {
      expect(["model", "state", "questions", "assets", "providerOptions"]).toContain(field);
    }
    expect(Object.keys(body.providerOptions)).toEqual(["gateway"]);
    for (const field of Object.keys(body.providerOptions.gateway)) expect(["only", "models"]).toContain(field);
    fake.posts.push(body);
    if (fake.status !== 200) return Response.json({ error: { type: "fake_failure" } }, { status: fake.status });
    const questions = Object.entries(body.questions ?? {}) as [string, { type: string }][];
    return Response.json({
      answers: Object.fromEntries(
        questions.map(([id, q]) => [
          id,
          q.type === "noul"
            ? { noul: 0.91 }
            : q.type === "box"
              ? { box: { top: 0.1, left: 0.2, bottom: 0.3, right: 0.4 }, confidence: 0.9 }
              : {
                  choice: "yes",
                  confidence: fake.noConfidence ? 0 : 0.9,
                  probabilities: fake.noConfidence ? {} : { yes: 0.9 },
                },
        ]),
      ),
      usage: { input_tokens: 30, output_tokens: 2 },
      provider_metadata: { gateway: { routing: { canonicalSlug: fake.served ?? body.model }, cost: "0.000010" } },
    });
  };
  return Object.assign(fake, { fetch: handle as unknown as typeof fetch });
}

function makeKey(f: Fixture, fetch: typeof globalThis.fetch, now?: () => number) {
  const keyWrapper = createLocalKeyWrapper(SECRET);
  return createJevKey({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch, now });
}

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
  const scored = await strategy.decide({
    orgId: f.org.id,
    channel: { id: f.general.id, name: "general", topic: "" },
    message: { id: "message", author: "Example", body: "Who can help?" },
    candidates: [{ agentId: f.agent.id, handle: "helper", name: "Helper", role: "Help", about: "" }],
    thread: [],
  });
  expect(scored.needsAgent).toBe(0.91);
  expect(routerUsage).toMatchObject([{ model: JEV, provider: "vercel", costNanoUsd: 10_000 }]);
  expect(gateway.posts).toHaveLength(8);
  expect(gateway.posts[0]).toMatchObject({
    model: PRIMARY,
    providerOptions: { gateway: { only: ["openai", "typesafe-ai"], models: [VISION, JEV] } },
  });
  expect(gateway.posts.at(-2)).toMatchObject({
    model: VISION,
    assets: { screen: { data_base64: "ZmFrZQ==", format: "png" } },
    providerOptions: { gateway: { only: ["typesafe-ai"] } },
  });
  expect(gateway.posts.at(-2)?.providerOptions.gateway).not.toHaveProperty("models");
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
  expect(gateway.posts[0]?.providerOptions.gateway).toEqual({ only: ["openai"] });
});
