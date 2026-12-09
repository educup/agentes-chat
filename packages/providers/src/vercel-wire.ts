import type { ModelInfo } from "./catalog";

export const VERCEL_API = "https://ai-gateway.vercel.sh";
export const VERCEL_MODEL_SLUG = /^[a-z0-9][a-z0-9.-]{0,63}\/[a-z0-9][a-z0-9._:-]{0,127}$/;
export const VERCEL_PROVIDER_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export const vercelModelOf = (id: string) =>
  id.startsWith("vercel:") && VERCEL_MODEL_SLUG.test(id.slice(7)) ? id.slice(7) : null;
export const isVercelModel = (id: string) => vercelModelOf(id) !== null;

export interface VercelRoutingPolicy {
  models?: Record<string, { only?: string[]; fallbacks?: string[] }>;
  zeroDataRetention?: boolean;
}

export interface VercelUsage {
  finalProvider?: string;
  costNanoUsd?: number;
  marketCostNanoUsd?: number;
  isByok?: boolean;
}

/** One call's allowlist, ordered models and their catalog prices. Catalog refresh replaces rows, never mutates them. */
export interface VercelRouting {
  models: readonly [VercelModel, ...VercelModel[]];
  providerOptions: VercelWireOptions["providerOptions"];
}

interface VercelModel {
  id: string;
  info: ModelInfo;
  aliases: readonly string[];
}

export interface VercelWireOptions {
  info: ModelInfo;
  reasoningEffort?: string;
  providerOptions: { gateway: { only: string[]; models?: string[]; zeroDataRetention?: true } };
  onEvent(value: unknown): void;
}

// Bun recognizes this option. Browser and mobile consumers of the shared catalog use the standard fetch types.
const quietFetch: RequestInit & { verbose: false } = { verbose: false };

// Build protocol headers ourselves so SDK and server defaults cannot affect reporting or select another credential.
export function vercelFetch(http: typeof fetch, apiKey?: string): typeof fetch {
  return (async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    const url = new URL(request.url);
    if (url.origin !== VERCEL_API) throw new Error("Unexpected Vercel AI Gateway origin");
    if (apiKey === undefined)
      return http(new Request(url.href, { signal: request.signal, redirect: "error" }), quietFetch);
    const headers = new Headers({ authorization: `Bearer ${apiKey}`, "content-type": "application/json" });
    if (url.pathname === "/v1/messages") headers.set("anthropic-version", "2023-06-01");
    return http(new Request(request, { headers, redirect: "error" }), quietFetch);
  }) as typeof fetch;
}
