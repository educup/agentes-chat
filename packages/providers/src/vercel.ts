import { createAnthropicProvider } from "./anthropic";
import { type ModelInfo, modelInfo, setListedModels, type TokenPrices } from "./catalog";
import { createOpenRouterProvider, reasoningFor } from "./openrouter";
import { type ModelProvider, type ModelResult, ProviderError } from "./types";
import {
  VERCEL_API,
  VERCEL_MODEL_SLUG,
  VERCEL_PROVIDER_SLUG,
  type VercelRouting,
  type VercelRoutingPolicy,
  type VercelUsage,
  type VercelWireOptions,
  vercelFetch,
  vercelModelOf,
} from "./vercel-wire";

export type { VercelRouting, VercelRoutingPolicy, VercelUsage } from "./vercel-wire";
export { isVercelModel, VERCEL_API, VERCEL_MODEL_SLUG, VERCEL_PROVIDER_SLUG, vercelModelOf } from "./vercel-wire";

type Raw = Record<string, unknown>;
const object = (v: unknown): Raw | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : undefined;
const rows = (v: unknown, limit = 64): unknown[] => (Array.isArray(v) ? v.slice(0, limit) : []);
const strings = (v: unknown): string[] => rows(v).filter((s): s is string => typeof s === "string");
const slug = (v: unknown): v is string => typeof v === "string" && VERCEL_MODEL_SLUG.test(v);
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,192}$/;
export const VERCEL_UNKNOWN_MODEL = "vercel:unknown";
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const MAX_MODELS = 2_000;
const EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"];
const PRICE_KEYS = {
  input: "input",
  output: "output",
  cacheRead: "input_cache_read",
  cacheWrite: "input_cache_write",
} as const;

function usd(v: unknown, max: number): number | undefined {
  if (typeof v !== "number" && !(typeof v === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v))) return;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
}

function nano(v: unknown, multiplier: number): number | undefined {
  const n = usd(v, 0.01);
  return n === undefined ? undefined : Math.ceil(Math.round(n * multiplier * 1e12) / 1000);
}

function pricingOf(data: unknown): Pick<ModelInfo, "prices" | "longContext"> | undefined {
  const p = object(data);
  if (!p) return;
  // The public list can put a time-dependent multiplier on the standard tier. Reserve at its highest rate.
  const multiplier = Math.max(1, usd(object(p.peak_pricing)?.multiplier, 100) ?? 1);
  const rateOf = (value: unknown) => nano(value, multiplier);
  const input = rateOf(p.input);
  const output = rateOf(p.output);
  if (input === undefined || output === undefined) return;
  const prices: TokenPrices = {
    input,
    output,
    cacheRead: rateOf(p.input_cache_read) ?? input,
    cacheWrite: rateOf(p.input_cache_write) ?? input,
  };
  const long = { ...prices };
  let threshold = Infinity;
  // Vercel's tiers start at an inclusive prompt size. The catalog has a single exclusive breakpoint.
  for (const key of Object.keys(PRICE_KEYS) as (keyof TokenPrices)[]) {
    const tiers = p[`${PRICE_KEYS[key]}_tiers`];
    if (Array.isArray(tiers) && tiers.length > 64) return;
    for (const row of rows(tiers)) {
      const tier = object(row);
      const rate = rateOf(tier?.cost);
      if (!tier || !integer(tier.min) || tier.min < 0 || rate === undefined) continue;
      if (tier.min === 0) prices[key] = Math.max(prices[key], rate);
      else threshold = Math.min(threshold, tier.min);
      long[key] = Math.max(long[key], rate);
    }
  }
  if (p.input_cache_read === undefined && p.input_cache_read_tiers === undefined) long.cacheRead = long.input;
  if (p.input_cache_write === undefined && p.input_cache_write_tiers === undefined) long.cacheWrite = long.input;
  return {
    prices,
    ...(Number.isFinite(threshold) ? { longContext: { aboveInputTokens: threshold - 1, prices: long } } : {}),
  };
}

export function parseVercelModels(body: unknown): Record<string, ModelInfo> {
  const models: Record<string, ModelInfo> = {};
  for (const raw of rows(object(body)?.data, MAX_MODELS)) {
    const m = object(raw);
    if (m?.type !== "language" || !slug(m.id) || m.id.startsWith("vmc/")) continue;
    const tags = strings(m.tags);
    if (!tags.includes("tool-use") || !integer(m.context_window) || m.context_window < 32_000) continue;
    if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 120) continue;
    const pricing = pricingOf(m.pricing);
    if (!pricing) continue;
    const options = rows(m.reasoning_options).map(object);
    const values = options.flatMap((option) => (option?.type === "effort" ? strings(option.values) : []));
    const efforts = EFFORTS.filter((effort) => values.includes(effort));
    const aliases = strings(m.aliases).filter((alias) => ALIAS.test(alias));
    const images = strings(object(m.modalities)?.input).includes("image") || tags.includes("vision");
    const id = `vercel:${m.id}`;
    if (Object.hasOwn(models, id)) continue;
    models[id] = {
      provider: "vercel",
      label: m.name,
      ...(aliases.length ? { vercelAliases: aliases } : {}),
      ...pricing,
      serverSideFallback: false,
      contextWindow: m.context_window,
      ...(integer(m.max_tokens) && m.max_tokens > 0 && m.max_tokens <= m.context_window
        ? { maxOutputTokens: m.max_tokens }
        : {}),
      ...(images ? { images: true } : {}),
      ...(!tags.includes("structured-output") ? { structuredOutput: false } : {}),
      ...(efforts.length
        ? { reasoning: true, efforts, leastThinking: efforts.includes("none") ? "off" : "minimal" }
        : {}),
      pick: false,
    };
  }
  return models;
}

let http: typeof fetch | null = null;
let readAt = 0;
let failedAt = 0;
let reading: Promise<void> | null = null;
const RETRY_MS = 60_000;
const LIST_TTL_MS = 60 * RETRY_MS;
export const VERCEL_PRICES_MAX_AGE_MS = 24 * LIST_TTL_MS;
export const VERCEL_CATALOG_MAX_BYTES = 4 * 1024 * 1024;
const ENDPOINT_MAX_BYTES = 512 * 1024;

interface ServingEndpoint {
  provider: string;
  aliases: string[];
}
type Endpoints = { endpoints: ServingEndpoint[]; at: number };
const endpoints = new Map<string, Promise<Endpoints>>();

export function enableVercelModels(fetcher: typeof fetch | null) {
  http = fetcher ? vercelFetch(fetcher) : null;
  endpoints.clear();
}

export function setVercelModels(models: Record<string, ModelInfo>, at = Date.now()) {
  setListedModels(models, "vercel");
  readAt = at;
  failedAt = 0;
}

export const vercelListed = () => readAt > 0 && Date.now() - readAt < VERCEL_PRICES_MAX_AGE_MS;

async function catalogJson(fetcher: typeof fetch, path: string, maxBytes: number) {
  const response = await fetcher(`${VERCEL_API}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Invalid Vercel AI Gateway catalog response");
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      await reader.cancel();
      throw new Error("Vercel AI Gateway catalog response is too large");
    }
    bytes.set(value, size);
    size += value.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))) as unknown;
}

function refresh(fetcher: typeof fetch): Promise<void> {
  reading ??= Promise.resolve().then(async () => {
    try {
      const models = parseVercelModels(await catalogJson(fetcher, "/v1/models", VERCEL_CATALOG_MAX_BYTES));
      if (Object.keys(models).length === 0) throw new Error("Vercel AI Gateway listed no model we can use");
      setVercelModels(models);
    } catch {
      failedAt = Date.now();
    } finally {
      reading = null;
    }
  });
  return reading;
}

export async function ensureVercelModels(model?: string): Promise<void> {
  const now = Date.now();
  if (!vercelListed()) setListedModels({}, "vercel");
  if (!http || now - failedAt < RETRY_MS) return;
  if (!vercelListed() || (model && !modelInfo(model) && now - readAt > RETRY_MS)) return refresh(http);
  if (now - readAt > LIST_TTL_MS) void refresh(http);
}

function routingUnavailable() {
  const error = new ProviderError("could not reach provider", true);
  error.provider = "Vercel AI Gateway";
  return error;
}

async function servingEndpoints(id: string): Promise<ServingEndpoint[]> {
  let entry = endpoints.get(id);
  if (entry && Date.now() - (await entry).at >= LIST_TTL_MS) {
    if (endpoints.get(id) === entry) endpoints.delete(id);
    entry = endpoints.get(id);
  }
  if (!entry) {
    const fetcher = http;
    if (!fetcher) throw routingUnavailable();
    entry = catalogJson(fetcher, `/v1/models/${id}/endpoints`, ENDPOINT_MAX_BYTES)
      .then((body) => ({
        endpoints: rows(object(object(body)?.data)?.endpoints).flatMap((raw) => {
          const endpoint = object(raw);
          const provider = endpoint?.provider_name;
          if (
            !endpoint ||
            typeof provider !== "string" ||
            !VERCEL_PROVIDER_SLUG.test(provider) ||
            (endpoint.status !== undefined && endpoint.status !== 0)
          )
            return [];
          const named = typeof endpoint.name === "string" ? endpoint.name.split(" | ", 2)[1] : undefined;
          const aliases = [named, endpoint.model_id, endpoint.provider_model_id].filter(
            (alias): alias is string => typeof alias === "string" && ALIAS.test(alias),
          );
          // Endpoint names can use the maker's namespace even when responses use the serving provider's.
          for (const alias of [id, ...aliases]) {
            const at = alias.indexOf("/");
            if (at >= 0) aliases.push(`${provider}/${alias.slice(at + 1)}`);
          }
          return [{ provider, aliases }];
        }),
        at: Date.now(),
      }))
      .catch(() => {
        if (endpoints.get(id) === entry) endpoints.delete(id);
        throw routingUnavailable();
      });
    if (endpoints.size >= MAX_MODELS) {
      const oldest = endpoints.keys().next().value;
      if (oldest !== undefined) endpoints.delete(oldest);
    }
    endpoints.set(id, entry);
  }
  return (await entry).endpoints;
}

// Gateway model namespaces mostly match their maker's serving provider id. The endpoint list must confirm it either way.
const MAKER_IDS = new Map([["spacexai", "xai"]]);

/** Capture every catalog row before loading the endpoints. An in-flight call keeps these prices through settlement. */
export async function vercelRoutingFor(model: string, policy?: VercelRoutingPolicy): Promise<VercelRouting> {
  if (!vercelListed()) throw routingUnavailable();
  const primary = vercelModelOf(model);
  const info = modelInfo(model);
  if (!primary || !info) throw new ProviderError("This model is not listed by Vercel AI Gateway", false);
  const rule = policy?.models?.[primary];
  const fallbacks = (rule?.fallbacks ?? []).map((slug) => {
    const id = `vercel:${slug}`;
    const listed = modelInfo(id);
    if (
      !listed ||
      !vercelModelOf(id) ||
      id === model ||
      (info.images && !listed.images) ||
      (info.structuredOutput !== false && listed.structuredOutput === false)
    )
      throw new ProviderError(`${id} isn't a compatible fallback for ${model}`, false);
    return { id, info: listed };
  });
  const maker = primary.slice(0, primary.indexOf("/"));
  const only = rule?.only?.slice() ?? [MAKER_IDS.get(maker) ?? maker];
  const endpointsByModel = await Promise.all(
    [primary, ...fallbacks.map(({ id }) => id.slice(7))].map(servingEndpoints),
  );
  const providers = endpointsByModel.map((endpoints) => endpoints.map(({ provider }) => provider));
  const aliases = (info: ModelInfo, at: number) => [
    ...(info.vercelAliases ?? []),
    ...(endpointsByModel[at] ?? [])
      .filter(({ provider }) => only.includes(provider))
      .flatMap((endpoint) => endpoint.aliases),
  ];
  if (only.some((id) => !providers.some((allowed) => allowed.includes(id))))
    throw new ProviderError(
      "The Vercel AI Gateway allowlist includes a provider that serves none of these models",
      false,
    );
  if (providers.some((allowed) => !only.some((provider) => allowed.includes(provider))))
    throw new ProviderError("The Vercel AI Gateway allowlist must cover the primary model and every fallback", false);
  return {
    models: [
      { id: model, info, aliases: aliases(info, 0) },
      ...fallbacks.map((entry, index) => ({ ...entry, aliases: aliases(entry.info, index + 1) })),
    ],
    providerOptions: {
      gateway: {
        only,
        ...(fallbacks.length ? { models: fallbacks.map(({ id }) => id.slice(7)) } : {}),
        ...(policy?.zeroDataRetention === true ? { zeroDataRetention: true } : {}),
      },
    },
  };
}

function amount(value: unknown): number | undefined {
  const n = usd(value, Number.MAX_SAFE_INTEGER / 1e9);
  return n === undefined ? undefined : Math.round(n * 1e9);
}

function usageOf(value: unknown): { model?: string; usage?: VercelUsage } {
  const event = object(value);
  const meta = object(event?.providerMetadata ?? event?.provider_metadata);
  const gateway = object(meta?.gateway);
  if (!gateway) return {};
  const routing = object(gateway.routing);
  const success = rows(routing?.modelAttempts)
    .map(object)
    .find((attempt) => attempt?.success === true);
  const model = success?.canonicalSlug ?? routing?.canonicalSlug;
  const provider = routing?.finalProvider;
  const costNanoUsd = amount(gateway.cost);
  const marketCostNanoUsd = amount(gateway.marketCost);
  const usage: VercelUsage = {
    ...(typeof provider === "string" && VERCEL_PROVIDER_SLUG.test(provider) ? { finalProvider: provider } : {}),
    ...(costNanoUsd !== undefined ? { costNanoUsd } : {}),
    ...(marketCostNanoUsd !== undefined ? { marketCostNanoUsd } : {}),
    ...(typeof gateway.isByok === "boolean" ? { isByok: gateway.isByok } : {}),
  };
  return { ...(typeof model === "string" ? { model } : {}), ...(Object.keys(usage).length ? { usage } : {}) };
}

export function createVercelProvider(options: { fetch?: typeof fetch; maxRetries?: number } = {}): ModelProvider {
  return {
    id: "vercel",
    async stream(request, { apiKey, gateway, vercelRouting, onDelta, onNote }) {
      const routing = vercelRouting ?? (await vercelRoutingFor(request.model, gateway));
      const [primary] = routing.models;
      const model = vercelModelOf(request.model);
      if (primary.id !== request.model || !model)
        throw new ProviderError("Invalid Vercel AI Gateway routing snapshot", false);
      const reasoning = reasoningFor(request.effort, primary.info);
      let usedModel: string | undefined;
      let returnedModel: string | undefined;
      let gatewayUsage: VercelUsage | undefined;
      const vercel: VercelWireOptions = {
        info: primary.info,
        // Cross-model translation cannot assume the fallback accepts this effort.
        ...(routing.models.length === 1 && reasoning && "effort" in reasoning
          ? { reasoningEffort: reasoning.effort }
          : {}),
        providerOptions: routing.providerOptions,
        onEvent(event) {
          const parsed = usageOf(event);
          if (parsed.model !== undefined) usedModel = parsed.model;
          const responseModel = object(event)?.model;
          if (typeof responseModel === "string") returnedModel = responseModel;
          if (parsed.usage) gatewayUsage = { ...gatewayUsage, ...parsed.usage };
        },
      };
      const servedModel = () => {
        if (usedModel !== undefined) {
          return routing.models.find(({ id }) => id.slice(7) === usedModel)?.id ?? VERCEL_UNKNOWN_MODEL;
        }
        const exact = routing.models.find(({ id }) => id.slice(7) === returnedModel);
        if (exact) return exact.id;
        const matches = routing.models.filter(
          ({ id, aliases }) => returnedModel && (id.split("/")[1] === returnedModel || aliases.includes(returnedModel)),
        );
        return matches.length === 1 ? (matches[0]?.id ?? VERCEL_UNKNOWN_MODEL) : VERCEL_UNKNOWN_MODEL;
      };
      const transport = { fetch: vercelFetch(options.fetch ?? fetch, apiKey), maxRetries: options.maxRetries, vercel };
      const inner = model.startsWith("anthropic/")
        ? createAnthropicProvider({ ...transport, id: "vercel", baseURL: VERCEL_API })
        : createOpenRouterProvider({ ...transport, compatible: { id: "vercel", baseURL: `${VERCEL_API}/v1` } });
      let result: ModelResult;
      try {
        result = await inner.stream({ ...request, model }, { apiKey, onDelta, onNote });
      } catch (error) {
        if (error instanceof ProviderError && error.partial)
          error.partial.vercel = { model: servedModel(), usage: gatewayUsage };
        throw error;
      }
      return { ...result, model: servedModel(), ...(gatewayUsage ? { gatewayUsage } : {}) };
    },
  };
}
