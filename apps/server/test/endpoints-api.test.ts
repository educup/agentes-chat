import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { customModelId } from "@agenteschat/providers";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

/** A gateway's model list, as `GET /v1/models` answers. */
const gatewayList = (async (url: string | URL | Request) =>
  String(url) === "https://gw.example/v1/models"
    ? new Response(JSON.stringify({ data: [{ id: "llama-4" }, { id: "qwen-3" }] }))
    : new Response("not found", { status: 404 })) as unknown as typeof fetch;

const resolveHost = async (host: string) => (host === "inside.example" ? ["10.0.0.7"] : ["93.184.216.34"]);

const endpoint = {
  style: "openai",
  baseURL: "https://gw.example/v1",
  models: [{ id: "llama-4", prices: { input: 1, output: 2 } }, { id: "qwen-3" }],
};

test("an endpoint: its list, saved with a test per model, its models in the pickers, admins only", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, credentialId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  const listed = await api("/credentials/endpoint-models", {
    json: { style: "openai", baseURL: "https://gw.example/v1/", apiKey: "gw-key-1234567" },
  });
  expect(await listed.json()).toEqual({
    baseURL: "https://gw.example/v1",
    models: [{ id: "llama-4" }, { id: "qwen-3" }],
  });

  const created = await api("/credentials", {
    json: { provider: "custom", label: "OpenGateway", apiKey: "gw-key-1234567", endpoint },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as {
    id: string;
    keyHint: string;
    endpoint: { models: { id: string; prices?: { input: number }; check?: string }[] };
    checks: { model: string; check: string }[];
  };
  expect(JSON.stringify(key)).not.toContain("gw-key-1234567");
  // The fake model answers in text: the endpoint works, without tools.
  expect(key.checks).toEqual([
    { model: "llama-4", check: "no_tools" },
    { model: "qwen-3", check: "no_tools" },
  ]);
  expect(key.endpoint.models[0]?.prices?.input).toBe(1);

  // Keep the normal provider fallback while the workspace still has its original key.
  expect(await (await api("/ai-status")).json()).toMatchObject({ reflection: true });
  await t.db
    .update(schema.providerCredentials)
    .set({ revokedAt: new Date() })
    .where(eq(schema.providerCredentials.id, credentialId));
  expect(await (await api("/ai-status")).json()).toMatchObject({ reflection: false, reflectionReason: "endpoint" });

  const models = (await (await owner("/api/app/models")).json()) as {
    models: { id: string; provider: string; endpoint?: { credentialId: string; name: string }; unpriced?: boolean }[];
  };
  const llama = models.models.find((m) => m.id === customModelId(key.id, "llama-4"));
  expect(llama).toMatchObject({ provider: "custom", endpoint: { credentialId: key.id, name: "OpenGateway" } });
  expect(llama?.unpriced).toBeUndefined();
  expect(models.models.find((m) => m.id === customModelId(key.id, "qwen-3"))?.unpriced).toBe(true);
  const orgModels = (await (await api("/models")).json()) as { models: { id: string; available: boolean }[] };
  expect(orgModels.models.find((m) => m.id === customModelId(key.id, "qwen-3"))?.available).toBe(true);

  const changed = await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: { models: [{ id: "qwen-3", prices: { input: 0.5, output: 1 } }] },
  });
  expect(changed.status).toBe(200);
  expect(((await changed.json()) as { models: unknown[] }).models).toEqual([
    { id: "qwen-3", prices: { input: 0.5, output: 1, cacheRead: 0.5, cacheWrite: 0.5 }, check: "no_tools" },
  ]);

  // A member neither lists, adds nor changes one.
  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const asMember = (path: string, init?: Parameters<typeof member>[1]) =>
    member(`/api/app/organizations/${orgId}${path}`, init);
  expect(
    (await asMember("/credentials/endpoint-models", { json: { style: "openai", baseURL: "https://gw.example/v1" } }))
      .status,
  ).toBe(403);
  expect(
    (await asMember("/credentials", { json: { provider: "custom", label: "x", apiKey: "", endpoint } })).status,
  ).toBe(403);
  expect((await asMember(`/credentials/${key.id}/models`, { method: "PUT", json: { models: [] } })).status).toBe(403);
});

test("an endpoint model edit is saved with background tasks off until the admin opts in again", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}/credentials`;
  const created = await owner(base, {
    json: {
      provider: "custom",
      label: "OpenGateway",
      apiKey: "gw-key-1234567",
      endpoint: { ...endpoint, backgroundTasks: true },
    },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as { id: string; endpoint: { backgroundTasks: boolean } };
  expect(key.endpoint.backgroundTasks).toBe(true);
  const save = () =>
    owner(`${base}/${key.id}/models`, {
      method: "PUT",
      json: { models: [{ id: "qwen-3" }], backgroundTasks: true },
    });
  const edited = await save();
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({ backgroundTasks: false });
  const optedIn = await save();
  expect(optedIn.status).toBe(200);
  expect(await optedIn.json()).toMatchObject({ backgroundTasks: true });
});

test("an endpoint model's context window: typed, as its list names it, or as the catalog model its id names", async () => {
  const list = (async (url: string | URL | Request) =>
    String(url) === "https://gw.example/v1/models"
      ? new Response(
          JSON.stringify({
            data: [{ id: "cc/claude-opus-5-5" }, { id: "qwen3-32b", context_length: 32_768 }, { id: "llama-4" }],
          }),
        )
      : new Response("not found", { status: 404 })) as unknown as typeof fetch;
  t = await createTestServer({ http: list, resolveHost });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  const listed = await api("/credentials/endpoint-models", {
    json: { style: "openai", baseURL: "https://gw.example/v1", apiKey: "gw-key-1234567" },
  });
  expect(((await listed.json()) as { models: unknown[] }).models).toEqual([
    { id: "cc/claude-opus-5-5" },
    { id: "qwen3-32b", contextWindow: 32_768 },
    { id: "llama-4" },
  ]);

  const out = { style: "openai", baseURL: "https://gw.example/v1" };
  const invalid = await api("/credentials", {
    json: {
      provider: "custom",
      label: "GW",
      apiKey: "gw-key-1234567",
      endpoint: { ...out, models: [{ id: "llama-4", contextWindow: 12 }] },
    },
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { code: "endpoint.context_window" } });
  const created = await api("/credentials", {
    json: {
      provider: "custom",
      label: "GW",
      apiKey: "gw-key-1234567",
      endpoint: {
        ...out,
        models: [
          { id: "cc/claude-opus-5-5" },
          { id: "qwen3-32b", contextWindow: 32_768 },
          { id: "llama-4", contextWindow: 131_072 },
        ],
      },
    },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as { id: string; endpoint: { models: { id: string; contextWindow?: number }[] } };
  const invalidEdit = await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: { models: [{ id: "llama-4", contextWindow: 10_000_001 }] },
  });
  expect(invalidEdit.status).toBe(400);
  expect(await invalidEdit.json()).toMatchObject({ error: { code: "endpoint.context_window" } });
  expect(key.endpoint.models.map((m) => [m.id, m.contextWindow])).toEqual([
    ["cc/claude-opus-5-5", undefined],
    ["qwen3-32b", 32_768],
    ["llama-4", 131_072],
  ]);

  const windows = async () => {
    const { models } = (await (await owner("/api/app/models")).json()) as {
      models: { id: string; contextWindow: number }[];
    };
    return ["cc/claude-opus-5-5", "qwen3-32b", "llama-4"].map(
      (id) => models.find((m) => m.id === customModelId(key.id, id))?.contextWindow,
    );
  };
  // Before: every endpoint model read as 200k, a gateway's Claude too.
  expect(await windows()).toEqual([1_000_000, 32_768, 131_072]);

  // A window typed later wins over the catalog's; taken off, the catalog's comes back.
  await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: { models: [{ id: "cc/claude-opus-5-5", contextWindow: 400_000 }, { id: "qwen3-32b" }, { id: "llama-4" }] },
  });
  expect(await windows()).toEqual([400_000, 200_000, 200_000]);
});

test("on the Cloud's rules: http, internal and private addresses are refused", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost, env: { MODEL_ENDPOINTS_PRIVATE: "false" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  for (const baseURL of [
    "http://gw.example/v1",
    "https://localhost:11434/v1",
    "https://inside.example/v1",
    "https://169.254.169.254/v1",
  ]) {
    const listed = await owner(`/api/app/organizations/${orgId}/credentials/endpoint-models`, {
      json: { style: "openai", baseURL },
    });
    expect(listed.status).toBe(400);
    const saved = await owner(`/api/app/organizations/${orgId}/credentials`, {
      json: { provider: "custom", label: "x", apiKey: "k-12345678", endpoint: { ...endpoint, baseURL } },
    });
    expect(saved.status).toBe(400);
  }
});
