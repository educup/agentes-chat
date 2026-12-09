import { afterEach, expect, test } from "bun:test";
import { envPlatformCredentials, noPlatformCredentials } from "@agenteschat/adapters";
import { eq, schema, sql } from "@agenteschat/db";
import {
  costNanoUsd,
  createVercelProvider,
  enableVercelModels,
  maxCostNanoUsd,
  ProviderError,
  parseVercelModels,
  promptChars,
  setVercelModels,
  VERCEL_UNKNOWN_MODEL,
} from "@agenteschat/providers";
import { fakeVercelChat, fakeVercelEndpoints, loopbackVercel } from "../../providers/test/fixtures/vercel-gateway";
import {
  agentBudgetState,
  agentSpendThisMonth,
  BudgetExceededError,
  createCredential,
  createLocalKeyWrapper,
  createModelGateway,
  drainOutbox,
  executeRun,
  LEARNED_LIMIT_TTL_MS,
  listCredentials,
  MissingCredentialError,
  makeDefaultCredential,
  postPersonMessage,
  revokeCredential,
  rotateCredential,
  runErrorDetail,
  UNREADABLE_KEY,
  updateAgent,
  usageSummary,
} from "../src";
import { turnEffort } from "../src/brains/model";
import { resolveSummaryModel } from "../src/context/summaries";
import { assessThread } from "../src/thread-assess";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const call = (fx: Fixture, deltas: string[] = [], maxTokens = 100) =>
  fx.gateway.stream({
    orgId: fx.org.id,
    agentId: fx.agent.id,
    system: "sys",
    messages: [{ role: "user", content: "hello" }],
    maxTokens,
    onDelta: (d) => deltas.push(d),
  });

test("an agent's call with no server cap gets the model's room at its effort, within the budget reserved first", async () => {
  const ask = async (budgetNanoUsd: number | null) => {
    f = await setup({ maxOutputTokens: null, budgetNanoUsd, reply: () => ({ chunks: ["ok"] }) });
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "claude-opus-5-5" });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
    await drainOutbox(f.db, f.handlers);
    const request = f.provider.calls[0]?.request;
    await f.close();
    return request;
  };
  // No effort set: high, with 64K of room (thinking included) instead of 16K.
  expect(await ask(null)).toMatchObject({ model: "claude-opus-5-5", effort: "high", maxTokens: 64_000 });
  // US$ 0.50 left can't pay for 64K of Opus output: the reservation shrinks the call to what it pays for.
  const tight = await ask(500_000_000);
  expect(tight?.maxTokens).toBeGreaterThan(1000);
  expect(tight?.maxTokens).toBeLessThan(25_000);
  f = undefined as unknown as Fixture;
});

test("no effort set: high only where the model's output limit is known, else the provider's default", () => {
  expect(turnEffort("claude-opus-5-5", undefined)).toBe("high");
  expect(turnEffort("gpt-6.2-sol", undefined)).toBeUndefined();
  expect(turnEffort("gpt-6.2-sol", "low")).toBe("low");
});

test("a model whose limit no row knows: its provider's refusal names it, the call goes again within it, the key keeps it", async () => {
  const said =
    "max_tokens is too large: 64000. This model supports at most 16384 completion tokens, whereas you provided 64000.";
  f = await setup({
    reply: (request) =>
      request.maxTokens > 16_384
        ? new ProviderError(
            `provider rejected the request (400 invalid_request_error): ${said}`,
            false,
            400,
            undefined,
            said,
          )
        : { chunks: ["ok"] },
  });
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "openai",
    label: "OpenAI",
    apiKey: "sk-proj-test-key-12345678",
  });
  await f.db
    .update(schema.agents)
    .set({ model: "gpt-6.2-sol", credentialId: null })
    .where(eq(schema.agents.id, f.agent.id));
  const first = await call(f, [], 64_000);
  expect(first.maxTokens).toBe(16_384);
  await call(f, [], 64_000);
  expect(f.openaiProvider.calls.map((c) => c.request.maxTokens)).toEqual([64_000, 16_384, 16_384]);
  // The refused call billed nothing: one usage row per answer.
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(2);
});

test("a model whose limit no row knows: the cap its provider's list tells, asked once per key and model", async () => {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "openai",
    label: "OpenAI",
    apiKey: "sk-proj-test-key-12345678",
  });
  await f.db
    .update(schema.agents)
    .set({ model: "gpt-6.2-sol", credentialId: null })
    .where(eq(schema.agents.id, f.agent.id));
  let asked = 0;
  const gateway = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    providers: {
      openai: {
        ...f.openaiProvider,
        outputLimit: async () => {
          asked++;
          return 8192;
        },
      },
    },
    platformCredentials: noPlatformCredentials,
  });
  const agentCall = () =>
    gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 64_000,
      onDelta: () => {},
    });
  await agentCall();
  await agentCall();
  expect(f.openaiProvider.calls.map((c) => c.request.maxTokens)).toEqual([8192, 8192]);
  expect(asked).toBe(1);
});

test("a key's learned output limit outlives the process: the next one sends within it at once, a month at most", async () => {
  const said = "This model supports at most 16384 completion tokens, whereas you provided 64000.";
  f = await setup({
    reply: (request) =>
      request.maxTokens > 16_384
        ? new ProviderError(`provider rejected the request (400): ${said}`, false, 400, undefined, said)
        : { chunks: ["ok"] },
  });
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "openai",
    label: "OpenAI",
    apiKey: "sk-proj-test-key-12345678",
  });
  await f.db
    .update(schema.agents)
    .set({ model: "gpt-6.2-sol", credentialId: null })
    .where(eq(schema.agents.id, f.agent.id));
  await call(f, [], 64_000);
  const [kept] = await f.db.select().from(schema.modelOutputLimits);
  expect(kept).toMatchObject({ orgId: f.org.id, model: "gpt-6.2-sol", maxOutputTokens: 16_384 });
  const restarted = () =>
    createModelGateway({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      providers: { openai: f.openaiProvider },
      platformCredentials: noPlatformCredentials,
    });
  const sent = () => f.openaiProvider.calls.map((c) => c.request.maxTokens);
  await call({ ...f, gateway: restarted() }, [], 64_000);
  expect(sent()).toEqual([64_000, 16_384, 16_384]);
  // Learned longer ago than a month: asked again, in case the provider raised it.
  await f.db.update(schema.modelOutputLimits).set({ learnedAt: new Date(Date.now() - LEARNED_LIMIT_TTL_MS - 60_000) });
  await call({ ...f, gateway: restarted() }, [], 64_000);
  expect(sent()).toEqual([64_000, 16_384, 16_384, 64_000, 16_384]);
});

test("a limit a refusal learned below its model's row outlives the process too", async () => {
  const said = "max_tokens: 100000 > 32000, which is the maximum allowed number of output tokens";
  f = await setup({
    reply: (request) =>
      request.maxTokens > 32_000
        ? new ProviderError(`provider rejected the request (400): ${said}`, false, 400, undefined, said)
        : { chunks: ["ok"] },
  });
  await f.db.update(schema.agents).set({ model: "claude-fable-5-2" }).where(eq(schema.agents.id, f.agent.id));
  await call(f, [], 100_000);
  const restarted = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    providers: { anthropic: f.provider },
    platformCredentials: noPlatformCredentials,
  });
  await call({ ...f, gateway: restarted }, [], 100_000);
  expect(f.provider.calls.map((c) => c.request.maxTokens)).toEqual([100_000, 32_000, 32_000]);
});

test("decrypts the org credential, streams, and records tokens and cost with org and agent", async () => {
  f = await setup({
    reply: () => ({ chunks: ["Hi", " there"], usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 50 } }),
  });
  const deltas: string[] = [];
  const result = await call(f, deltas);
  expect(deltas).toEqual(["Hi", " there"]);
  expect(f.provider.calls[0]?.apiKey).toBe("sk-ant-test-key-1234");
  expect(f.provider.calls[0]?.request.model).toBe("claude-sonnet-5-5");
  const expected = 1000 * 2000 + 200 * 10000 + 50 * 100;
  expect(result.costNanoUsd).toBe(expected);
  const [record] = await f.db.select().from(schema.usageRecords);
  expect(record).toMatchObject({
    orgId: f.org.id,
    agentId: f.agent.id,
    credentialId: f.credential.id,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 50,
    costNanoUsd: expected,
  });
  expect(await agentSpendThisMonth(f.db, f.org.id, f.agent.id)).toBe(expected);
});

test("budget is checked BEFORE the call: an exhausted agent never reaches the provider", async () => {
  f = await setup({ budgetNanoUsd: 0 });
  await expect(call(f)).rejects.toBeInstanceOf(BudgetExceededError);
  expect(f.provider.calls).toHaveLength(0);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
});

test("a refused call tells the owner the budget ran out, once per agent and month", async () => {
  f = await setup({ budgetNanoUsd: 1 });
  const heard: { level: string; agentId: string }[] = [];
  const gateway = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    platformCredentials: noPlatformCredentials,
    providers: { anthropic: f.provider },
    onBudgetThreshold: async (e) => {
      heard.push({ level: e.level, agentId: e.agent.id });
    },
  });
  const once = () =>
    gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "sys",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 100,
      onDelta: () => {},
    });
  await expect(once()).rejects.toBeInstanceOf(BudgetExceededError);
  await expect(once()).rejects.toBeInstanceOf(BudgetExceededError);
  expect(heard).toEqual([{ level: "exhausted", agentId: f.agent.id }]);
});

test("a refusal made only of other calls' reservations says so and tells nobody the budget ran out", async () => {
  f = await setup({ budgetNanoUsd: 1_000_000_000 });
  const heard: string[] = [];
  const gateway = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    platformCredentials: noPlatformCredentials,
    providers: { anthropic: f.provider },
    onBudgetThreshold: async (e) => {
      heard.push(e.level);
    },
  });
  const once = () =>
    gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "sys",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 100,
      onDelta: () => {},
    });
  await once();
  // Another run's live reservation takes all the room that is left.
  await f.db.insert(schema.budgetReservations).values({
    orgId: f.org.id,
    agentId: f.agent.id,
    periodStart: `${new Date().toISOString().slice(0, 8)}01`,
    amountNanoUsd: 999_900_000,
    expiresAt: new Date(Date.now() + 60_000),
  });
  await f.db.update(schema.agentBudgetPeriods).set({ reservedNanoUsd: 999_900_000 });
  const refused = await once().catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(BudgetExceededError);
  expect((refused as BudgetExceededError).byReservations).toBe(true);
  expect(heard).toEqual([]);
});

test("concurrent calls reserve the worst case atomically and can't overshoot the budget", async () => {
  // Each call may cost at most this (prompt at the cache-write rate, 300 output tokens).
  const prompt = Math.ceil(promptChars({ system: "sys", messages: [{ role: "user", content: "hello" }] }) / 3);
  const worst = maxCostNanoUsd("claude-sonnet-5-5", prompt, 300);
  f = await setup({
    budgetNanoUsd: worst * 2,
    reply: () => ({ chunks: ["x"], usage: { inputTokens: 2, outputTokens: 1 } }),
  });
  // Hold every model call open until all five tried to reserve: reservations overlap for real.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const held = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    platformCredentials: noPlatformCredentials,
    providers: {
      anthropic: {
        id: "anthropic",
        stream: async (req, opts) => {
          await gate;
          return f.provider.stream(req, opts);
        },
      },
    },
  });
  const attempts = [1, 2, 3, 4, 5].map(() =>
    held.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "sys",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 300,
      onDelta: () => {},
    }),
  );
  const settled = Promise.allSettled(attempts);
  await Bun.sleep(100);
  release();
  const calls = await settled;
  expect(calls.filter((c) => c.status === "fulfilled")).toHaveLength(2);
  for (const c of calls.filter((c) => c.status === "rejected")) {
    expect((c as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
  }
  // Settled to the actual cost: the reservation is gone, spend is what the provider reported.
  const state = await agentBudgetState(f.db, f.org.id, f.agent.id);
  const actual = costNanoUsd("claude-sonnet-5-5", {
    inputTokens: 2,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
  expect(state).toEqual({ spentNanoUsd: actual * 2, reservedNanoUsd: 0 });
  expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
  // With the reservations released, the next call fits again.
  await call(f, [], 300);
});

test("the output cap shrinks to fit the remaining budget", async () => {
  const prompt = Math.ceil(promptChars({ system: "sys", messages: [{ role: "user", content: "hello" }] }) / 3);
  f = await setup({ budgetNanoUsd: maxCostNanoUsd("claude-sonnet-5-5", prompt, 400) });
  const result = await call(f, [], 10_000);
  expect(result.maxTokens).toBe(400);
  expect(f.provider.calls[0]?.request.maxTokens).toBe(400);
});

test("an abandoned reservation (crashed worker) stops counting once it expires", async () => {
  f = await setup({ budgetNanoUsd: 1_000_000_000 });
  await call(f);
  await f.db.insert(schema.budgetReservations).values({
    orgId: f.org.id,
    agentId: f.agent.id,
    periodStart: `${new Date().toISOString().slice(0, 8)}01`,
    amountNanoUsd: 999_000_000,
    expiresAt: new Date(Date.now() - 1000),
  });
  await f.db.update(schema.agentBudgetPeriods).set({ reservedNanoUsd: 999_000_000 });
  await call(f, [], 100);
  expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
  expect((await agentBudgetState(f.db, f.org.id, f.agent.id)).reservedNanoUsd).toBe(0);
});

test("budget resets with the calendar month", async () => {
  f = await setup({ budgetNanoUsd: 50_000_000 });
  await call(f);
  await f.db.update(schema.agentBudgetPeriods).set({ spentNanoUsd: 50_000_000 });
  await expect(call(f)).rejects.toBeInstanceOf(BudgetExceededError);
  const nextMonth = new Date();
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 2);
  const later = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    providers: { anthropic: f.provider },
    platformCredentials: noPlatformCredentials,
    now: () => nextMonth,
  });
  await later.stream({
    orgId: f.org.id,
    agentId: f.agent.id,
    system: "s",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 100,
    onDelta: () => {},
  });
  expect(f.provider.calls).toHaveLength(2);
});

test("a call is priced as of its day: Gemini 4 Argon at half until December 2026, agent and org calls alike", async () => {
  f = await setup({ reply: () => ({ chunks: ["x"], usage: { inputTokens: 1000, outputTokens: 100 } }) });
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "gemini",
    label: "Gemini",
    apiKey: "AQ.gemini-test-key-0000",
  });
  await f.db
    .update(schema.agents)
    .set({ model: "gemini-4-argon", credentialId: null })
    .where(eq(schema.agents.id, f.agent.id));
  const on = (iso: string) =>
    createModelGateway({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      providers: { gemini: f.provider },
      platformCredentials: noPlatformCredentials,
      now: () => new Date(iso),
    });
  const messages = [{ role: "user" as const, content: "hi" }];
  const agentCall = (iso: string) =>
    on(iso).stream({ orgId: f.org.id, agentId: f.agent.id, system: "s", messages, maxTokens: 100, onDelta: () => {} });
  const orgCall = (iso: string) =>
    on(iso).complete({
      orgId: f.org.id,
      kind: "summary",
      model: "gemini-4-argon",
      system: "s",
      messages,
      maxTokens: 100,
    });
  const half = 1000 * 2000 + 100 * 10000;
  expect((await agentCall("2026-11-30T23:59:59Z")).costNanoUsd).toBe(half);
  expect((await agentCall("2026-12-01T00:00:00Z")).costNanoUsd).toBe(2 * half);
  expect((await orgCall("2026-11-30T23:59:59Z")).costNanoUsd).toBe(half);
  expect((await orgCall("2026-12-01T00:00:00Z")).costNanoUsd).toBe(2 * half);
  expect(f.provider.calls.every((c) => c.apiKey === "AQ.gemini-test-key-0000")).toBe(true);
  const records = await f.db.select().from(schema.usageRecords);
  expect(records.map((r) => `${r.kind} ${r.provider} ${r.costNanoUsd}`).sort()).toEqual([
    `agent gemini ${half}`,
    `agent gemini ${2 * half}`,
    `summary gemini ${half}`,
    `summary gemini ${2 * half}`,
  ]);
});

test("a stream that fails midway records partial usage (provider's input count) and releases the reservation", async () => {
  f = await setup({
    budgetNanoUsd: 1_000_000_000,
    reply: () => ({ chunks: ["Half an ans", "wer"], failMidStream: { inputTokens: 500 } }),
  });
  await expect(call(f)).rejects.toBeInstanceOf(ProviderError);
  const [record] = await f.db.select().from(schema.usageRecords);
  expect(record).toMatchObject({
    partial: true,
    inputTokens: 500,
    outputTokens: 4,
    kind: "agent",
    agentId: f.agent.id,
  });
  expect(record?.costNanoUsd).toBe(500 * 2000 + 4 * 10000);
  expect(await agentBudgetState(f.db, f.org.id, f.agent.id)).toEqual({
    spentNanoUsd: record?.costNanoUsd ?? -1,
    reservedNanoUsd: 0,
  });
  expect(f.provider.countCalls).toHaveLength(0);
});

test("partial usage without the provider's input count uses the count-tokens API", async () => {
  f = await setup({ reply: () => ({ chunks: ["abc"], failMidStream: { inputTokens: null } }) });
  await expect(call(f)).rejects.toBeInstanceOf(ProviderError);
  expect(f.provider.countCalls).toHaveLength(1);
  const [record] = await f.db.select().from(schema.usageRecords);
  expect(record?.partial).toBe(true);
  expect(record?.inputTokens).toBeGreaterThan(0);
  expect(record?.outputTokens).toBe(1);
});

test("org calls (router) use the org's credential, have no agent and record their kind", async () => {
  f = await setup({ reply: () => ({ chunks: ['{"ok":true}'], usage: { inputTokens: 40, outputTokens: 5 } }) });
  const result = await f.gateway.complete({
    orgId: f.org.id,
    kind: "router",
    model: "claude-haiku-5-5",
    system: "route",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 100,
    outputSchema: { type: "object" },
  });
  expect(result.text).toBe('{"ok":true}');
  expect(f.provider.calls[0]?.request).toMatchObject({ model: "claude-haiku-5-5", outputSchema: { type: "object" } });
  expect(f.provider.calls[0]?.apiKey).toBe("sk-ant-test-key-1234");
  const [record] = await f.db.select().from(schema.usageRecords);
  expect(record).toMatchObject({ kind: "router", agentId: null, orgId: f.org.id, credentialId: f.credential.id });
  expect(record?.costNanoUsd).toBe(40 * 100 + 5 * 500);
});

test("org calls prefer the org's default credential", async () => {
  f = await setup();
  const second = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "anthropic",
    label: "router",
    apiKey: "sk-ant-router-key-5555",
  });
  const org = {
    orgId: f.org.id,
    kind: "router" as const,
    model: "claude-haiku-5-5",
    system: "s",
    messages: [{ role: "user" as const, content: "x" }],
    maxTokens: 10,
  };
  await f.gateway.complete(org);
  expect(f.provider.calls[0]?.apiKey).toBe("sk-ant-router-key-5555"); // newest
  await f.db.insert(schema.organizationSettings).values({ orgId: f.org.id, defaultCredentialId: f.credential.id });
  await f.gateway.complete(org);
  expect(f.provider.calls[1]?.apiKey).toBe("sk-ant-test-key-1234");
  expect(second.id).not.toBe(f.credential.id);
});

test("prices by the model that answered after a server-side fallback", async () => {
  f = await setup({
    reply: () => ({ chunks: ["x"], model: "claude-opus-5-5", usage: { inputTokens: 100, outputTokens: 10 } }),
  });
  const result = await call(f);
  expect(result.costNanoUsd).toBe(
    costNanoUsd("claude-opus-5-5", { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }),
  );
  const [record] = await f.db.select().from(schema.usageRecords);
  expect([record?.model, record?.requestedModel]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
});

test("no credential: core has no platform key; a module can provide one", async () => {
  f = await setup();
  await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id);
  await expect(call(f)).rejects.toBeInstanceOf(MissingCredentialError);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: null });
  // `runErrorDetail` reads this text, and the app finds the provider by its label.
  await expect(call(f)).rejects.toThrow("Add an API key for Claude in the workspace settings");
  await f.close();

  // Resolution order: agent key → org key for the provider → platform key.
  f = await setup({ platform: { resolve: async () => ({ apiKey: "platform-key" }) } });
  await f.db.update(schema.agents).set({ credentialId: null }).where(eq(schema.agents.id, f.agent.id));
  await call(f);
  expect(f.provider.calls[0]?.apiKey).toBe("sk-ant-test-key-1234"); // the org's key comes first
  await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id);
  await call(f);
  expect(f.provider.calls[1]?.apiKey).toBe("platform-key");
  expect((await f.db.select().from(schema.usageRecords))[1]?.credentialId).toBeNull();
});

test("a key saved under another AGENTES_SECRET fails the run at once, saying to paste it again", async () => {
  f = await setup();
  await rotateCredential(f.db, createLocalKeyWrapper("another-install-secret"), f.owner.id, f.org.id, f.credential.id, {
    apiKey: "sk-ant-test-key-1234",
  });
  await expect(call(f)).rejects.toThrow(new MissingCredentialError(UNREADABLE_KEY));
  // The workspace's default key, when the agent has none of its own: the same words, not a crash.
  await f.db.insert(schema.organizationSettings).values({ orgId: f.org.id, defaultCredentialId: f.credential.id });
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: null });
  await expect(call(f)).rejects.toThrow(new MissingCredentialError(UNREADABLE_KEY));

  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: f.credential.id });
  const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
  });
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, asked.id));
  // Not the last attempt: a retryable error would throw for the outbox to try again.
  await executeRun(f.jobDeps, run?.id as string, { finalAttempt: false });
  const [after] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, run?.id as string));
  expect(after).toMatchObject({ status: "failed", error: UNREADABLE_KEY });
  expect(runErrorDetail(after?.error)).toEqual({ errorCode: "run.credential_unreadable" });
});

test("provider errors propagate and record no usage", async () => {
  f = await setup({ reply: () => new ProviderError("overloaded", true, 529) });
  await expect(call(f)).rejects.toBeInstanceOf(ProviderError);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
});

test("a provider that echoes the call's key doesn't pass it on, whatever its shape", async () => {
  f = await setup({
    reply: () =>
      new ProviderError(`provider rejected the request (400): bad ${f.provider.calls.at(-1)?.apiKey}`, false, 400),
  });
  const error = await call(f).catch((e: Error) => e);
  expect((error as Error).message).toBe("provider rejected the request (400): bad ••••");
});

test("a provider's failure leaves with who answered and with the key it ran on masked, whatever its shape", async () => {
  const plain = "sk-ant-test-key-1234";
  f = await setup({ reply: () => new ProviderError(`no ${plain}`, false, 400, undefined, `the key ${plain} is odd`) });
  const error = (await call(f).catch((e) => e)) as ProviderError;
  expect(error).toMatchObject({ provider: "Claude", platformKey: false, said: "the key •••• is odd" });
  expect(error.message).toBe("no ••••");
});

test("a thinking refusal that echoes the call's key doesn't pass it on, whatever its shape", async () => {
  f = await setup({
    reply: () => ({ chunks: ["ok"], thinking: { refused: "bad platform-key" } }),
    platform: { resolve: async () => ({ apiKey: "platform-key" }) },
  });
  await f.db.update(schema.agents).set({ credentialId: null }).where(eq(schema.agents.id, f.agent.id));
  await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id);
  const result = await call(f);
  expect(result.thinking?.refused).toBe("bad ••••");
});

test("a refusal on the server's own key is reported, as nobody else will tell us; one on a person's isn't", async () => {
  const seen = async (platform: boolean) => {
    f = await setup({
      platform: { resolve: async () => ({ apiKey: "platform-key" }) },
      reply: () => new ProviderError("no prepaid credit left at the provider", false, 402),
    });
    if (platform) {
      await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id);
      await f.db.update(schema.agents).set({ credentialId: null }).where(eq(schema.agents.id, f.agent.id));
    }
    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev oi",
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, asked.id));
    const reported: unknown[] = [];
    await executeRun(f.jobDeps, run?.id as string, { finalAttempt: true, failed: (e) => reported.push(e) });
    await f.close();
    return reported.length;
  };
  expect(await seen(true)).toBe(1);
  expect(await seen(false)).toBe(0);
  f = await setup();
});

test("usage summary needs view_usage", async () => {
  f = await setup();
  await call(f);
  const member = await addMember(f.db, f.org.id, "member");
  await expect(usageSummary(f.db, member.id, f.org.id)).rejects.toThrow();
  const [row] = await usageSummary(f.db, f.owner.id, f.org.id);
  expect(row?.handle).toBe("dev");
  expect(row?.calls).toBe(1);
});

test("workspace-scoped keys: the credential's workspace id (and the platform's) reaches the provider", async () => {
  f = await setup({
    platform: envPlatformCredentials({ anthropic: { apiKey: "sk-platform-key", workspaceId: "wrkspc_platform" } }),
  });
  await rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, f.credential.id, {
    apiKey: "sk-ant-test-key-1234",
    workspaceId: "wrkspc_01abc",
  });
  await call(f);
  expect(f.provider.calls[0]).toMatchObject({ apiKey: "sk-ant-test-key-1234", workspaceId: "wrkspc_01abc" });
  const [listed] = await listCredentials(f.db, f.owner.id, f.org.id);
  expect(listed?.workspaceIdHint).toBe("_01abc");
  expect(JSON.stringify(listed)).not.toContain("sk-ant");
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: null });
  await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id); // no org key left → platform
  await call(f);
  expect(f.provider.calls[1]).toMatchObject({ apiKey: "sk-platform-key", workspaceId: "wrkspc_platform" });
  expect((await f.db.select().from(schema.usageRecords)).map((u) => u.orgId)).toEqual([f.org.id, f.org.id]);
  await expect(
    rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, f.credential.id, {
      apiKey: "sk-ant-x-12345678",
      workspaceId: "bad id!",
    }),
  ).rejects.toThrow("workspaceId");
});

const vercelPrimary = "openai/gpt-6-luna";
const vercelFallback = "anthropic/example";
const vercelAlias = "example-provider-revision";
const vercelList = parseVercelModels({
  data: [
    { id: vercelPrimary, name: "Primary", pricing: { input: "0.0000001", output: "0.0000005" } },
    {
      id: vercelFallback,
      aliases: [vercelAlias],
      name: "Fallback",
      pricing: { input: "0.000004", output: "0.000020" },
    },
  ].map((entry) => ({ ...entry, type: "language", context_window: 100_000, tags: ["tool-use"] })),
});

test("Vercel requests from the engine keep routes and prices through retries and record the answering fallback on failure", async () => {
  const primary = `vercel:${vercelPrimary}`;
  const fallback = `vercel:${vercelFallback}`;
  const apiKey = "fake-vercel-key";
  const policy = { only: ["openai", "anthropic"], fallbacks: [vercelFallback] };
  const calls: Record<string, unknown>[] = [];
  let retry = false;
  let incomplete = false;
  let refreshBeforeDispatch = false;
  let returnedModel = vercelFallback;
  let canonicalSlug: string | undefined = vercelFallback;
  const { transport, close } = loopbackVercel(apiKey, (path, body) => {
    if (path.endsWith("/endpoints")) return fakeVercelEndpoints(path.slice(11, -10));
    calls.push(body);
    expect(body.providerOptions).toEqual({ gateway: { only: policy.only, models: policy.fallbacks } });
    if (retry) {
      retry = false;
      return new Response(null, { status: 503, headers: { "retry-after-ms": "1" } });
    }
    return fakeVercelChat([
      {
        model: returnedModel,
        choices: [{ delta: { content: "ok" }, finish_reason: incomplete ? null : "stop" }],
      },
      {
        choices: [],
        usage: { prompt_tokens: 50, completion_tokens: 3 },
        ...(canonicalSlug
          ? {
              provider_metadata: {
                gateway: {
                  cost: "0",
                  isByok: true,
                  routing: { canonicalSlug, finalProvider: "anthropic" },
                },
              },
            }
          : {}),
      },
    ]);
  });
  setVercelModels(vercelList);
  enableVercelModels(transport);
  try {
    f = await setup({ budgetNanoUsd: 100_000, reply: () => ({ chunks: [] }) });
    const gatewayPolicy = { models: { [vercelPrimary]: policy } };
    const saved = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
      provider: "vercel",
      label: "Gateway",
      apiKey,
      gateway: gatewayPolicy,
    });
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: primary, credentialId: saved.id });

    const adapter = createVercelProvider({ fetch: transport, maxRetries: 1 });
    const gateway = createModelGateway({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      platformCredentials: noPlatformCredentials,
      providers: {
        vercel: {
          id: "vercel",
          stream(request, options) {
            if (refreshBeforeDispatch) setVercelModels({});
            return adapter.stream(request, options);
          },
        },
      },
    });
    expect(gateway.hasEmbeddings()).toBe(false);
    await expect(call({ ...f, gateway })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(calls).toHaveLength(0);

    const checked = await gateway.verifyKey({
      orgId: f.org.id,
      provider: "vercel",
      key: { apiKey, gateway: gatewayPolicy },
    });
    expect(checked.state).toBe("ok");
    if (checked.state === "ok") await checked.record(saved.id);
    expect(calls[0]?.max_tokens).toBe(16);

    refreshBeforeDispatch = true;
    const summary = await gateway.complete({
      orgId: f.org.id,
      model: primary,
      kind: "summary",
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 32,
    });
    expect(summary.costNanoUsd).toBe(260_000);

    setVercelModels(vercelList);
    await f.db.update(schema.agents).set({ monthlyBudgetNanoUsd: 10_000_000 }).where(eq(schema.agents.id, f.agent.id));
    retry = true;
    const result = await call({ ...f, gateway });
    expect(result.costNanoUsd).toBe(260_000);
    expect(calls.slice(2, 4)).toHaveLength(2);
    expect(calls[2]).toEqual(calls[3]);
    expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);

    setVercelModels(vercelList);
    incomplete = true;
    await expect(call({ ...f, gateway })).rejects.toMatchObject({
      retryable: true,
      partial: { vercel: { model: fallback, usage: { finalProvider: "anthropic", isByok: true } } },
    });
    expect(calls).toHaveLength(5);
    expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
    const records = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.provider, "vercel"));
    expect(records).toHaveLength(4);
    for (const usage of records)
      expect(usage).toMatchObject({
        provider: "vercel",
        requestedModel: primary,
        model: fallback,
        costNanoUsd: 260_000,
        gatewayUsage: { costNanoUsd: 0, finalProvider: "anthropic", isByok: true },
      });
    expect(records.filter(({ partial }) => partial)).toHaveLength(1);

    for (const [response, canonical, model] of [
      [vercelAlias, undefined, fallback],
      ["unlisted-provider-revision", undefined, VERCEL_UNKNOWN_MODEL],
      [vercelPrimary, "anthropic/not-in-the-reserved-chain", VERCEL_UNKNOWN_MODEL],
    ] as const) {
      returnedModel = response;
      canonicalSlug = canonical;
      setVercelModels(vercelList);
      await expect(call({ ...f, gateway })).rejects.toMatchObject({
        partial: { vercel: { model } },
      });
      const rows = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.model, model));
      expect(rows).toContainEqual(
        expect.objectContaining({
          gatewayUsage: canonical ? { costNanoUsd: 0, finalProvider: "anthropic", isByok: true } : null,
          partial: true,
          costNanoUsd: 260_000,
        }),
      );
      expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
    }

    // A database error writing the usage row rolls back settlement, then the hold is released separately.
    await f.db.execute(sql`alter table usage_records add constraint reject_example_vercel_usage
      check (provider <> 'vercel') not valid`);
    setVercelModels(vercelList);
    incomplete = false;
    await expect(call({ ...f, gateway })).rejects.toThrow();
    expect(calls).toHaveLength(9);
    expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
    expect(
      (await f.db.select().from(schema.agentBudgetPeriods).where(eq(schema.agentBudgetPeriods.agentId, f.agent.id)))[0],
    ).toMatchObject({ reservedNanoUsd: 0, spentNanoUsd: 1_300_000 });
  } finally {
    enableVercelModels(null);
    setVercelModels({}, 0);
    await close();
  }
});

test("a newer or default Vercel key keeps OpenAI titles and summaries with a cold or warm catalog", async () => {
  f = await setup({ reply: () => ({ chunks: ['{"title":"Release plan","resolved":false}'] }) });
  await revokeCredential(f.db, f.owner.id, f.org.id, f.credential.id);
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "openai",
    label: "OpenAI",
    apiKey: "fake-openai-key",
  });
  const vercel = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "vercel",
    label: "Gateway",
    apiKey: "fake-vercel-key",
  });
  const deps = { db: f.db, pubsub: f.pubsub };
  const root = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, { body: "What is the release plan?" });
  await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
    body: "Ship on Thursday.",
    threadId: root.id,
  });
  try {
    for (const explicitDefault of [false, true]) {
      if (explicitDefault) await makeDefaultCredential(f.db, f.owner.id, f.org.id, vercel.id);
      for (const list of [{}, vercelList]) {
        setVercelModels(list, Object.keys(list).length ? Date.now() : 0);
        expect(await resolveSummaryModel(f.context, f.org.id)).toBe("gpt-6-luna");
        expect(await assessThread(f.context, { orgId: f.org.id, threadRootId: root.id })).toEqual({
          title: "Release plan",
          resolved: false,
        });
      }
    }
    expect(f.provider.calls).toHaveLength(0);
    expect(f.openaiProvider.calls.map(({ request }) => request.model)).toEqual(Array(4).fill("gpt-6-luna"));
  } finally {
    setVercelModels({}, 0);
  }
});
