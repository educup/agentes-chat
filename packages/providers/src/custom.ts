import OpenAI from "openai";
import { createAnthropicProvider } from "./anthropic";
import { endpointWindowWithin, modelInfo, parseCustomModel } from "./catalog";
import { openAIImages } from "./openai";
import { createOpenRouterProvider } from "./openrouter";
import { type Endpoint, type ModelProvider, type ModelResult, ProviderError } from "./types";

/** The APIs a workspace's own endpoint may speak (a gateway, Ollama, vLLM, LM Studio, LiteLLM…). */
export type EndpointStyle = Endpoint["style"];
export const ENDPOINT_STYLES = ["openai", "anthropic"] as const satisfies readonly EndpointStyle[];

const LIST_TIMEOUT_MS = 10_000;
const LIST_MAX_BYTES = 2_000_000;
const MAX_LISTED = 500;
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

/** A model an endpoint lists, with its context window when the list names one. */
export interface EndpointListedModel {
  id: string;
  label?: string;
  contextWindow?: number;
  images?: true;
}

/**
 * Whether a list's row says its model reads pictures, where the list says it at all: OpenRouter's shape
 * (`architecture.input_modalities`, other gateways copy it), Venice's (`model_spec.capabilities.supportsVision`) or a
 * flat `supports_vision`. Most lists say nothing (OpenAI's, vLLM's, Ollama's): the admin marks the model (ADR 0146 §7).
 */
function listedReadsImages(r: Raw): boolean {
  const inputs = obj(r.architecture)?.input_modalities;
  if (Array.isArray(inputs) && inputs.includes("image")) return true;
  if (obj(obj(r.model_spec)?.capabilities)?.supportsVision === true) return true;
  return r.supports_vision === true;
}

/**
 * The model ids an endpoint lists: `{ data: [{ id }] }` (OpenAI's and Anthropic's `GET /v1/models`, LiteLLM, vLLM,
 * LM Studio, Ollama's `/v1`), or Ollama's own `{ models: [{ model | name }] }`, with `images` where the row says the
 * model reads pictures (`listedReadsImages`). Outside data: ids that don't look like one are dropped, repeats too,
 * at most 500.
 */
export function parseEndpointModels(body: unknown): EndpointListedModel[] {
  const root = obj(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const seen = new Set<string>();
  const out: EndpointListedModel[] = [];
  for (const row of rows) {
    const r = obj(row);
    const id = r && [r.id, r.model, r.name].find((v): v is string => typeof v === "string");
    if (!id || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = r.display_name;
    const window = windowOfRow(r);
    out.push({
      id,
      ...(typeof name === "string" && name.trim() && name.length <= 120 ? { label: name.trim() } : {}),
      ...(window ? { contextWindow: window } : {}),
      ...(listedReadsImages(r) ? { images: true as const } : {}),
    });
    if (out.length >= MAX_LISTED) break;
  }
  return out;
}

const positive = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);

/**
 * The context window a model list's row names: `context_length` (OpenRouter, LiteLLM, many gateways),
 * `context_window`, vLLM's `max_model_len`, `max_context_length`, Google's `inputTokenLimit`, LiteLLM's
 * `max_input_tokens`, or the same under `top_provider`. Undefined when it names none in range.
 */
function windowOfRow(row: Raw): number | undefined {
  const top = obj(row.top_provider);
  return [
    row.context_length,
    row.context_window,
    row.max_model_len,
    row.max_context_length,
    row.inputTokenLimit,
    row.max_input_tokens,
    top?.context_length,
  ]
    .map(endpointWindowWithin)
    .find((v) => v !== undefined);
}

/**
 * The most output tokens `model` takes, as an endpoint's model list tells it: its own output limit (`max_output_tokens`,
 * `max_completion_tokens`, a router's `top_provider.max_completion_tokens`, Anthropic's `max_tokens`, Google's
 * `outputTokenLimit`), else a quarter of the window it names (`context_length`, vLLM's `max_model_len`…), since prompt
 * and output share it. Null when the list doesn't name the model or says neither.
 */
export function endpointOutputLimit(body: unknown, model: string): number | null {
  const root = obj(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const row = rows.map(obj).find((r) => r && [r.id, r.model, r.name].includes(model));
  if (!row) return null;
  const out =
    positive(row.max_output_tokens) ??
    positive(row.max_completion_tokens) ??
    positive(obj(row.top_provider)?.max_completion_tokens) ??
    positive(row.max_tokens) ??
    positive(row.output_token_limit) ??
    positive(row.outputTokenLimit);
  if (out) return out;
  const window =
    positive(row.context_length) ??
    positive(row.context_window) ??
    positive(row.max_model_len) ??
    positive(row.max_context_length);
  return window ? Math.floor(window / 4) : null;
}

/** A response's body as JSON, read up to `max` bytes: a longer one fails. */
async function cappedJson(res: Response, max: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ProviderError("the model list is too large", false);
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

/**
 * An endpoint's model list, with the key: `GET {baseURL}/models` for Chat Completions, `GET {baseURL}/v1/models` for
 * Anthropic Messages. Ten seconds and 2 MB at most. A refusal or an unreadable answer throws a `ProviderError` whose
 * message the admin reads.
 */
export async function listEndpointModels(
  endpoint: Endpoint,
  apiKey: string,
  http: typeof fetch,
): Promise<EndpointListedModel[]> {
  return parseEndpointModels(await endpointModelList(endpoint, apiKey, http));
}

/** An endpoint's `GET /models` body (`listEndpointModels`). */
async function endpointModelList(
  endpoint: Endpoint,
  apiKey: string,
  http: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  const url = endpoint.style === "anthropic" ? `${endpoint.baseURL}/v1/models` : `${endpoint.baseURL}/models`;
  const headers: Record<string, string> =
    endpoint.style === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01", accept: "application/json" }
      : { authorization: `Bearer ${apiKey}`, accept: "application/json" };
  let res: Response;
  try {
    const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
    res = await http(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    throw new ProviderError(`could not reach provider: ${(error as Error).message}`, true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError(`the provider answered ${res.status}`, false, res.status);
  }
  try {
    return await cappedJson(res, LIST_MAX_BYTES);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("could not read the model list", false);
  }
}

/** A reply's ceilings: a server people pointed us at (stuck, or hostile) can't fill this process's memory or hold a worker. */
export const ENDPOINT_REPLY_MAX_BYTES = 32_000_000;
export const ENDPOINT_CALL_TIMEOUT_MS = 20 * 60_000;

/** `http` with each exchange bounded: done within `timeoutMs` (the body streamed included), its body within `maxBytes`. */
export function boundedFetch(
  http: typeof fetch = fetch,
  limits = { maxBytes: ENDPOINT_REPLY_MAX_BYTES, timeoutMs: ENDPOINT_CALL_TIMEOUT_MS },
): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const res = await http(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    if (!res.body) return res;
    let total = 0;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > limits.maxBytes) controller.error(new ProviderError("the endpoint's reply is too large", false));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}

/** `http` with `headers` set on every request, over what the SDK set itself (its own User-Agent). */
export const withHeaders = (http: typeof fetch, headers: Record<string, string>): typeof fetch =>
  ((input: string | URL | Request, init: RequestInit = {}) => {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    return http(input, { ...init, headers: merged });
  }) as typeof fetch;

/**
 * What OpenCode's gateway asks of a client that isn't OpenCode itself (opencode.ai/v2/docs/console/go, "Where can I
 * use it", read 2026-11-07): its own User-Agent, never an SDK's, and a stable session id per conversation in
 * `x-opencode-session`. Its Go plan refuses a call without them ("400 Request is missing x-opencode-session"). Null
 * for any other endpoint.
 */
export function endpointHeaders(baseURL: string, session: string, version = "dev"): Record<string, string> | null {
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return null;
  }
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
    ? { "user-agent": `agentes.chat/${version}`, "x-opencode-session": session }
    : null;
}

/**
 * Claude reads images wherever it is served (Amazon Bedrock's runtime and Mantle, a gateway): its ids all name it
 * (`global.anthropic.claude-sonnet-5-5`). Another company's model on an Anthropic-compatible endpoint isn't trusted to.
 */
export const legacyEndpointImages = (model: string) => /claude/i.test(model) || modelInfo(model)?.images === true;

/**
 * The adapter for every workspace endpoint, registered once as `custom`: each call names its endpoint
 * (`StreamOptions.endpoint`) and goes through the catalog's own adapters with that address, Anthropic's in its
 * compatible mode or the Chat Completions one OpenRouter uses. The endpoint's model id is sent, the full
 * `custom:` id comes back (so a catalog id it may share is never priced at the catalog's prices), and a cost the
 * server reports is ignored: the admin's prices count. `version`: this server's, in the User-Agent an endpoint that
 * asks for one gets (`endpointHeaders`).
 */
export function createCustomProvider(
  options: { fetch?: typeof fetch; maxRetries?: number; version?: string } = {},
): ModelProvider {
  const bounded = boundedFetch(options.fetch);
  return {
    id: "custom",
    async stream(request, streamOptions): Promise<ModelResult> {
      const { endpoint } = streamOptions;
      const parsed = parseCustomModel(request.model);
      if (!endpoint || !parsed) throw new ProviderError("this model has no endpoint", false);
      const extra = endpointHeaders(endpoint.baseURL, streamOptions.session ?? crypto.randomUUID(), options.version);
      const http = extra ? withHeaders(bounded, extra) : bounded;
      // The admin marked this model as one that reads pictures (ADR 0146 §7): a tool result's pictures go to it.
      const pictures = modelInfo(request.model)?.images;
      const inner =
        endpoint.style === "anthropic"
          ? createAnthropicProvider({
              id: "custom",
              baseURL: endpoint.baseURL,
              compat: {
                toolChoiceAny: false,
                images: pictures === undefined && /claude/i.test(parsed.model),
                pictures,
              },
              fetch: http,
              maxRetries: options.maxRetries,
            })
          : createOpenRouterProvider({
              compatible: { id: "custom", baseURL: endpoint.baseURL, images: pictures },
              fetch: http,
              maxRetries: options.maxRetries,
            });
      const { costNanoUsd: _reported, ...result } = await inner.stream(
        { ...request, model: parsed.model },
        streamOptions,
      );
      return { ...result, model: request.model };
    },
    async outputLimit(model, { apiKey, endpoint, signal }) {
      const parsed = parseCustomModel(model);
      if (!endpoint || !parsed) return null;
      return endpointOutputLimit(await endpointModelList(endpoint, apiKey, bounded, signal), parsed.model);
    },
    /**
     * Pictures from an endpoint that speaks OpenAI's Images API (`/images/generations`, `/images/edits`, ADR 0197):
     * through the same bounded fetch, a picture it answers with as an address read through it too. The workspace
     * prices them (`imageCostNanoUsd`): a cost the server reports is ignored.
     */
    async generateImage(request, { apiKey, endpoint }) {
      if (endpoint?.style !== "openai") throw new ProviderError("this endpoint makes no pictures", false);
      const model = parseCustomModel(request.model)?.model ?? request.model;
      const client = new OpenAI({
        apiKey,
        baseURL: endpoint.baseURL,
        fetch: bounded,
        maxRetries: options.maxRetries ?? 2,
      });
      const fetchUrl = async (url: string) => {
        let res: Response;
        try {
          if (!/^https?:\/\//i.test(url)) throw new Error("not a web address");
          res = await bounded(url, { signal: request.signal });
        } catch {
          throw new ProviderError("could not read the endpoint's picture", true);
        }
        if (!res.ok) throw new ProviderError(`the endpoint answered ${res.status} for its picture`, true, res.status);
        return new Uint8Array(await res.arrayBuffer());
      };
      const { costNanoUsd: _reported, ...result } = await openAIImages(
        client,
        { ...request, model },
        { compatible: true, fetchUrl },
      );
      return result;
    },
  };
}
