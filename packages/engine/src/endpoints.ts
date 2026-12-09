import { isDeepStrictEqual } from "node:util";
import { OutboundAddressError } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, isNull, schema } from "@agenteschat/db";
import {
  catalogWindowOf,
  customModelId,
  ENDPOINT_STYLES,
  ENDPOINT_WINDOW_MAX,
  ENDPOINT_WINDOW_MIN,
  type EndpointStyle,
  endpointWindowWithin,
  listEndpointModels,
  type ModelInfo,
  parseCustomModel,
  setCustomModels,
  type ToolSpec,
} from "@agenteschat/providers";
import { recordAudit } from "./audit";
import { caches } from "./cache";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import type { ModelGateway } from "./gateway";
import { assertPublicHttpsUrl, internalAddress, publicHttpsFetch, type ResolveHost } from "./net-guard";
import { requirePermission } from "./organizations";
import { isAgentesCloud } from "./telemetry";
import { redactCredentials } from "./tool-detail";

/**
 * A workspace's own model endpoint (ADR 0146): an OpenAI- or Anthropic-compatible server (a gateway, Ollama, vLLM,
 * LM Studio, LiteLLM), kept as a `custom` credential whose options hold its address, API style and the models an
 * admin chose, each with optional prices. Its models are `custom:<credentialId>:<model>`, offered only to its
 * workspace.
 */
export type StoredEndpoint = schema.StoredEndpoint;
export const ENDPOINT_SYSTEM_PROBE = 1;
export const ENDPOINT_CHANGED = "endpoint.test_again";

export function systemEndpointAllows(endpoint: StoredEndpoint | undefined, model: string): boolean {
  return (
    endpoint?.backgroundTasks === true &&
    endpoint.models.some((item) => item.id === model && item.systemProbe === ENDPOINT_SYSTEM_PROBE)
  );
}

export type EndpointModel = StoredEndpoint["models"][number];
export type EndpointCheck = { model: string; check: NonNullable<EndpointModel["check"]>; error?: string };

/** How this server reaches endpoints people type. */
export interface EndpointNet {
  /** Addresses on this server's network and http allowed (`MODEL_ENDPOINTS_PRIVATE`). */
  allowPrivate: boolean;
  /** Outbound HTTP (tests: a fake); absent: plain `fetch` when private addresses are allowed, else the guarded one. */
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
}

export const MAX_ENDPOINT_MODELS = 100;
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;
/** What a key-less server (a local Ollama) is sent: the SDKs need some key. */
export const ENDPOINT_NO_KEY = "none";

/**
 * Whether this server lets endpoints be private or http: `MODEL_ENDPOINTS_PRIVATE`, else everywhere but the Cloud and
 * a server open to anyone's sign-up (`ALLOW_SIGNUP`), where a stranger's workspace would reach this server's network.
 */
export const allowsPrivateEndpoints = (config: {
  MODEL_ENDPOINTS_PRIVATE?: boolean;
  PUBLIC_URL: string;
  ALLOW_SIGNUP?: boolean;
}) => config.MODEL_ENDPOINTS_PRIVATE ?? (!isAgentesCloud(config.PUBLIC_URL) && !config.ALLOW_SIGNUP);

/** The fetch endpoint calls go through: private addresses allowed or not, every request checked at connect time. */
export const endpointFetch = (net: EndpointNet): typeof fetch =>
  net.fetch ?? (net.allowPrivate ? fetch : publicHttpsFetch());

/**
 * An endpoint's address as its API's SDK takes it: no query, no trailing slash, and the path the SDK adds left out
 * (`/chat/completions`; `/v1` or `/v1/messages` for Anthropic's). Without `allowPrivate`, https only and every
 * address the host resolves to public (`assertPublicHttpsUrl`; each call is checked again when it connects).
 */
export async function endpointAddress(raw: string, style: EndpointStyle, net: EndpointNet): Promise<string> {
  if (!ENDPOINT_STYLES.includes(style)) throw new ValidationError("Pick the API the server speaks", "endpoint.style");
  let url: URL;
  if (net.allowPrivate) {
    try {
      url = new URL(raw.trim());
    } catch {
      throw new ValidationError("Invalid address", "url.invalid");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new ValidationError("Use an https:// or http:// address", "url.invalid");
    if (url.username || url.password)
      throw new ValidationError("The address can't have a user or password", "url.credentials");
  } else url = await assertPublicHttpsUrl(raw.trim(), net.resolveHost);
  const path = url.pathname.replace(/\/+$/, "");
  const base =
    style === "anthropic" ? path.replace(/\/v1(\/messages)?$/, "") : path.replace(/\/chat\/completions$/, "");
  return `${url.origin}${base}`;
}

/** The models an admin chose, checked: ids that look like one, names, prices and windows that make sense, at most 100. */
export function cleanEndpointModels(models: EndpointModel[], previous: EndpointModel[] = []): EndpointModel[] {
  if (models.length === 0) throw new ValidationError("Choose at least one model", "endpoint.no_models");
  if (models.length > MAX_ENDPOINT_MODELS)
    throw new ValidationError(`At most ${MAX_ENDPOINT_MODELS} models`, "endpoint.too_many_models");
  const seen = new Set<string>();
  return models.map((m) => {
    const id = m.id.trim();
    if (!MODEL_ID.test(id)) throw new ValidationError(`"${id}" doesn't look like a model id`, "endpoint.model_id");
    if (seen.has(id)) throw new ValidationError(`${id} is listed twice`, "endpoint.model_id");
    seen.add(id);
    const label = m.label?.trim().slice(0, 120);
    const p = m.prices;
    if (p && Object.values(p).some((v) => !Number.isSafeInteger(v) || v < 0))
      throw new ValidationError("Prices can't be negative", "endpoint.prices");
    const window = m.contextWindow;
    if (window !== undefined && endpointWindowWithin(window) === undefined)
      throw new ValidationError(
        `A context window is ${ENDPOINT_WINDOW_MIN} to ${ENDPOINT_WINDOW_MAX} tokens`,
        "endpoint.context_window",
      );
    const tested = previous.find((o) => o.id === id);
    const check = tested?.check;
    return {
      id,
      ...(label ? { label } : {}),
      ...(p ? { prices: p } : {}),
      ...(m.images !== undefined ? { images: m.images } : {}),
      ...(window !== undefined ? { contextWindow: window } : {}),
      ...(check ? { check } : {}),
      ...(tested?.systemProbe ? { systemProbe: tested.systemProbe } : {}),
    };
  });
}

/** Permission covers exactly the tested endpoint configuration. A changed configuration must be saved before opting in. */
export function reviseEndpoint(before: StoredEndpoint, edit: StoredEndpoint): StoredEndpoint {
  const sameTarget = before.style === edit.style && before.baseURL === edit.baseURL;
  const configured = cleanEndpointModels(edit.models);
  const changed = !sameTarget || !isDeepStrictEqual(configured, cleanEndpointModels(before.models));
  const backgroundTasks = changed ? false : (edit.backgroundTasks ?? before.backgroundTasks);
  const models = sameTarget ? cleanEndpointModels(configured, before.models) : configured;
  return {
    ...edit,
    ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
    models: backgroundTasks === true ? models : models.map(({ systemProbe: _probe, ...model }) => model),
  };
}

/**
 * The window an endpoint's model runs with: the one an admin typed or its list named, else the catalog model's its id
 * names (a gateway's `cc/claude-opus-5-5` is `claude-opus-5-5`), else none (`DEFAULT_CONTEXT_WINDOW`).
 */
export const endpointModelWindow = (m: Pick<EndpointModel, "id" | "contextWindow">) =>
  m.contextWindow ?? catalogWindowOf(m.id);

/** An endpoint model as the gateway and the pickers read it: endpoint structured output uses tools instead of a native JSON schema. */
const infoOf = (endpointName: string, m: EndpointModel): ModelInfo => ({
  provider: "custom",
  label: m.label ?? m.id,
  endpoint: endpointName,
  ...(endpointModelWindow(m) ? { contextWindow: endpointModelWindow(m) } : {}),
  prices: m.prices ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...(m.prices ? {} : { unpriced: true as const }),
  serverSideFallback: false,
  structuredOutput: false,
  ...(m.images !== undefined ? { images: m.images } : {}),
});

/**
 * Puts an organization's endpoint models in memory (`setCustomModels`) from its live `custom` credentials, read like
 * other credential rows (cached 30 s, dropped by `invalidateDefaults` on any key change).
 */
export async function loadEndpointModels(db: Executor, orgId: string) {
  const rows = (await caches.credentials.getOrLoad(`${orgId}:endpoints`, () =>
    db
      .select({
        id: schema.providerCredentials.id,
        label: schema.providerCredentials.label,
        options: schema.providerCredentials.options,
      })
      .from(schema.providerCredentials)
      .where(
        and(
          eq(schema.providerCredentials.orgId, orgId),
          eq(schema.providerCredentials.provider, "custom"),
          isNull(schema.providerCredentials.revokedAt),
        ),
      ),
  )) as { id: string; label: string; options: { endpoint?: StoredEndpoint } }[];
  setCustomModels(
    orgId,
    Object.fromEntries(
      rows.flatMap((r) =>
        (r.options.endpoint?.models ?? []).map((m) => [customModelId(r.id, m.id), infoOf(r.label, m)] as const),
      ),
    ),
  );
}

/**
 * What an endpoint lists, before anything is stored (admins): its cleaned address and model ids, or the reason it
 * listed none (the admin then types ids by hand). An address this server won't reach is refused.
 */
export async function listEndpoint(
  db: Database,
  actorId: string,
  orgId: string,
  input: { style: EndpointStyle; baseURL: string; apiKey?: string },
  net: EndpointNet,
): Promise<{
  baseURL: string;
  models: { id: string; label?: string; images?: true; contextWindow?: number }[];
  error?: string;
}> {
  await requirePermission(db, actorId, orgId, "manage_credentials");
  const baseURL = await endpointAddress(input.baseURL, input.style, net);
  try {
    const models = await listEndpointModels(
      { style: input.style, baseURL },
      input.apiKey?.trim() || ENDPOINT_NO_KEY,
      endpointFetch(net),
    );
    return { baseURL, models };
  } catch (error) {
    if (error instanceof OutboundAddressError) throw internalAddress(new URL(baseURL).hostname);
    return { baseURL, models: [], error: redactCredentials(error instanceof Error ? error.message : String(error)) };
  }
}

/** The tool the test call asks for: agents work through tools, so a model that never calls one can't do their work. */
const CHECK_TOOL: ToolSpec = {
  name: "report_status",
  description: "Report that the connection works.",
  inputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
};
const SYSTEM_PROBE_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};
const systemProbePassed = (text: string) => {
  try {
    const value: unknown = JSON.parse(text);
    return (
      value !== null &&
      typeof value === "object" &&
      Object.keys(value).length === 1 &&
      "ok" in value &&
      value.ok === true
    );
  } catch {
    return false;
  }
};
const CHECK_TIMEOUT_MS = 60_000;

/**
 * One small call per model of an endpoint (admins), through the Model Gateway (recorded as a `summary` call with its
 * tokens and cost): `ok` when it called the tool it was asked to, `no_tools` when it answered without, `failed` with
 * the server's words. Each model keeps its last result.
 */
export async function checkEndpoint(
  db: Database,
  gateway: Pick<ModelGateway, "complete">,
  actorId: string,
  orgId: string,
  credentialId: string,
): Promise<EndpointCheck[]> {
  await requirePermission(db, actorId, orgId, "manage_credentials");
  const where = and(
    eq(schema.providerCredentials.id, credentialId),
    eq(schema.providerCredentials.orgId, orgId),
    eq(schema.providerCredentials.provider, "custom"),
    isNull(schema.providerCredentials.revokedAt),
  );
  const [row] = await db.select().from(schema.providerCredentials).where(where);
  const endpoint = row?.options.endpoint;
  if (!row || !endpoint) throw new NotFoundError("Credential not found");
  const results = await Promise.all(
    endpoint.models.map(async (m): Promise<EndpointCheck & { systemProbe?: number }> => {
      const model = customModelId(credentialId, m.id);
      const connection = await gateway
        .complete({
          orgId,
          kind: "summary",
          model,
          system: "You are checking that a connection works.",
          messages: [{ role: "user", content: "Call the report_status tool with ok set to true." }],
          maxTokens: 1024,
          tools: [CHECK_TOOL],
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
          endpointCheck: true,
        })
        .then(
          (r): EndpointCheck => ({
            model: m.id,
            check: r.content.some((b) => b.type === "tool_use" && b.name === CHECK_TOOL.name && b.input?.ok === true)
              ? "ok"
              : "no_tools",
          }),
          (error: unknown): EndpointCheck => ({
            model: m.id,
            check: "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      if (!endpoint.backgroundTasks) return connection;
      const probe = await gateway
        .complete({
          orgId,
          kind: "summary",
          model,
          system: "Check that the connection can return structured output.",
          messages: [{ role: "user", content: "Return ok set to true." }],
          maxTokens: 1024,
          outputSchema: SYSTEM_PROBE_SCHEMA,
          signal: AbortSignal.timeout(15_000),
          endpointCheck: true,
        })
        .catch(() => null);
      return probe?.structuredTool === true && systemProbePassed(probe.text)
        ? { ...connection, systemProbe: ENDPOINT_SYSTEM_PROBE }
        : connection;
    }),
  );
  const models = endpoint.models.map(({ systemProbe: _previous, ...m }, index) => {
    const result = results[index];
    return {
      ...m,
      check: result?.check ?? m.check,
      ...(result?.systemProbe ? { systemProbe: result.systemProbe } : {}),
    };
  });
  const credentials = schema.providerCredentials;
  // A test on the previous endpoint or secret must never certify the changed key.
  const [saved] = await db
    .update(credentials)
    .set({ options: { ...row.options, endpoint: { ...endpoint, models } } })
    .where(and(where, eq(credentials.secretCiphertext, row.secretCiphertext), eq(credentials.options, row.options)))
    .returning({ id: credentials.id });
  if (!saved) throw new ConflictError("The endpoint changed during the test. Test it again.", ENDPOINT_CHANGED);
  caches.credentials.delete(`${orgId}:${credentialId}`);
  caches.credentials.delete(`${orgId}:endpoints`);
  caches.credentials.deletePrefix(`${orgId}:default:`);
  return results.map(({ systemProbe: _probe, ...result }) => result);
}

/** Changes which models an endpoint offers and their prices (admins); checks are run again by the caller. */
export async function updateEndpointModels(
  db: Database,
  actorId: string,
  orgId: string,
  credentialId: string,
  models: EndpointModel[],
  backgroundTasks?: boolean,
) {
  await requirePermission(db, actorId, orgId, "manage_credentials");
  const where = and(
    eq(schema.providerCredentials.id, credentialId),
    eq(schema.providerCredentials.orgId, orgId),
    eq(schema.providerCredentials.provider, "custom"),
    isNull(schema.providerCredentials.revokedAt),
  );
  const [row] = await db.select().from(schema.providerCredentials).where(where);
  const endpoint = row?.options.endpoint;
  if (!row || !endpoint) throw new NotFoundError("Credential not found");
  const next = reviseEndpoint(endpoint, { ...endpoint, models, backgroundTasks });
  const [saved] = await db
    .update(schema.providerCredentials)
    .set({ options: { ...row.options, endpoint: next } })
    .where(
      and(
        where,
        eq(schema.providerCredentials.options, row.options),
        eq(schema.providerCredentials.secretCiphertext, row.secretCiphertext),
      ),
    )
    .returning({ id: schema.providerCredentials.id });
  if (!saved) throw new ConflictError("The endpoint changed. Test it again.", ENDPOINT_CHANGED);
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "credential.models_changed",
    target: { type: "credential", id: credentialId },
    details: {
      provider: "custom",
      label: row.label,
      models: next.models.map((m) => m.id),
      ...(next.backgroundTasks !== undefined ? { backgroundTasks: next.backgroundTasks } : {}),
    },
  });
  caches.credentials.delete(`${orgId}:${credentialId}`);
  caches.credentials.delete(`${orgId}:endpoints`);
  caches.credentials.deletePrefix(`${orgId}:default:`);
  return next;
}

/** The organizations of `userId` that have a live endpoint: whose models `GET /models` adds for them. */
export async function endpointOrgsOf(db: Executor, userId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ orgId: schema.providerCredentials.orgId })
    .from(schema.providerCredentials)
    .innerJoin(
      schema.organizationMembers,
      and(
        eq(schema.organizationMembers.orgId, schema.providerCredentials.orgId),
        eq(schema.organizationMembers.userId, userId),
      ),
    )
    .where(and(eq(schema.providerCredentials.provider, "custom"), isNull(schema.providerCredentials.revokedAt)));
  return rows.map((r) => r.orgId);
}

/** Prices as people type them (US dollars per million tokens) in nano-USD per token; a cache price absent is the input's. */
export function endpointPricesFromUsd(p: { input: number; output: number; cacheRead?: number; cacheWrite?: number }) {
  const nano = (usd: number) => Math.round(usd * 1000);
  return {
    input: nano(p.input),
    output: nano(p.output),
    cacheRead: nano(p.cacheRead ?? p.input),
    cacheWrite: nano(p.cacheWrite ?? p.input),
  };
}

/** Nano-USD per token back in US dollars per million tokens. */
export const endpointPricesToUsd = (p: NonNullable<EndpointModel["prices"]>) => ({
  input: p.input / 1000,
  output: p.output / 1000,
  cacheRead: p.cacheRead / 1000,
  cacheWrite: p.cacheWrite / 1000,
});

/** What the pickers add for an endpoint's model (ADR 0146): whose credential, its name, and whether it has prices. */
export function pickerEndpoint(id: string, info: ModelInfo) {
  const credentialId = parseCustomModel(id)?.credentialId;
  if (!credentialId) return {};
  return {
    endpoint: { credentialId, name: info.endpoint ?? "" },
    ...(info.unpriced ? { unpriced: true } : {}),
  };
}
