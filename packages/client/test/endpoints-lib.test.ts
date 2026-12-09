import { describe, expect, test } from "bun:test";
import type { Credential, Model } from "../src/api/types";
import {
  assumedWindow,
  checksInOrder,
  draftOfEndpoint,
  emptyEndpointDraft,
  endpointAddressLooksValid,
  endpointImagesOn,
  endpointModelsOf,
  endpointReady,
  modelsShown,
  modelUnpriced,
  parseContextWindow,
  parsePrice,
  pricesProblem,
  updateEndpointDraft,
  withChecks,
  withListedModels,
  withoutModel,
  withTypedModel,
} from "../src/lib/endpoints";
import { keyRuns, modelChoices, modelOnKey } from "../src/lib/providers";

describe("the endpoint form", () => {
  test("a search shows the models ticked when it began first, whatever is typed, then the others that match", () => {
    const models = ["qwen-8b", "deepseek-v4", "qwen-32b", "kimi-k2"].map((id) => ({ id }));
    const pinned = new Set(["deepseek-v4"]);
    expect(modelsShown(models, " QWEN ", pinned).map((m) => m.id)).toEqual(["deepseek-v4", "qwen-8b", "qwen-32b"]);
    expect(modelsShown(models, "", pinned).map((m) => m.id)).toEqual(["deepseek-v4", "qwen-8b", "qwen-32b", "kimi-k2"]);
    expect(modelsShown(models, "zzz", new Set())).toEqual([]);
  });

  test("a save's tests go into the key's models, as the server keeps them", () => {
    const key: Pick<Credential, "id" | "endpoint"> = {
      id: "k",
      endpoint: { style: "openai", baseURL: "https://api.example.com/v1", models: [{ id: "a" }, { id: "b" }] },
    };
    const bare: Pick<Credential, "id" | "endpoint"> = { id: "k" };
    expect(withChecks(key, [{ model: "b", check: "ok" }]).endpoint?.models).toEqual([
      { id: "a" },
      { id: "b", check: "ok" },
    ]);
    expect(withChecks(bare, [{ model: "b", check: "ok" }])).toEqual({ id: "k" });
  });

  test("a model taken off leaves the others as they were", () => {
    const d = withListedModels(emptyEndpointDraft(), [{ id: "a" }, { id: "b" }]);
    expect(withoutModel(d, "a").models.map((m) => m.id)).toEqual(["b"]);
    expect(d.models).toHaveLength(2);
  });

  test("listed models start off, typed ones on; a typed id that isn't one is refused", () => {
    let d = withListedModels({ ...emptyEndpointDraft(), name: "GW", baseURL: "https://gw.example/v1" }, [
      { id: "a" },
      { id: "b" },
    ]);
    expect(d.models.map((m) => [m.id, m.on])).toEqual([
      ["a", false],
      ["b", false],
    ]);
    expect(endpointReady(d)).toBe(false);
    expect(withTypedModel(d, "bad id")).toBeNull();
    d = withTypedModel(d, " b ") ?? d;
    d = withTypedModel(d, "c:7b") ?? d;
    expect(d.models.filter((m) => m.on).map((m) => m.id)).toEqual(["b", "c:7b"]);
    // Listing again keeps what was chosen.
    d = withListedModels(d, [{ id: "b" }, { id: "d" }]);
    expect(d.models.map((m) => m.id)).toEqual(["a", "b", "c:7b", "d"]);
    expect(endpointReady(d)).toBe(true);
  });

  test("pictures: a list that says so ticks the box, a typed model starts without it, the admin's choice is kept", () => {
    let d = withListedModels(emptyEndpointDraft(), [{ id: "vl", images: true }, { id: "txt" }]);
    expect(d.models.map((m) => [m.id, m.images])).toEqual([
      ["vl", true],
      ["txt", false],
    ]);
    d = withTypedModel(d, "typed") ?? d;
    expect(d.models.find((m) => m.id === "typed")?.images).toBe(false);
    d = { ...d, models: d.models.map((m) => (m.id === "vl" ? { ...m, on: true, images: false } : m)) };
    d = withListedModels(d, [{ id: "vl", images: true }]);
    expect(d.models.find((m) => m.id === "vl")?.images).toBe(false);
    d = { ...d, models: d.models.map((m) => (m.id === "txt" ? { ...m, on: true, images: true } : m)) };
    expect(endpointModelsOf(d)).toEqual([
      { id: "vl", images: false },
      { id: "txt", images: true },
      { id: "typed", images: false },
    ]);
    expect(endpointImagesOn("anthropic", { id: "claude-sonnet-5-5" })).toBe(true);
    expect(endpointImagesOn("anthropic", { id: "claude-sonnet-5-5", images: false })).toBe(false);
  });

  test("prices: both or neither, a comma reads as a point, junk is refused", () => {
    expect(parsePrice("")).toBeUndefined();
    expect(parsePrice("0,5")).toBe(0.5);
    expect(parsePrice("1.25")).toBe(1.25);
    expect(parsePrice("-1")).toBeNull();
    expect(parsePrice("abc")).toBeNull();
    expect(pricesProblem({ input: "1", output: "" })).toBe("both");
    expect(pricesProblem({ input: "x", output: "1" })).toBe("invalid");
    const d = {
      models: [
        { id: "a", on: true, input: "1", output: "2", context: "" },
        { id: "b", on: true, input: "", output: "", context: "" },
        { id: "c", on: false, input: "x", output: "", context: "" },
      ],
    };
    expect(endpointModelsOf(d)).toEqual([{ id: "a", prices: { input: 1, output: 2 } }, { id: "b" }]);
    expect(endpointModelsOf({ models: [{ id: "a", on: true, input: "1", output: "", context: "" }] })).toBeNull();
    expect(endpointModelsOf({ models: [] })).toBeNull();
  });

  test("a context window: typed in tokens, 200k or 1M; empty is none; out of range or junk is refused", () => {
    expect(parseContextWindow("")).toBeUndefined();
    expect(parseContextWindow("32768")).toBe(32_768);
    expect(parseContextWindow(" 128 k ")).toBe(128_000);
    expect(parseContextWindow("1M")).toBe(1_000_000);
    expect(parseContextWindow("1,048,576")).toBe(1_048_576);
    expect(parseContextWindow("1.5m")).toBe(1_500_000);
    expect(parseContextWindow("100")).toBeNull();
    expect(parseContextWindow("20M")).toBeNull();
    expect(parseContextWindow("lots")).toBeNull();
  });

  test("a model's window: typed first, else what its list named (kept on save), else the catalog's by its name", () => {
    let d = withListedModels(emptyEndpointDraft(), [
      { id: "cc/claude-opus-5-5" },
      { id: "qwen3-32b", contextWindow: 32_768 },
      { id: "llama-4" },
    ]);
    expect(d.models.map(assumedWindow)).toEqual([1_000_000, 32_768, undefined]);
    d = { ...d, models: d.models.map((m) => ({ ...m, on: true })) };
    expect(endpointModelsOf(d)).toEqual([
      { id: "cc/claude-opus-5-5", images: false },
      { id: "qwen3-32b", contextWindow: 32_768, images: false },
      { id: "llama-4", images: false },
    ]);
    d = { ...d, models: d.models.map((m) => (m.id === "llama-4" ? { ...m, context: "128k" } : m)) };
    expect(endpointModelsOf(d)?.at(-1)).toEqual({ id: "llama-4", contextWindow: 128_000, images: false });
    // A list fetched again keeps what was typed and learns a window it names now.
    d = withListedModels(d, [{ id: "cc/claude-opus-5-5", contextWindow: 400_000, images: false }]);
    expect(d.models.map((m) => [m.id, m.context, assumedWindow(m)])).toEqual([
      ["cc/claude-opus-5-5", "", 400_000],
      ["qwen3-32b", "", 32_768],
      ["llama-4", "128k", undefined],
    ]);
    expect(endpointModelsOf({ models: [{ ...d.models[0], context: "huge" } as (typeof d.models)[0]] })).toBeNull();
    // A saved window comes back as typed.
    expect(
      draftOfEndpoint("GW", {
        style: "openai",
        baseURL: "https://gw.example/v1",
        models: [{ id: "q", contextWindow: 65_536 }],
      }).models[0]?.context,
    ).toBe("65536");
  });

  test("changing the endpoint address or protocol discards discovered windows and keeps typed windows", () => {
    const draft = withListedModels({ ...emptyEndpointDraft(), baseURL: "https://old.example/v1" }, [
      { id: "listed", contextWindow: 8192 },
      { id: "manual", contextWindow: 4096 },
    ]);
    draft.models = draft.models.map((m) => ({ ...m, on: true, context: m.id === "manual" ? "32k" : "" }));
    expect(endpointModelsOf(updateEndpointDraft(draft, { name: "Renamed" }))?.[0]?.contextWindow).toBe(8192);
    for (const patch of [{ baseURL: "https://new.example/v1" }, { style: "anthropic" as const }]) {
      const edited = updateEndpointDraft(draft, patch);
      expect(edited.models.map(assumedWindow)).toEqual([undefined, undefined]);
      expect(endpointModelsOf(edited)?.map((m) => m.contextWindow)).toEqual([undefined, 32_000]);
    }
  });

  test("an address worth sending; a saved endpoint back in the form; results in the form's order", () => {
    expect(endpointAddressLooksValid("http://localhost:11434/v1")).toBe(true);
    expect(endpointAddressLooksValid("gw.example")).toBe(false);
    const d = draftOfEndpoint("GW", {
      style: "anthropic",
      baseURL: "https://gw.example/anthropic",
      models: [
        { id: "x", prices: { input: 1, output: 3 } },
        { id: "y", images: true },
      ],
    });
    expect(d.models).toEqual([
      { id: "x", on: true, input: "1", output: "3", context: "" },
      { id: "y", on: true, input: "", output: "", context: "", images: true },
    ]);
    expect(
      checksInOrder(d, [
        { model: "y", check: "failed", error: "nope" },
        { model: "x", check: "ok" },
      ]).map((c) => c.model),
    ).toEqual(["x", "y"]);
  });
});

describe("endpoint models in the pickers", () => {
  const cred = (id: string, provider = "custom"): Credential => ({
    id,
    provider,
    label: "GW",
    keyHint: "",
    createdAt: "2026-11-04T00:00:00Z",
    revokedAt: null,
  });
  const models: Model[] = [
    {
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      provider: "anthropic",
      inputUsdPerMTok: 2,
      outputUsdPerMTok: 10,
    },
    {
      id: "custom:c1:llama",
      label: "llama",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId: "c1", name: "OpenGateway" },
      unpriced: true,
    },
    {
      id: "custom:c2:other",
      label: "other",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId: "c2", name: "Elsewhere" },
    },
  ];

  test("under the endpoint's name, only this workspace's live endpoints", () => {
    const groups = modelChoices(models, [cred("c1"), cred("k", "anthropic")], false);
    expect(groups.map(([g]) => g)).toEqual(["anthropic", "OpenGateway"]);
    expect(groups[1]?.[1][0]?.available).toBe(true);
    expect(modelChoices(models, [{ ...cred("c1"), revokedAt: "2026-11-04T00:00:00Z" }], false).map(([g]) => g)).toEqual(
      ["anthropic"],
    );
  });

  test("an endpoint's model runs on its own key only; the budget's note for an unpriced one", () => {
    expect(keyRuns(cred("c1"), "custom:c1:llama", models)).toBe(true);
    expect(keyRuns(cred("c1"), "auto", models)).toBe(false);
    expect(keyRuns(cred("k", "anthropic"), "auto", models)).toBe(true);
    expect(keyRuns(cred("c2"), "custom:c1:llama", models)).toBe(false);
    expect(modelUnpriced(models, "custom:c1:llama")).toBe(true);
    expect(modelUnpriced(models, "custom:c2:other")).toBe(false);
    expect(modelUnpriced(undefined, "custom:c1:llama")).toBe(false);
  });

  test("the model a key saves with: an endpoint's own, never Automático, keeping a pinned one it offers", () => {
    // Real credential ids: only these parse as `custom:<credential>:<model>`.
    const a = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const b = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const endpointKey = (id: string, own: { id: string; check?: "ok" | "no_tools" | "failed" }[]): Credential => ({
      ...cred(id),
      endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: own },
    });
    const listed: Model[] = [
      ...models,
      { ...models[1], id: `custom:${a}:llama`, endpoint: { credentialId: a, name: "OpenGateway" } } as Model,
      { ...models[1], id: `custom:${b}:first`, endpoint: { credentialId: b, name: "Elsewhere" } } as Model,
      { ...models[1], id: `custom:${b}:llama`, endpoint: { credentialId: b, name: "Elsewhere" } } as Model,
    ];
    // A model that already runs on the key is left alone.
    expect(modelOnKey(cred(a), `custom:${a}:llama`, listed)).toEqual({});
    expect(modelOnKey(cred("k", "anthropic"), "auto", listed)).toEqual({});
    // Another line's model: Automático on a catalog key (it follows the key), the endpoint's own on an endpoint key.
    expect(modelOnKey(cred("k", "anthropic"), `custom:${a}:llama`, listed)).toEqual({ model: "auto" });
    expect(modelOnKey(endpointKey(b, [{ id: "other" }]), `custom:${a}:llama`, listed)).toEqual({
      model: `custom:${b}:other`,
    });
    // A pinned model this endpoint offers too stays, even when it isn't the one it would pick.
    expect(
      modelOnKey(endpointKey(b, [{ id: "first", check: "ok" }, { id: "llama" }]), `custom:${a}:llama`, listed),
    ).toEqual({ model: `custom:${b}:llama` });
    // The key without its endpoint: the models listed for it, the pinned one kept there too.
    expect(modelOnKey(cred(b), `custom:${a}:llama`, listed)).toEqual({ model: `custom:${b}:llama` });
    expect(modelOnKey(cred(b), "claude-sonnet-5-5", listed)).toEqual({ model: `custom:${b}:first` });
    // Nothing known of its models: Automático, which the server pins to one of the endpoint's.
    expect(modelOnKey(cred(b), "claude-sonnet-5-5", models)).toEqual({ model: "auto" });
    // Best last test first: ok, then never tested, then no tools, then failed.
    const pick = (own: { id: string; check?: "ok" | "no_tools" | "failed" }[]) =>
      modelOnKey(endpointKey(b, own), "auto", listed);
    expect(
      pick([
        { id: "slow", check: "failed" },
        { id: "good", check: "ok" },
      ]),
    ).toEqual({ model: `custom:${b}:good` });
    expect(pick([{ id: "slow", check: "failed" }, { id: "new" }])).toEqual({ model: `custom:${b}:new` });
    expect(
      pick([
        { id: "slow", check: "failed" },
        { id: "chat", check: "no_tools" },
      ]),
    ).toEqual({ model: `custom:${b}:chat` });
  });
});
