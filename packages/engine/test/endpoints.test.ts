import { afterEach, describe, expect, test } from "bun:test";
import { noPlatformCredentials } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  agentOutputTokens,
  contextWindowOf,
  createCustomProvider,
  customModelId,
  DEFAULT_CONTEXT_WINDOW,
  MODEL_CATALOG,
  ProviderError,
  systemText,
  textOf,
} from "@agenteschat/providers";
import {
  agentAiState,
  allowsPrivateEndpoints,
  assessThread,
  BudgetExceededError,
  checkCredential,
  checkEndpoint,
  consolidateOrg,
  createAgent,
  createCredential,
  createModelGateway,
  createTalker,
  type EndpointModel,
  endpointAddress,
  endpointPricesFromUsd,
  ensureThreadSummary,
  insertMessage,
  learnRun,
  listCredentials,
  listEndpoint,
  makeDefaultCredential,
  modelInfoFor,
  nameWork,
  openDm,
  pickerModels,
  reflectThread,
  resolveSummaryModel,
  rotateCredential,
  smallModelFor,
  summaryModelStatus,
  updateAgent,
  updateEndpointModels,
  updateOrgSettings,
} from "../src";
import { HOW_TO_WORD } from "../src/context/items";
import { addRunStep } from "../src/runs";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  // Each test sets up its own; a later one that sets up none never closes this one again.
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** DNS as a test sees it: `gw.example` is public, `inside.example` resolves to a private address. */
const resolveHost = async (host: string) =>
  host === "inside.example" ? ["10.0.0.7"] : host === "meta.example" ? ["169.254.169.254"] : ["93.184.216.34"];
const cloud = { allowPrivate: false, resolveHost };
const selfHost = { allowPrivate: true, resolveHost };

const addEndpoint = (
  fx: Fixture,
  models: EndpointModel[] = [{ id: "llama-4", prices: endpointPricesFromUsd({ input: 1, output: 2 }) }],
) =>
  createCredential(
    fx.db,
    fx.keyWrapper,
    fx.owner.id,
    fx.org.id,
    {
      provider: "custom",
      label: "OpenGateway",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1/chat/completions/", models },
    },
    { net: cloud },
  );

describe("an endpoint model's context window", () => {
  test("typed, else the catalog model's its id names, else the default; what runs and output caps read", async () => {
    f = await setup();
    const saved = await addEndpoint(f, [
      { id: "cc/claude-opus-5-5" },
      { id: "qwen3-32b", contextWindow: 32_768 },
      { id: "llama-4" },
    ]);
    await expect(addEndpoint(f, [{ id: "m", contextWindow: 100 }])).rejects.toThrow("context window");
    const opus = customModelId(saved.id, "cc/claude-opus-5-5");
    const qwen = customModelId(saved.id, "qwen3-32b");
    const llama = customModelId(saved.id, "llama-4");
    expect((await modelInfoFor(f.db, opus, f.org.id))?.contextWindow).toBe(1_000_000);
    expect((await modelInfoFor(f.db, qwen, f.org.id))?.contextWindow).toBe(32_768);
    expect((await modelInfoFor(f.db, llama, f.org.id))?.contextWindow).toBeUndefined();
    // What a run's budget and an agent's output cap read once the models are loaded.
    expect(contextWindowOf(opus)).toBe(1_000_000);
    expect(contextWindowOf(llama)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(agentOutputTokens(opus)).toBe(64_000);
    expect(agentOutputTokens(qwen)).toBe(8_192);
  });
});

describe("the address", () => {
  test("the Cloud refuses http, internal names, private and metadata addresses; self-host allows them", async () => {
    for (const raw of [
      "http://gw.example/v1",
      "https://localhost:11434/v1",
      "https://inside.example/v1",
      "https://meta.example/v1",
      "https://10.1.2.3/v1",
    ]) {
      await expect(endpointAddress(raw, "openai", cloud)).rejects.toThrow();
    }
    expect(await endpointAddress("http://localhost:11434/v1/", "openai", selfHost)).toBe("http://localhost:11434/v1");
    await expect(endpointAddress("ftp://x.example", "openai", selfHost)).rejects.toThrow();
    await expect(endpointAddress("https://u:p@gw.example/v1", "openai", selfHost)).rejects.toThrow();
  });

  test("the path the SDK adds is left out", async () => {
    expect(await endpointAddress("https://gw.example/v1/chat/completions?x=1", "openai", cloud)).toBe(
      "https://gw.example/v1",
    );
    expect(await endpointAddress("https://gw.example/anthropic/v1/messages", "anthropic", cloud)).toBe(
      "https://gw.example/anthropic",
    );
  });

  test("private addresses: on by default, off on agentes.chat Cloud, the flag wins", () => {
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com" })).toBe(true);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://app.agentes.chat" })).toBe(false);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com", ALLOW_SIGNUP: true })).toBe(false);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com", MODEL_ENDPOINTS_PRIVATE: false })).toBe(
      false,
    );
  });
});

describe("the credential", () => {
  test("admins only; the endpoint is required, its models checked, the key sealed and never shown", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member");
    const input = {
      provider: "custom" as const,
      label: "GW",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai" as const, baseURL: "https://gw.example/v1", models: [{ id: "m" }] },
    };
    await expect(createCredential(f.db, f.keyWrapper, member.id, f.org.id, input, { net: cloud })).rejects.toThrow();
    await expect(
      createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, { ...input, endpoint: undefined }, { net: cloud }),
    ).rejects.toThrow("endpoint");
    await expect(
      createCredential(
        f.db,
        f.keyWrapper,
        f.owner.id,
        f.org.id,
        { ...input, endpoint: { ...input.endpoint, models: [] } },
        { net: cloud },
      ),
    ).rejects.toThrow("at least one model");
    const saved = await addEndpoint(f);
    expect(saved.endpoint).toEqual({
      style: "openai",
      baseURL: "https://gw.example/v1",
      models: [{ id: "llama-4", prices: { input: 1000, output: 2000, cacheRead: 1000, cacheWrite: 1000 } }],
    });
    expect(JSON.stringify(await listCredentials(f.db, f.owner.id, f.org.id))).not.toContain("gw-key-1234567");
    const [row] = await f.db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.id, saved.id));
    expect(row?.secretCiphertext).not.toContain("gw-key");
  });

  test("a key-less server (a local Ollama) is saved with no key hint", async () => {
    f = await setup();
    const saved = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Ollama",
        apiKey: "",
        endpoint: { style: "openai", baseURL: "http://localhost:11434/v1", models: [{ id: "qwen3:8b" }] },
      },
      { net: selfHost },
    );
    expect(saved.keyHint).toBe("");
  });

  test("the list before saving: the models, or why there are none", async () => {
    f = await setup();
    const ok = (async () =>
      new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }))) as unknown as typeof fetch;
    expect(
      await listEndpoint(
        f.db,
        f.owner.id,
        f.org.id,
        { style: "openai", baseURL: "https://gw.example/v1", apiKey: "k" },
        { ...cloud, fetch: ok },
      ),
    ).toEqual({ baseURL: "https://gw.example/v1", models: [{ id: "a" }, { id: "b" }] });
    const down = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    const r = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { style: "openai", baseURL: "https://gw.example/v1" },
      { ...cloud, fetch: down },
    );
    expect(r.models).toEqual([]);
    expect(r.error).toContain("404");
    await expect(
      listEndpoint(f.db, f.owner.id, f.org.id, { style: "openai", baseURL: "https://inside.example/v1" }, cloud),
    ).rejects.toThrow("internal network");
  });
});

describe("calls", () => {
  test("a manually set 8K context window caps the actual model request when the provider lists no output limit", async () => {
    f = await setup();
    const key = await addEndpoint(f, [{ id: "small", contextWindow: 8192 }]);
    const model = customModelId(key.id, "small");
    const agent = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: key.id });
    await f.gateway.stream({
      orgId: f.org.id,
      agentId: agent.id,
      system: "Reply to the user.",
      messages: [{ role: "user", content: "An input still fits." }],
      maxTokens: 16_000,
      onDelta() {},
    });
    expect(agentOutputTokens(model)).toBe(2048);
    expect(f.provider.calls.at(-1)?.request.maxTokens).toBe(2048);
  });

  test("an endpoint key alone repairs an Automatic agent; explicit models are preserved", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "first" }, { id: "chosen" }]);
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    const connected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: cred.id });
    expect(connected.model).toBe(customModelId(cred.id, "first"));
    const explicit = customModelId(cred.id, "chosen");
    const selected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: explicit });
    expect(selected.model).toBe(explicit);
    const reconnected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: cred.id });
    expect(reconnected.model).toBe(explicit);
    const automatic = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    expect(automatic.model).toBe(customModelId(cred.id, "first"));
  });

  test("an endpoint key on Automatic pins the model whose test called a tool, not the first one listed", async () => {
    f = await setup({
      reply: (request) =>
        request.model.endsWith(":tools")
          ? { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }
          : { chunks: ["I can't call tools."] },
    });
    const cred = await addEndpoint(f, [{ id: "chat" }, { id: "tools" }]);
    await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    const agent = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto", credentialId: cred.id });
    expect(agent.model).toBe(customModelId(cred.id, "tools"));
  });

  test("new agents with an endpoint key use its model, while catalog keys keep Automatic", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const agent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Endpoint", handle: "endpoint-agent", credentialId: cred.id },
      { model: "auto" },
    );
    expect(agent.model).toBe(customModelId(cred.id, "llama-4"));
    const catalog = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    expect(catalog.model).toBe("auto");
  });

  test("connecting an endpoint on Automatic selects its own model and can answer", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const agent = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: "auto",
      credentialId: cred.id,
    });
    expect(agent.model).toBe(customModelId(cred.id, "llama-4"));
    expect(await agentAiState({ db: f.db, gateway: f.gateway }, agent)).toMatchObject({ state: "ready" });
    await f.gateway.stream({
      orgId: f.org.id,
      agentId: agent.id,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      onDelta() {},
    });
    expect(f.provider.calls.at(-1)?.request.model).toBe(agent.model);
    expect(f.provider.calls.at(-1)?.endpoint).toEqual({ style: "openai", baseURL: "https://gw.example/v1" });
  });

  test("an agent on an endpoint model: its key and address, the admin's prices, tokens and cost recorded", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"], usage: { inputTokens: 1000, outputTokens: 100 } }) });
    const cred = await addEndpoint(f);
    const model = customModelId(cred.id, "llama-4");
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: cred.id });
    const result = await f.gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      onDelta() {},
    });
    const sent = f.provider.calls.at(-1);
    expect(sent?.apiKey).toBe("gw-key-1234567");
    expect(sent?.endpoint).toEqual({ style: "openai", baseURL: "https://gw.example/v1" });
    expect(result.costNanoUsd).toBe(1000 * 1000 + 100 * 2000);
    const [record] = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.agentId, f.agent.id));
    expect(record).toMatchObject({ provider: "custom", model, credentialId: cred.id, orgId: f.org.id });
  });

  test("an unpriced model: cost 0 with its tokens, so a budget never stops it; a priced one is stopped", async () => {
    f = await setup({
      budgetNanoUsd: 1,
      reply: () => ({ chunks: ["ok"], usage: { inputTokens: 500, outputTokens: 50 } }),
    });
    const cred = await addEndpoint(f, [
      { id: "free-model" },
      { id: "paid", prices: endpointPricesFromUsd({ input: 5, output: 5 }) },
    ]);
    const run = (model: string) =>
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: cred.id }).then(() =>
        f.gateway.stream({
          orgId: f.org.id,
          agentId: f.agent.id,
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          onDelta() {},
        }),
      );
    const free = await run(customModelId(cred.id, "free-model"));
    expect(free.costNanoUsd).toBe(0);
    const [record] = await f.db.select().from(schema.usageRecords);
    expect(record).toMatchObject({ inputTokens: 500, outputTokens: 50, costNanoUsd: 0 });
    await expect(run(customModelId(cred.id, "paid"))).rejects.toBeInstanceOf(BudgetExceededError);
  });

  test("a model named as the endpoint lists it gets its full id; one it doesn't list says which it has", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "vendor/model-a" }, { id: "model-b" }]);
    const both = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: "vendor/model-a",
      credentialId: cred.id,
    });
    expect(both.model).toBe(customModelId(cred.id, "vendor/model-a"));
    // The model alone, on the agent's endpoint key.
    const alone = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "model-b" });
    expect(alone.model).toBe(customModelId(cred.id, "model-b"));
    expect(alone.credentialId).toBe(cred.id);
    await expect(
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "not-listed", credentialId: cred.id }),
    ).rejects.toThrow("Its models: vendor/model-a, model-b");
  });

  test("a known model picked alone leaves the endpoint key, even when the endpoint lists the same id", async () => {
    f = await setup();
    const openai = Object.entries(MODEL_CATALOG).find(([, m]) => m.provider === "openai")?.[0];
    if (!openai) throw new Error("no OpenAI model in the catalog");
    const cred = await addEndpoint(f, [{ id: openai }]);
    const onEndpoint = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: openai,
      credentialId: cred.id,
    });
    expect(onEndpoint.model).toBe(customModelId(cred.id, openai));
    const moved = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: openai });
    expect([moved.model, moved.credentialId]).toEqual([openai, null]);
  });

  test("a model marked as reading pictures keeps the mark, saved and changed, and its info says so", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "qwen-vl", images: true }, { id: "llama-4" }]);
    expect(cred.endpoint?.models.map((m) => [m.id, m.images])).toEqual([
      ["qwen-vl", true],
      ["llama-4", undefined],
    ]);
    expect((await modelInfoFor(f.db, customModelId(cred.id, "qwen-vl"), f.org.id))?.images).toBe(true);
    expect((await modelInfoFor(f.db, customModelId(cred.id, "llama-4"), f.org.id))?.images).toBeUndefined();
    const next = await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
      { id: "qwen-vl", images: false },
      { id: "llama-4", images: true },
    ]);
    expect(next.models.map((m) => [m.id, m.images])).toEqual([
      ["qwen-vl", false],
      ["llama-4", true],
    ]);
    expect((await modelInfoFor(f.db, customModelId(cred.id, "qwen-vl"), f.org.id))?.images).toBe(false);
    expect((await modelInfoFor(f.db, customModelId(cred.id, "llama-4"), f.org.id))?.images).toBe(true);
  });

  test("another workspace's endpoint model is unknown here", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const model = customModelId(cred.id, "llama-4");
    expect((await modelInfoFor(f.db, model, f.org.id))?.endpoint).toBe("OpenGateway");
    expect(await modelInfoFor(f.db, model, crypto.randomUUID())).toBeUndefined();
    expect(await modelInfoFor(f.db, model)).toBeUndefined();
    expect((await pickerModels(f.db, [f.org.id])).some(([id]) => id === model)).toBe(true);
    expect((await pickerModels(f.db)).some(([id]) => id === model)).toBe(false);
    // Its model only runs on its own endpoint.
    await expect(
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: f.credential.id }),
    ).rejects.toThrow("its own endpoint");
  });
});

describe("the test call", () => {
  test("one per model with a tool: ok, no tools, or failed in the server's words; each kept and recorded", async () => {
    f = await setup({
      reply: (request) =>
        request.model.endsWith(":tools")
          ? { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }
          : request.model.endsWith(":broken")
            ? new ProviderError("provider rejected the request (404): model broken not found", false, 404)
            : { chunks: ["I can't call tools."] },
    });
    const cred = await addEndpoint(f, [{ id: "tools" }, { id: "chat" }, { id: "broken" }]);
    // A key of an endpoint has no cheap catalog model to test it with: its own models' checks are the answer, so it is
    // `unchecked` only while none of them has been tested (a connect flow toasts that, never a tested key).
    expect(await f.gateway.verifyStoredKey(f.org.id, cred.id)).toMatchObject({
      provider: "custom",
      result: { state: "unchecked" },
    });
    const checks = await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    expect(checks).toEqual([
      { model: "tools", check: "ok" },
      { model: "chat", check: "no_tools" },
      { model: "broken", check: "failed", error: "provider rejected the request (404): model broken not found" },
    ]);
    expect(f.provider.calls.find((c) => c.request.model.endsWith(":tools"))?.request.tools?.[0]?.name).toBe(
      "report_status",
    );
    const [saved] = (await listCredentials(f.db, f.owner.id, f.org.id)).filter((c) => c.id === cred.id);
    expect(saved?.endpoint?.models.map((m) => m.check)).toEqual(["ok", "no_tools", "failed"]);
    // Tested: the key answers, so nothing says it couldn't be checked.
    expect(await f.gateway.verifyStoredKey(f.org.id, cred.id)).toMatchObject({ result: { state: "ok" } });
    // The connect flows try a key this way before an agent is pointed at it.
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("ok");
    const rows = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.credentialId, cred.id));
    expect(rows.map((r) => r.kind)).toEqual(["summary", "summary"]);
    // Prices change, the checks stay with their models.
    const next = await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
      { id: "tools", prices: endpointPricesFromUsd({ input: 1, output: 1 }) },
    ]);
    expect(next.models).toEqual([
      { id: "tools", prices: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }, check: "ok" },
    ]);
    const member = await addMember(f.db, f.org.id, "member");
    await expect(checkEndpoint(f.db, f.gateway, member.id, f.org.id, cred.id)).rejects.toThrow();
  });

  test("a new key for an endpoint clears its models' tests: the old key's answers don't vouch for it", async () => {
    f = await setup({ reply: () => ({ chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }) });
    const cred = await addEndpoint(f, [{ id: "tools" }]);
    await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("ok");
    await rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, cred.id, { apiKey: "gw-key-7654321" });
    const [saved] = (await listCredentials(f.db, f.owner.id, f.org.id)).filter((c) => c.id === cred.id);
    expect(saved?.endpoint).toMatchObject({ baseURL: "https://gw.example/v1", models: [{ id: "tools" }] });
    expect(saved?.endpoint?.models[0]?.check).toBeUndefined();
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("unchecked");
  });
});

test("an endpoint-only workspace can route and summarize only after explicit permission and a current structured-output probe", async () => {
  let genuine = false;
  let taskSignal: AbortSignal | undefined;
  f = await setup({
    reply: (request) => {
      if (request.tools?.some((tool) => tool.name === "report_status")) {
        const name = request.model.endsWith(":chat") ? "another_tool" : "report_status";
        return { chunks: [], toolUses: [{ name, input: { ok: true } }] };
      }
      if (request.outputSchema) {
        return {
          chunks: ['{"ok":true}'],
          ...(genuine && !request.model.endsWith(":chat") ? { structuredTool: true as const } : {}),
        };
      }
      taskSignal = request.signal;
      return { chunks: ["The launch is on Friday."] };
    },
  });
  await f.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  const { db, gateway, org, owner } = f;
  const key = await addEndpoint(f, [{ id: "chat" }, { id: "tools" }, { id: "other-tools" }]);
  // A key saved for one agent is the newest key, with no explicit default and a successful agent test.
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  const sources = { channelIds: [f.general.id] };
  const small = () => smallModelFor({ db, gateway }, org.id, {}, sources);
  const model = (name: string) => customModelId(key.id, name);
  const settings = (name: string) =>
    updateOrgSettings(db, owner.id, org.id, { routerModel: model(name), summaryModel: model(name) });
  expect(await small()).toBeNull();
  expect(await summaryModelStatus(f.context, org.id)).toEqual({ reflection: false, reflectionReason: "endpoint" });
  await expect(settings("tools")).rejects.toMatchObject({ code: "endpoint.system_model" });

  const models = [{ id: "chat" }, { id: "tools" }, { id: "other-tools" }];
  await updateEndpointModels(db, owner.id, org.id, key.id, models, true);
  expect(await small()).toBeNull(); // An old successful agent check does not certify this model.
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  expect(await small()).toBeNull(); // Plain JSON is not evidence of the response tool.
  genuine = true;
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  expect(await small()).toBe(model("tools"));
  expect(await resolveSummaryModel(f.context, org.id, sources)).toBe(model("tools"));
  expect(await summaryModelStatus(f.context, org.id)).toEqual({ reflection: true });
  await expect(settings("chat")).rejects.toMatchObject({ code: "endpoint.system_model" });
  await settings("other-tools");
  expect(await small()).toBe(model("other-tools"));

  const root = await insertMessage(db, {
    orgId: org.id,
    channelId: f.general.id,
    author: { type: "person", userId: owner.id },
    body: "When is the launch?",
  });
  expect(await ensureThreadSummary(f.context, org.id, root.id, { force: true })).toMatchObject({
    content: "The launch is on Friday.",
  });
  expect(f.provider.calls.at(-1)).toMatchObject({
    apiKey: "gw-key-1234567",
    request: { model: model("other-tools") },
  });

  expect(taskSignal).toBeInstanceOf(AbortSignal);
  await updateEndpointModels(db, owner.id, org.id, key.id, models, false);
  expect(await small()).toBeNull();
  const n = f.provider.calls.length;
  await expect(
    gateway.complete({
      orgId: org.id,
      kind: "summary",
      model: model("other-tools"),
      system: "",
      maxTokens: 80,
      messages: [{ role: "user", content: "No disclosure after opt-out." }],
    }),
  ).rejects.toThrow("not ready");
  expect(f.provider.calls).toHaveLength(n);
  await updateEndpointModels(db, owner.id, org.id, key.id, models, true);
  await updateEndpointModels(db, owner.id, org.id, key.id, [{ id: "tools" }]);
  expect(await small()).toBeNull();
  await updateEndpointModels(db, owner.id, org.id, key.id, [{ id: "tools" }], true);
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  expect(await small()).toBe(model("tools"));
  expect(await resolveSummaryModel(f.context, org.id, sources)).toBe(model("tools"));
  await rotateCredential(db, f.keyWrapper, owner.id, org.id, key.id, { apiKey: "gw-key-7654321" });
  expect(await small()).toBeNull();
  expect(await summaryModelStatus(f.context, org.id)).toEqual({ reflection: false, reflectionReason: "endpoint" });
});

async function setupAuthorizedEndpoint(models: EndpointModel[]) {
  f = await setup({
    reply: (request) => {
      if (request.tools?.length) return { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] };
      if (systemText(request.system).includes("its work now goes on in the background"))
        return { chunks: ['{"title":"Budget check","say":"I will check the budget."}'], structuredTool: true };
      return request.outputSchema
        ? { chunks: ['{"ok":true}'], structuredTool: true }
        : { chunks: ["The launch is on Friday."] };
    },
  });
  const { db, gateway, owner, org } = f;
  await db.update(schema.providerCredentials).set({ revokedAt: new Date() });
  const key = await addEndpoint(f, models);
  await updateEndpointModels(db, owner.id, org.id, key.id, models, true);
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  return key;
}

test("an authorized workspace endpoint never reads a personal DM in weekly, summary, title or reflection jobs", async () => {
  const key = await setupAuthorizedEndpoint([{ id: "small" }]);
  const { db, gateway, org, owner, context, provider } = f;
  expect(await smallModelFor({ db, gateway }, org.id, {}, { channelIds: [f.general.id] })).toBe(
    customModelId(key.id, "small"),
  );
  const other = await addMember(db, org.id, "member");
  const dm = await openDm(db, owner.id, org.id, { userId: other.id });
  const root = await insertMessage(db, {
    orgId: org.id,
    channelId: dm.id,
    author: { type: "person", userId: owner.id },
    body: "Private opening",
  });
  for (let i = 0; i < 30; i++)
    await insertMessage(db, {
      orgId: org.id,
      channelId: dm.id,
      threadId: root.id,
      author: { type: "person", userId: other.id },
      body: `Private reply ${i}`,
    });
  const callsBefore = provider.calls.length;
  await consolidateOrg(context, org.id, new Date(Date.now() + 1000));
  expect(await ensureThreadSummary(context, org.id, root.id, { force: true })).toBeNull();
  expect(await assessThread(context, { orgId: org.id, threadRootId: root.id })).toBeNull();
  expect(await nameWork(context, { orgId: org.id, rootId: root.id, agentId: f.agent.id, runId: root.id })).toBeNull();
  expect(await reflectThread(context, { orgId: org.id, threadRootId: root.id })).toMatchObject({
    skipped: "private_channel",
  });
  expect(provider.calls).toHaveLength(callsBefore);
});

test("changing the configured model list revokes permission and requires a second save and fresh probes", async () => {
  const original = [{ id: "retained" }, { id: "replaced" }];
  const key = await setupAuthorizedEndpoint(original);
  const { db, gateway, org, owner, provider, keyWrapper } = f;
  const selected = () => smallModelFor({ db, gateway }, org.id, {}, { channelIds: [f.general.id] });
  expect(await selected()).toBe(customModelId(key.id, "retained"));
  const edited = [{ id: "new" }, { id: "retained" }];
  // Omitting permission, as older clients do, cannot carry it over to the new configuration.
  await updateEndpointModels(db, owner.id, org.id, key.id, edited);
  const stored = () =>
    listCredentials(db, owner.id, org.id).then((rows) => rows.find((r) => r.id === key.id)?.endpoint);
  expect((await stored())?.backgroundTasks).toBe(false);
  expect((await stored())?.models.every((m) => m.systemProbe === undefined)).toBe(true);
  const before = provider.calls.length;
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  expect(provider.calls.slice(before).map((c) => c.request.outputSchema)).toEqual([undefined, undefined]);
  expect(await selected()).toBeNull();

  await updateEndpointModels(db, owner.id, org.id, key.id, edited, true);
  expect(await selected()).toBeNull();
  await checkEndpoint(db, gateway, owner.id, org.id, key.id);
  expect(await selected()).toBe(customModelId(key.id, "new"));

  // Reusing the same secret through the add-key path must also clear permission, even if its form sent true.
  const resaved = await createCredential(
    db,
    keyWrapper,
    owner.id,
    org.id,
    {
      provider: "custom",
      label: "OpenGateway",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: original, backgroundTasks: true },
    },
    { net: cloud },
  );
  expect(resaved).toMatchObject({ id: key.id, reused: true, endpoint: { backgroundTasks: false } });
  expect(await selected()).toBeNull();
});

async function conversationRun(channelId: string, body: string) {
  const { db, org, owner, agent } = f;
  const trigger = await insertMessage(db, {
    orgId: org.id,
    channelId,
    author: { type: "person", userId: owner.id },
    body,
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("Expected the conversation run");
  return { run, trigger };
}

test("an authorized endpoint receives zero learning calls for a DM run", async () => {
  await setupAuthorizedEndpoint([{ id: "small" }]);
  const { db, org, owner, agent, context, provider } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const { run } = await conversationRun(dm.id, "A confidential price");
  await addRunStep(db, run, "tool_call", { toolUseId: "tu_private", name: "lookup", input: { title: "Private step" } });
  await addRunStep(db, run, "tool_result", { toolUseId: "tu_private", name: "lookup", content: "Private result" });
  const before = provider.calls.length;
  expect(await learnRun(context, { orgId: org.id, runId: run.id })).toMatchObject({ skipped: "no_model" });
  expect(provider.calls).toHaveLength(before);
});

test("an authorized endpoint receives zero fast-reply calls for a DM snapshot", async () => {
  await setupAuthorizedEndpoint([{ id: "small" }]);
  const { db, org, owner, agent, gateway, context, provider, pubsub } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const { run, trigger } = await conversationRun(dm.id, "A confidential price");
  const [waiting] = await db
    .update(schema.agentRuns)
    .set({ status: "waiting_input" })
    .where(eq(schema.agentRuns.id, run.id))
    .returning();
  if (!waiting) throw new Error("Expected a waiting conversation run");
  const followUp = await insertMessage(db, {
    orgId: org.id,
    channelId: dm.id,
    threadId: trigger.id,
    author: { type: "person", userId: owner.id },
    body: "Is the private price confirmed?",
  });
  const decisions: string[] = [];
  const lookedUp: string[] = [];
  const talker = createTalker({
    db,
    pubsub,
    gateway,
    resolveModel: (id, sources) => {
      lookedUp.push(...(sources?.messageIds ?? []));
      return resolveSummaryModel(context, id, sources);
    },
    onDecision: ({ outcome }) => decisions.push(outcome),
  });
  const before = provider.calls.length;
  await talker.consider({ run: waiting, message: followUp, live: false, waited: null });
  expect(provider.calls).toHaveLength(before);
  expect(lookedUp).toContain(followUp.id);
  expect(decisions).toEqual(["error"]);
});

test("consolidation makes zero endpoint calls for legacy how-tos with DM message or run evidence", async () => {
  await setupAuthorizedEndpoint([{ id: "small" }]);
  const { db, org, agent, owner, context, provider } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const privateSource = await conversationRun(dm.id, "A private workflow");
  const notes = await db
    .insert(schema.contextItems)
    .values([
      {
        orgId: org.id,
        agentId: agent.id,
        kind: "note",
        scopeType: "agent",
        subjectKey: `${HOW_TO_WORD} private workflow`,
        content: "One private workflow",
        relevance: 0.9,
        recurrence: 20,
        channelIds: [f.general.id],
        sourceIds: [privateSource.trigger.id],
      },
      {
        orgId: org.id,
        agentId: agent.id,
        kind: "note",
        scopeType: "agent",
        subjectKey: `${HOW_TO_WORD} contracts archive`,
        content: "A different private workflow",
        relevance: 0.9,
        recurrence: 20,
        evidence: [{ type: "self", ref: privateSource.run.id, at: new Date().toISOString() }],
      },
    ])
    .returning();
  for (const body of ["First reuse", "Second reuse"]) {
    const { run } = await conversationRun(f.general.id, body);
    await db
      .insert(schema.contextUsage)
      .values(notes.map((note) => ({ orgId: org.id, runId: run.id, itemId: note.id })));
  }
  const before = provider.calls.length;
  expect(await consolidateOrg(context, org.id)).toMatchObject({ skills: 0 });
  expect(provider.calls).toHaveLength(before);
});

test("the gateway refuses a workspace endpoint when any source is a DM or unverifiable", async () => {
  const key = await setupAuthorizedEndpoint([{ id: "small" }]);
  const { db, org, context, gateway, owner, agent, provider } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const privateSource = await conversationRun(dm.id, "Private source");
  const publicCopy = await conversationRun(f.general.id, "Copied from private work");
  await db
    .update(schema.messages)
    .set({ agentRunId: privateSource.run.id })
    .where(eq(schema.messages.id, publicCopy.trigger.id));
  const call = {
    orgId: org.id,
    model: customModelId(key.id, "small"),
    kind: "summary" as const,
    system: "Summarize",
    messages: [{ role: "user" as const, content: "Test content." }],
    maxTokens: 100,
  };
  const before = provider.calls.length;
  for (const sources of [
    undefined,
    { channelIds: [f.general.id], messageIds: [privateSource.trigger.id] },
    { messageIds: [publicCopy.trigger.id] },
    { channelIds: [f.general.id, crypto.randomUUID()] },
  ]) {
    await expect(resolveSummaryModel(context, org.id, sources)).rejects.toThrow("verified sources");
    await expect(gateway.complete({ ...call, sources })).rejects.toThrow("verified sources");
  }
  expect(provider.calls).toHaveLength(before);
  const sources = { channelIds: [f.general.id] };
  expect(await resolveSummaryModel(context, org.id, sources)).toBe(call.model);
  await gateway.complete({ ...call, sources });
  expect(provider.calls).toHaveLength(before + 1);
  await db
    .update(schema.providerCredentials)
    .set({ revokedAt: null })
    .where(eq(schema.providerCredentials.id, f.credential.id));
  expect(await resolveSummaryModel(context, org.id, { channelIds: [dm.id] })).toBe(f.context.summaryModel);
});

test("work naming gives a small endpoint the newest ask before spending space on earlier context", async () => {
  await setupAuthorizedEndpoint([{ id: "small", contextWindow: 2048 }]);
  const { org, context, provider, agent } = f;
  for (let i = 0; i < 8; i++) await conversationRun(f.general.id, `Old ${i}: ${"漢字".repeat(245)}`);
  const { trigger, run } = await conversationRun(f.general.id, "Check the latest budget, please.");
  const before = provider.calls.length;
  expect(
    await nameWork(context, {
      orgId: org.id,
      rootId: trigger.id,
      agentId: agent.id,
      runId: run.id,
      askId: trigger.id,
    }),
  ).toMatchObject({ title: "Budget check" });
  expect(provider.calls).toHaveLength(before + 1);
  const request = provider.calls.at(-1)?.request;
  const content = textOf(request?.messages[0]?.content ?? "");
  expect(content).toContain("[the ask]");
  expect(content).toContain("Check the latest budget, please.");
  expect(content).not.toContain("Old 0:");
  expect(
    Buffer.byteLength(JSON.stringify([request?.system, request?.messages, request?.outputSchema])) +
      (request?.maxTokens ?? 0),
  ).toBeLessThan(2048);
});

test("a thread summary fits Unicode history and the output cap inside a small endpoint window", async () => {
  await setupAuthorizedEndpoint([{ id: "small", contextWindow: 8192 }]);
  const { db, org, owner, context, provider } = f;
  const post = (body: string, threadId?: string) =>
    insertMessage(db, {
      orgId: org.id,
      channelId: f.general.id,
      threadId,
      author: { type: "person", userId: owner.id },
      body,
    });
  const root = await post("old opening");
  for (let i = 0; i < 32; i++) await post(`old ${i} ${"漢字".repeat(980)}`, root.id);
  await post("The latest message", root.id);
  expect(await ensureThreadSummary(context, org.id, root.id, { force: true })).toMatchObject({
    content: "The launch is on Friday.",
  });
  const request = provider.calls.at(-1)?.request;
  expect(request?.maxTokens).toBe(2048);
  const promptBytes = Buffer.byteLength(JSON.stringify([request?.system, request?.messages]));
  expect(promptBytes + (request?.maxTokens ?? 0)).toBeLessThan(8192);
  const text = request?.messages[0]?.content;
  expect(text).toMatch(/^<thread>\n[\s\S]*The latest message\n<\/thread>$/);
  expect(text).not.toContain("old opening");
  expect(text).toContain("漢字");
});

test("an endpoint without a checked model keeps the existing summary fallback when its key is available", async () => {
  f = await setup();
  const key = await addEndpoint(f);
  await makeDefaultCredential(f.db, f.owner.id, f.org.id, key.id);
  expect(await resolveSummaryModel(f.context, f.org.id, undefined)).toBe(f.context.summaryModel);
  expect(await summaryModelStatus(f.context, f.org.id)).toEqual({ reflection: true });
});

test("an endpoint deadline interrupts a cold model lookup and repeated failures back off", async () => {
  f = await setup({
    reply: (request) =>
      request.outputSchema
        ? { chunks: ['{"ok":true}'], structuredTool: true }
        : { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] },
  });
  const { db, owner, org, keyWrapper } = f;
  const key = await addEndpoint(f, [{ id: "tools" }]);
  await updateEndpointModels(db, owner.id, org.id, key.id, [{ id: "tools" }], true);
  await checkEndpoint(db, f.gateway, owner.id, org.id, key.id);
  let nextLookup = Promise.withResolvers<AbortSignal>();
  let requests = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    requests++;
    if (!url.endsWith("/models") || !init.signal) throw new Error("Expected a cancellable model lookup");
    const signal = init.signal;
    nextLookup.resolve(signal);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }) as unknown as typeof fetch;
  const gateway = createModelGateway({
    db,
    keyWrappers: [keyWrapper],
    providers: { custom: createCustomProvider({ fetch: fetcher, maxRetries: 0 }) },
    platformCredentials: noPlatformCredentials,
  });
  const call = (signal?: AbortSignal) =>
    gateway.complete({
      orgId: org.id,
      model: customModelId(key.id, "tools"),
      kind: "router",
      system: "s",
      messages: [{ role: "user", content: "test" }],
      sources: { channelIds: [f.general.id] },
      maxTokens: 64,
      signal,
    });
  for (let attempt = 0; attempt < 2; attempt++) {
    nextLookup = Promise.withResolvers<AbortSignal>();
    const abort = new AbortController();
    const run = call(abort.signal);
    const lookup = await nextLookup.promise;
    abort.abort(new Error("deadline"));
    expect(lookup.aborted).toBe(true);
    await expect(run).rejects.toThrow("deadline");
  }
  await expect(call()).rejects.toThrow("cooling down");
  expect(requests).toBe(2);
});

test("a probe finishing after the endpoint changed returns its localized retry code", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f = await setup({
    reply: () => {
      entered.resolve();
      return { chunks: ["test"], hold: finish.promise };
    },
  });
  const { db, owner, org, gateway } = f;
  const key = await addEndpoint(f, [{ id: "tools" }]);
  const probe = checkEndpoint(db, gateway, owner.id, org.id, key.id);
  await entered.promise;
  await updateEndpointModels(db, owner.id, org.id, key.id, [{ id: "new" }]);
  finish.resolve();
  await expect(probe).rejects.toMatchObject({ code: "endpoint.test_again" });
});
