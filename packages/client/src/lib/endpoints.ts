import {
  catalogWindowOf,
  ENDPOINT_WINDOW_MAX,
  ENDPOINT_WINDOW_MIN,
  legacyEndpointImages,
} from "@agenteschat/providers/catalog";
import type { EndpointCheck, EndpointCheckResult, EndpointModel, EndpointStyle } from "../api/types";

/**
 * "Outro provedor" (ADR 0146), web and phone: a workspace's own OpenAI- or Anthropic-compatible endpoint (a gateway,
 * Ollama, vLLM, LM Studio, LiteLLM) as the form holds it while an admin fills it in.
 */
export const CUSTOM_PROVIDER = "custom";

export const ENDPOINT_STYLES: readonly EndpointStyle[] = ["openai", "anthropic"];

/**
 * One model of the form: on or off, with its prices as typed (US dollars per million tokens) and its context window
 * as typed (`context`, tokens; empty: `listedWindow`, what the endpoint's list named, else the catalog's).
 */
export interface EndpointModelDraft {
  id: string;
  on: boolean;
  input: string;
  output: string;
  images?: boolean;
  context: string;
  listedWindow?: number;
}

export interface EndpointDraft {
  name: string;
  style: EndpointStyle;
  baseURL: string;
  apiKey: string;
  backgroundTasks?: boolean;
  models: EndpointModelDraft[];
}

/** Older endpoint models keep their prior setting until the admin changes it. */
export function endpointImagesOn(style: EndpointStyle, model: Pick<EndpointModelDraft, "id" | "images">) {
  return model.images ?? (style === "anthropic" && legacyEndpointImages(model.id));
}

export const emptyEndpointDraft = (): EndpointDraft => ({
  name: "",
  style: "openai",
  baseURL: "",
  apiKey: "",
  models: [],
});

/** A different endpoint can list different windows for the same ids. Typed values still belong to the draft. */
export function updateEndpointDraft(draft: EndpointDraft, patch: Partial<EndpointDraft>): EndpointDraft {
  const next = { ...draft, ...patch };
  if (next.style === draft.style && next.baseURL.trim() === draft.baseURL.trim()) return next;
  return { ...next, models: next.models.map(({ listedWindow: _listed, ...model }) => model) };
}

/** The address field's example, as each API's SDK takes it. */
export const endpointBaseExample = (style: EndpointStyle) =>
  style === "anthropic" ? "https://api.example.com/anthropic" : "https://api.example.com/v1";

const MODEL_ID = /^[\w.:/@+-]{1,200}$/;
export const MAX_ENDPOINT_MODELS = 100;

/**
 * The models an endpoint listed, merged in: the ones already there keep their choice, prices and typed window (and
 * learn the window the list names), new ones start off.
 */
export function withListedModels(
  draft: EndpointDraft,
  listed: readonly { id: string; contextWindow?: number; images?: boolean }[],
): EndpointDraft {
  const windows = new Map(listed.flatMap((m) => (m.contextWindow ? [[m.id, m.contextWindow] as const] : [])));
  const have = new Set(draft.models.map((m) => m.id));
  const kept = draft.models.map((m) => {
    const listedWindow = windows.get(m.id);
    return listedWindow ? { ...m, listedWindow } : m;
  });
  const fresh = listed
    .filter((m) => !have.has(m.id))
    .map((m) => ({
      id: m.id,
      on: false,
      input: "",
      output: "",
      context: "",
      images: m.images === true,
      ...(m.contextWindow ? { listedWindow: m.contextWindow } : {}),
    }));
  return { ...draft, models: [...kept, ...fresh] };
}

/** A model id typed by hand, added on; null when it doesn't look like one. Already there: switched on. */
export function withTypedModel(draft: EndpointDraft, typed: string): EndpointDraft | null {
  const id = typed.trim();
  if (!MODEL_ID.test(id)) return null;
  if (draft.models.some((m) => m.id === id))
    return { ...draft, models: draft.models.map((m) => (m.id === id ? { ...m, on: true } : m)) };
  return { ...draft, models: [...draft.models, { id, on: true, input: "", output: "", context: "", images: false }] };
}

export const withoutModel = (draft: EndpointDraft, id: string): EndpointDraft => ({
  ...draft,
  models: draft.models.filter((m) => m.id !== id),
});

/** A typed price: empty is none, a comma reads as the decimal point; null when it isn't a price. */
export function parsePrice(text: string): number | undefined | null {
  const t = text.trim().replace(",", ".");
  if (!t) return undefined;
  const n = Number(t);
  return /^\d+(\.\d+)?$/.test(t) && Number.isFinite(n) && n <= 10_000 ? n : null;
}

/**
 * A typed context window in tokens: empty is none; `200k`, `1m` and `1,000,000` read as you'd expect; null when it
 * isn't one between 1,024 and 10M tokens.
 */
export function parseContextWindow(text: string): number | undefined | null {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[\s,_]/g, "");
  if (!t) return undefined;
  const m = /^(\d+(?:\.\d+)?)([km]?)$/.exec(t);
  if (!m) return null;
  const tokens = Math.round(Number(m[1]) * (m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1000 : 1));
  return Number.isSafeInteger(tokens) && tokens >= ENDPOINT_WINDOW_MIN && tokens <= ENDPOINT_WINDOW_MAX ? tokens : null;
}

/** The window a model runs with when none is typed: what its list named, else the catalog model's its id names. */
export const assumedWindow = (m: Pick<EndpointModelDraft, "id" | "listedWindow">) =>
  m.listedWindow ?? catalogWindowOf(m.id);

/** Whether a model's typed prices are fine: both or neither. */
export function pricesProblem(m: Pick<EndpointModelDraft, "input" | "output">): "invalid" | "both" | null {
  const input = parsePrice(m.input);
  const output = parsePrice(m.output);
  if (input === null || output === null) return "invalid";
  return (input === undefined) !== (output === undefined) ? "both" : null;
}

/**
 * The chosen models as the API takes them; null while a price or a window is wrong or none is chosen. A window typed
 * is sent; else the one the list named, so the server keeps it (the catalog's it finds again by itself).
 */
export function endpointModelsOf(draft: Pick<EndpointDraft, "models">): EndpointModel[] | null {
  const on = draft.models.filter((m) => m.on);
  if (
    on.length === 0 ||
    on.length > MAX_ENDPOINT_MODELS ||
    on.some((m) => pricesProblem(m) || parseContextWindow(m.context) === null)
  )
    return null;
  return on.map((m) => {
    const input = parsePrice(m.input);
    const output = parsePrice(m.output);
    const window = parseContextWindow(m.context) ?? m.listedWindow;
    return {
      id: m.id,
      ...(input != null && output != null ? { prices: { input, output } } : {}),
      ...(window ? { contextWindow: window } : {}),
      ...(m.images !== undefined ? { images: m.images } : {}),
    };
  });
}

/** The address as the person typed it is worth sending: http(s), with a host. */
export function endpointAddressLooksValid(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Ready to save: a name, an address and at least one model with fine prices. */
export const endpointReady = (draft: EndpointDraft) =>
  draft.name.trim().length > 0 && endpointAddressLooksValid(draft.baseURL) && endpointModelsOf(draft) !== null;

/** A saved endpoint back in the form (changing its models and prices). */
export function draftOfEndpoint(
  label: string,
  endpoint: { style: EndpointStyle; baseURL: string; models: EndpointModel[]; backgroundTasks?: boolean },
): EndpointDraft {
  return {
    name: label,
    style: endpoint.style,
    baseURL: endpoint.baseURL,
    apiKey: "",
    ...(endpoint.backgroundTasks !== undefined ? { backgroundTasks: endpoint.backgroundTasks } : {}),
    models: endpoint.models.map((m) => ({
      id: m.id,
      on: true,
      input: m.prices ? String(m.prices.input) : "",
      output: m.prices ? String(m.prices.output) : "",
      ...(m.images !== undefined ? { images: m.images } : {}),
      // A saved window shows as typed, so it is seen and can be cleared.
      context: m.contextWindow ? String(m.contextWindow) : "",
    })),
  };
}

/** What a test result says, as a message key, and how it reads (good, a warning, a failure). */
export const CHECK_VIEW = {
  ok: { key: "endpoint.check.ok", tone: "ok" },
  no_tools: { key: "endpoint.check.noTools", tone: "warn" },
  failed: { key: "endpoint.check.failed", tone: "error" },
} as const satisfies Record<EndpointCheckResult, { key: string; tone: "ok" | "warn" | "error" }>;

/** The results in the form's model order; a model with none yet is left out. */
export const checksInOrder = (draft: Pick<EndpointDraft, "models">, checks: readonly EndpointCheck[]) =>
  draft.models.flatMap((m) => checks.filter((c) => c.model === m.id));

/** A saved endpoint key with its models' tests just run written in, as the server keeps them (`keyThinks` reads them). */
export function withChecks<K extends { endpoint?: { models: EndpointModel[] } }>(
  key: K,
  checks: readonly EndpointCheck[],
): K {
  if (!key.endpoint) return key;
  const models = key.endpoint.models.map((m) => {
    const check = checks.find((c) => c.model === m.id)?.check;
    return check ? { ...m, check } : m;
  });
  return { ...key, endpoint: { ...key.endpoint, models } };
}

/** An endpoint's model list longer than this gets a search field over it. */
export const ENDPOINT_SEARCH_FROM = 12;

/**
 * The form's models a search shows: the ones ticked when its words last changed first, whatever is typed, then the
 * others whose id has the words. `pinned` is taken when the words change, never on a tick: a row never moves under the
 * pointer.
 */
export function modelsShown<M extends { id: string }>(
  models: readonly M[],
  query: string,
  pinned: ReadonlySet<string>,
) {
  const q = query.trim().toLocaleLowerCase();
  return [
    ...models.filter((m) => pinned.has(m.id)),
    ...models.filter((m) => !pinned.has(m.id) && m.id.toLocaleLowerCase().includes(q)),
  ];
}

/** Whether an agent's model is an endpoint's without prices: its budget then can't count its spend. */
export const modelUnpriced = (models: readonly { id: string; unpriced?: boolean }[] | undefined, model: string) =>
  models?.find((m) => m.id === model)?.unpriced === true;
