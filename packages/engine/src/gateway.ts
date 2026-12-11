import type { ErrorReporter, KeyWrapper, PlatformCredentials, PubSub, SearchKind } from "@agenteschat/adapters";
import { and, type Database, desc, type Executor, eq, gt, isNull, lt, or, rowsOf, schema, sql } from "@agenteschat/db";
import {
  contextWindowOf,
  costNanoUsd,
  customModelOf,
  customModelsOf,
  type EmbeddingProvider,
  type EmbeddingResult,
  type Endpoint,
  embeddingCostNanoUsd,
  endpointKeyCheck,
  ensureOpenRouterModels,
  ensureVercelModels,
  estimateTokens,
  IMAGE_CATALOG,
  IMAGE_MODEL_IDS,
  type ImageModelInfo,
  type ImageRequest,
  type ImageResult,
  type ImageUsage,
  imageCostNanoUsd,
  imageModelInfo,
  imageReferencesAtMost,
  isCustomModel,
  isKnownModel,
  isOpenRouterModel,
  isVercelModel,
  type KeyRefusal,
  keyCheckRequest,
  keyFailureWords,
  keyRefusalOf,
  looksLikeImageModel,
  MAX_IMAGE_PROMPT_CHARS,
  MAX_VIDEO_PROMPT_CHARS,
  type MadeImage,
  type ModelInfo,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResult,
  type ModelUsage,
  maxCostNanoUsd,
  maxImageCostNanoUsd,
  maxVideoCostNanoUsd,
  modelInfo,
  modelProvider,
  openRouterListed,
  outputCapRefusal,
  outputLimitFromWindow,
  outputTokensWithin,
  PROVIDERS,
  ProviderError,
  parseCustomModel,
  promptChars,
  type SystemPrompt,
  type ToolSpec,
  type VercelRouting,
  type VercelRoutingPolicy,
  type VercelUsage,
  VIDEO_CATALOG,
  VIDEO_MODEL_IDS,
  type VideoCheck,
  type VideoModelInfo,
  type VideoRequest,
  vercelListed,
  vercelRoutingFor,
  videoCostNanoUsd,
  videoModelInfo,
} from "@agenteschat/providers";
import { type Agent, getAgent } from "./agents";
import { agentOwnerIds } from "./audience";
import { caches, TtlCache } from "./cache";
import { confidentialThreadSql, threadIsConfidential } from "./confidential";
import { decryptCredential, usableCredentialRow } from "./credentials";
import { isPersonalDm } from "./dms";
import { EndpointSourceError, type EndpointSources, endpointSourcesAllowed } from "./endpoint-sources";
import { loadEndpointModels, systemEndpointAllows } from "./endpoints";
import { BudgetExceededError, ForbiddenError, MissingCredentialError, NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import { cutTextEnd, getOrMake } from "./format";
import { contextBudgetTokens } from "./input-budget";
import { maySql, type RolePermission } from "./permissions";
import { addPersonSpend, assertPersonalUnderBudget, assertPersonUnderLimit, personSpendAdded } from "./person-usage";
import { assertCanWork, standingRefusal } from "./standing";
import { maskValues, redactCredentials } from "./tool-detail";
import { budgetPercent, monthStartUtc, budgetPeriodOf as periodOf, withEffectiveBudget } from "./usage";

const {
  usageRecords,
  agentBudgetPeriods,
  budgetReservations,
  providerCredentials,
  organizationSettings,
  organizationMembers,
  personUsageMonths,
  modelOutputLimits,
} = schema;

export interface ModelGatewayDeps {
  db: Database;
  /** Current wrapper first, then legacy ones (rotation). */
  keyWrappers: KeyWrapper[];
  providers: Record<string, ModelProvider>;
  platformCredentials: PlatformCredentials;
  now?: () => Date;
  /** Embeddings for search (optional: without it search is full-text only). */
  embeddings?: GatewayEmbeddings;
  /** Where an embeddings outage is reported, once (ADR 0104); absent: not reported. */
  errors?: ErrorReporter;
  /** Called when an agent's monthly spend crosses 80% (`warning`) or 100% (`exhausted`) of its budget. */
  onBudgetThreshold?(event: {
    agent: Agent;
    level: "warning" | "exhausted";
    spentNanoUsd: number;
    budgetNanoUsd: number;
  }): Promise<void> | void;
}

export interface GatewayEmbeddings {
  provider: EmbeddingProvider;
  apiKey: string;
  /** The kinds of documents that get vectors (`EMBEDDINGS_KINDS`); absent: every kind. */
  kinds?: readonly SearchKind[];
  /** How long a query's vector may take before search goes on with words (`EMBEDDINGS_QUERY_TIMEOUT_MS`). */
  queryTimeoutMs?: number;
}

export const EMBED_QUERY_TIMEOUT_MS = 1500;
/**
 * A query's call itself goes on this many times its wait: one past its first asker's wait is kept for the next search
 * of the same words (`gateway.embed`). The hosted model's slow spells last seconds, and every call in one is slow.
 */
export const EMBED_QUERY_CALL_WAITS = 4;
/**
 * A query that waited its whole wait starts a slow spell: for this long the next queries wait only
 * `EMBED_SLOW_SPELL_WAIT_MS` before searching with words, until one is answered within the whole wait again. In a
 * spell nearly every wait ran out (production, 2026-11: 1 context in 10 sat at the 1.5 s wait, hour after hour).
 */
export const EMBED_SLOW_SPELL_MS = 60_000;
export const EMBED_SLOW_SPELL_WAIT_MS = 400;
/**
 * A query's call still unanswered after this sends the same request again, and the first answer of the two is the
 * vector. The hosted model's slow answers are mostly one call's, not a spell's (production, 2026-11: a query after a
 * slow one was slow 1 time in 4, after a quick one 1 in 9), so a second call is nearly always quick.
 */
export const EMBED_QUERY_HEDGE_MS = 500;
/** How long a query's vector is kept for the same words, and how many are kept. */
export const QUERY_VECTOR_TTL_MS = 10 * 60_000;
const QUERY_VECTORS_KEPT = 256;
/** Only stops a hung server from holding an indexing job: a CPU server takes minutes over a long batch. */
export const EMBED_DOCUMENT_TIMEOUT_MS = 5 * 60_000;
/** Embedding calls failed in a row before the outage is reported, once until one succeeds again. */
export const EMBED_FAILURES_REPORTED = 3;

export const BUDGET_WARNING_RATIO = 0.8;

/** A model call made by an agent: billed to the agent's credential and budget. */
export interface GatewayCall {
  orgId: string;
  agentId: string;
  /**
   * The agent row, when the caller already has it (saves a lookup). A run on
   * "Automático" passes it with the model it chose: the call is priced,
   * reserved and recorded at that model.
   */
  agent?: Agent;
  runId?: string;
  /**
   * The person behind the run (ADR 0141): recorded on the usage row, added to their month and checked against their
   * limit before the call. Absent or null: nobody's (an agent's own work).
   */
  personId?: string | null;
  system: SystemPrompt;
  messages: ModelMessage[];
  maxTokens: number;
  tools?: ToolSpec[];
  /** How hard the model thinks (set by "Automático"); absent: the provider's default. */
  effort?: ModelRequest["effort"];
  /** How long the stable prefix stays cached (`ModelRequest.cacheTtl`); absent: 5 minutes. */
  cacheTtl?: ModelRequest["cacheTtl"];
  /** The per-turn notes, read after the history (`ModelRequest.notes`). */
  notes?: ModelRequest["notes"];
  /** The agent's conversation, the same on each of its calls (`StreamOptions.session`). */
  session?: string;
  onDelta(text: string): void;
  /** A note the model wrote between its calls, apart from its text (`StreamOptions.onNote`). */
  onNote?(text: string): void;
  signal?: AbortSignal;
}

/**
 * A model call made for the organization (router, summaries): billed to the
 * org's default credential, recorded with `agent_id` null (or the agent it
 * was made for) and its `kind`.
 */
export interface OrgCall {
  orgId: string;
  /** An administrator is testing this endpoint with a fixed, synthetic prompt. */
  endpointCheck?: true;
  /** A person explicitly invoked this operation with the content it sends. */
  interactive?: true;
  /** Verifiable provenance of the content passed to a workspace endpoint. */
  sources?: EndpointSources;
  kind: "router" | "summary";
  model: string;
  system: SystemPrompt;
  messages: ModelMessage[];
  /** A user message with history that can be shortened independently of its enclosing prompt. */
  history?: { text: string; earlier?: string; wrap(history: string, earlier?: string): string };
  maxTokens: number;
  outputSchema?: Record<string, unknown>;
  /** Tools the model may call (an endpoint's test call, ADR 0146); none run here. */
  tools?: ToolSpec[];
  effort?: ModelRequest["effort"];
  /** Agent the call is about, if any (recorded, not billed to its budget). */
  agentId?: string | null;
  runId?: string;
  /** Provenance for summaries and assessments outside a run. */
  threadRootId?: string;
  channelId?: string;
  signal?: AbortSignal;
}

function orgHistory(input: NonNullable<OrgCall["history"]>, request: ModelRequest, window?: number): ModelMessage {
  const wrapped = (history: string, earlier?: string): ModelMessage => ({
    role: "user",
    content: input.wrap(history, earlier),
  });
  if (window === undefined) return wrapped(input.text, input.earlier);
  // Use UTF-8 bytes as a conservative bound without assuming the endpoint uses a particular tokenizer.
  const bytes = (history: string, earlier?: string) => Buffer.byteLength(JSON.stringify(wrapped(history, earlier)));
  const instructions = Buffer.byteLength(
    JSON.stringify([request.system, request.messages, request.tools, request.outputSchema]),
  );
  const budget = contextBudgetTokens(window, request.maxTokens) - instructions - 128;
  if (budget <= bytes(""))
    throw new ValidationError("The endpoint model's window is too small for this task's instructions");
  const history = newestWithin(input.text, (text) => bytes(text) <= budget);
  const earlier = input.earlier && newestWithin(input.earlier, (text) => bytes(history, text) <= budget);
  return wrapped(history, earlier);
}

function newestWithin(text: string, fits: (tail: string) => boolean) {
  if (fits(text)) return text;
  let kept = 0;
  let limit = text.length;
  while (kept < limit) {
    const length = Math.ceil((kept + limit) / 2);
    if (fits(cutTextEnd(text, length))) kept = length;
    else limit = length - 1;
  }
  return cutTextEnd(text, kept);
}

export interface GatewayResult extends ModelResult {
  usageRecordId: string;
  costNanoUsd: number;
  /** Output cap actually sent (may be lower than asked to fit the remaining budget). */
  maxTokens: number;
}

/**
 * Pictures asked for (ADR 0197): by an agent (billed to its budget, with the person behind its run) or by a person
 * from a canvas (`agentId` null: their own monthly limit, ADR 0141).
 */
export interface ImageCall {
  orgId: string;
  agentId: string | null;
  /** The agent row, when the caller already has it (saves a lookup). */
  agent?: Agent;
  /** Who asked: recorded on the usage row, added to their month and checked against their limit before the call. */
  personId: string | null;
  runId?: string | null;
  /** `model` is an id of `IMAGE_CATALOG` or a workspace endpoint's `custom:` id; the provider gets its own. */
  request: Omit<ImageRequest, "signal">;
  signal?: AbortSignal;
}

export interface ImageGatewayResult {
  images: MadeImage[];
  /** The catalog's id it was made and recorded with. */
  model: string;
  provider: string;
  usage?: ImageUsage;
  usageRecordId: string;
  costNanoUsd: number;
  /** Some pictures were made, then the provider failed: why the rest weren't (masked like every failure). */
  error?: ProviderError;
}

/**
 * A clip an agent asks for (ADR 0293): billed to its budget, with the person behind its run. The gateway hands it to
 * the provider (`startVideo`); the `video.check` job asks after it (`checkVideo`) and settles it (`settleVideo`).
 */
export interface VideoCall {
  orgId: string;
  agentId: string;
  /** The agent row, when the caller already has it (saves a lookup). */
  agent?: Agent;
  /** Who asked: checked against their limit before the call, billed with the agent when it is made. */
  personId: string | null;
  runId?: string | null;
  /** `model` is an id of `VIDEO_CATALOG`; the provider gets its own. */
  request: Omit<VideoRequest, "signal">;
  signal?: AbortSignal;
}

/** A clip its provider took: the job to ask about, and what holds the agent's budget until it ends. */
export interface VideoStarted {
  jobId: string;
  model: string;
  provider: string;
  /** The key it went with (null: the platform's): asked about with the same one. */
  credentialId: string | null;
  reservationId: string | null;
  /** What it was sent with, within what the model takes (sound only where it can be left out). */
  request: Omit<VideoRequest, "signal">;
}

/** Reservations older than this are considered abandoned (a worker died mid-call) and released. */
export const RESERVATION_TTL_MS = 15 * 60_000;
/** A clip's reservation lasts as long as the job may (`VIDEO_TIMEOUT_MS` in videos.ts), with room. */
export const VIDEO_RESERVATION_TTL_MS = 45 * 60_000;
/** Below this many output tokens a call isn't worth making: the budget counts as exhausted. */
export const MIN_OUTPUT_TOKENS = 256;
/** How many times a call the provider refused for its output cap is sent again, each time lower (`outputCapRefusal`). */
const OUTPUT_CAP_RETRIES = 3;
/** A key's output limit learned longer ago is learned again: a provider may raise it. */
export const LEARNED_LIMIT_TTL_MS = 30 * 24 * 3600_000;
/** A test call that takes longer says the key couldn't be checked: it never holds a person's save up for long. */
export const KEY_CHECK_TIMEOUT_MS = 15_000;

/** A key and what its calls carry, for `verifyKey`. */
export interface KeyToVerify {
  orgId: string;
  provider: string;
  key: {
    apiKey: string;
    workspaceId?: string;
    organization?: string;
    project?: string;
    gateway?: VercelRoutingPolicy;
  };
}

/** What a test call said of a key. `said`: the provider's words, with no secret in them. */
export type KeyCheck =
  /** `record`: what the test call used, once the key has its row; `owner` for a person's own key (billed to them). */
  | { state: "ok"; record(credentialId: string, owner?: string | null): Promise<void> }
  | { state: "unchecked" }
  | { state: "refused"; refusal: KeyRefusal; said: string };

/** The call's own key first: a key of an unusual shape is one no pattern knows. */
const withoutKey = (text: string, apiKey: string) => redactCredentials(maskValues(text, [apiKey]));

/**
 * A provider failure as it leaves the gateway: its words (a refused request keeps the API's) with credentials masked,
 * and who answered, on whose key. The key it ran on goes by its value: not every provider's has a shape we know.
 */
const masked = (
  error: unknown,
  provider: string,
  key: { apiKey: string; credentialId: string | null; endpoint?: Endpoint },
) => {
  if (!(error instanceof ProviderError)) return error;
  const clean = (text: string) => withoutKey(text, key.apiKey);
  const out = new ProviderError(
    clean(error.message),
    error.retryable,
    error.status,
    error.partial,
    error.said && clean(error.said),
  );
  // A workspace's own endpoint has no name of its own: people know it by its address.
  out.provider = key.endpoint
    ? redactCredentials(key.endpoint.baseURL.replace(/^https?:\/\//, "").split("/")[0] ?? "")
    : provider;
  out.platformKey = key.credentialId === null;
  return out;
};

/**
 * The only way to call a model (docs/adr/0007, 0012). For every call:
 * 0. refuse it for a workspace on hold or suspended, or a held agent (`standing.ts`);
 * 1. resolve the model from the catalog, OpenRouter's list or the workspace's own endpoint (ADR 0146) (agent's
 *    model, or the fixed org-call model);
 * 2. agent calls: atomically reserve the worst-case cost against the agent's
 *    monthly counter (row lock), shrinking `maxTokens` to fit the budget. An endpoint model without prices costs 0:
 *    its calls never use the budget up (tokens are still recorded), and an agent whose budget priced calls used up
 *    stops on it too;
 * 3. decrypt the org's credential (or ask the platform-credential adapter);
 * 4. stream through the provider interface;
 * 5. record tokens and cost with `org_id`, `agent_id` and `kind`, and settle
 *    the reservation to the actual cost — also when the stream fails midway
 *    (partial usage, flagged `partial`).
 * Keys exist in memory only for the duration of the call.
 */
export const ENDPOINT_TASK_TIMEOUT_MS = 30_000;
const ENDPOINT_BACKOFF_MS = 60_000;

export function createModelGateway(deps: ModelGatewayDeps) {
  const now = deps.now ?? (() => new Date());
  const endpointFailures = new TtlCache<number>(ENDPOINT_BACKOFF_MS);
  const { db } = deps;
  let embedFailures = 0;
  /** Query vectors by organization and words, while their call runs and for `QUERY_VECTOR_TTL_MS` after. */
  const queryVectors = new Map<string, { at: number; result: Promise<EmbeddingResult> }>();
  /** Until when the embeddings server is in a slow spell (`EMBED_SLOW_SPELL_MS`). */
  let slowSpellUntil = 0;
  /** One call to the embeddings provider, its usage recorded; its failures in a row counted and reported. */
  const embedCall = async (
    embeddings: GatewayEmbeddings,
    call: { orgId: string; texts: string[]; inputType: "document" | "query" },
    timeoutMs: number,
  ): Promise<EmbeddingResult> => {
    const { provider, apiKey } = embeddings;
    let result: EmbeddingResult;
    try {
      result = await provider.embed(call.texts, {
        apiKey,
        inputType: call.inputType,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (++embedFailures === EMBED_FAILURES_REPORTED) {
        try {
          deps.errors?.capture(error, {
            cause: "embeddings",
            provider: provider.id,
            model: provider.model,
            input_type: call.inputType,
          });
        } catch {
          // A report that can't be made never fails a search.
        }
      }
      throw error;
    }
    embedFailures = 0;
    const cost = embeddingCostNanoUsd(result.model, result.tokens);
    await db.insert(usageRecords).values({
      orgId: call.orgId,
      agentId: null,
      kind: "embedding",
      credentialId: null,
      provider: provider.id,
      model: result.model,
      requestedModel: provider.model,
      inputTokens: result.tokens,
      outputTokens: 0,
      costNanoUsd: cost,
      createdAt: now(),
    });
    return result;
  };

  const providerFor = (provider: string) => {
    const p = deps.providers[provider];
    if (!p) throw new MissingCredentialError(`No provider registered for ${provider}`);
    return p;
  };

  type Key = {
    apiKey: string;
    workspaceId?: string;
    organization?: string;
    project?: string;
    /** A workspace endpoint's address and API style (ADR 0146). */
    endpoint?: Endpoint;
    gateway?: VercelRoutingPolicy;
    endpointSettings?: schema.StoredEndpoint;
    credentialId: string | null;
    /**
     * A person's own key (ADR 0283 §8): its owner, the only one whose personal agents it serves. Its calls are that
     * person's money: no agent budget, no person limit, no workspace cap, billed `person`. Null: the workspace's or
     * the platform's.
     */
    owner: string | null;
  };
  const label = (provider: string) => (PROVIDERS as Record<string, { label: string }>)[provider]?.label ?? provider;
  const noKey = (provider: string) =>
    new MissingCredentialError(`Add an API key for ${label(provider)} in the workspace settings`);
  const keyOf = (c: Awaited<ReturnType<typeof decryptCredential>>, credentialId: string | null): Key | null =>
    c
      ? {
          apiKey: c.apiKey,
          workspaceId: c.workspaceId,
          organization: c.options?.organization,
          project: c.options?.project,
          gateway: c.options?.gateway,
          ...(c.options?.endpoint
            ? {
                endpoint: { style: c.options.endpoint.style, baseURL: c.options.endpoint.baseURL },
                endpointSettings: c.options.endpoint,
              }
            : {}),
          credentialId,
          owner: c.ownerUserId ?? null,
        }
      : null;

  /**
   * One resolution order for every call: the agent's own credential → the
   * org's default for that provider (the default credential when it is of
   * that provider, else the org's newest key of that provider) → the platform
   * key for that provider, only if configured. Never a silent failure.
   */
  async function resolveKey(
    orgId: string,
    provider: string,
    agentCredentialId?: string | null,
    /** The personal agent's owner the call is for: their own key opens only for it (ADR 0283 §8). */
    owner: string | null = null,
  ): Promise<Key> {
    if (agentCredentialId) {
      const credential = await decryptCredential(db, deps.keyWrappers, orgId, agentCredentialId, owner);
      if (!credential) {
        throw new MissingCredentialError("This agent's API key was revoked. Pick another one in the agent's settings.");
      }
      if (credential.provider !== provider) {
        throw new MissingCredentialError(
          `This agent's model is from ${label(provider)}, but the chosen key is from ${label(credential.provider)}`,
        );
      }
      return keyOf(credential, agentCredentialId) as Key;
    }
    const defaultId = await orgDefaultCredentialId(orgId, provider);
    if (defaultId) {
      const credential = await decryptCredential(db, deps.keyWrappers, orgId, defaultId);
      if (credential && credential.provider === provider) return keyOf(credential, defaultId) as Key;
    }
    const platform = await deps.platformCredentials.resolve(orgId, provider);
    if (!platform) throw noKey(provider);
    return { apiKey: platform.apiKey, workspaceId: platform.workspaceId, credentialId: null, owner: null };
  }

  /** The org's default credential for a provider (cached; invalidated when keys or settings change). */
  async function orgDefaultCredentialId(orgId: string, provider: string): Promise<string | null> {
    return (await caches.credentials.getOrLoad(`${orgId}:default:${provider}`, async () => {
      const [settings] = await db
        .select({
          perProvider: organizationSettings.defaultCredentialIds,
          id: organizationSettings.defaultCredentialId,
          provider: providerCredentials.provider,
        })
        .from(organizationSettings)
        .leftJoin(
          providerCredentials,
          and(
            eq(providerCredentials.id, organizationSettings.defaultCredentialId),
            isNull(providerCredentials.revokedAt),
            isNull(providerCredentials.ownerUserId),
          ),
        )
        .where(eq(organizationSettings.orgId, orgId));
      const perProvider = (settings?.perProvider ?? {}) as Partial<Record<string, string>>;
      if (perProvider[provider]) return perProvider[provider] as string;
      if (settings?.id && settings.provider === provider) return settings.id;
      const [newest] = await db
        .select({ id: providerCredentials.id })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.orgId, orgId),
            eq(providerCredentials.provider, provider),
            isNull(providerCredentials.revokedAt),
            // A person's own key is never the workspace's default, not even its newest (ADR 0283 §8).
            isNull(providerCredentials.ownerUserId),
          ),
        )
        .orderBy(desc(providerCredentials.createdAt))
        .limit(1);
      return newest?.id ?? null;
    })) as string | null;
  }

  /** A workspace endpoint's model names its own credential (ADR 0146): that key, whatever the agent's. */
  const pinnedKey = (model: string) => parseCustomModel(model)?.credentialId ?? null;
  const agentKey = async (agent: Agent, provider: string) => {
    if (agent.scope === "personal") return personalKey(agent, provider);
    return resolveKey(agent.orgId, provider, pinnedKey(agent.model) ?? agent.credentialId);
  };

  /**
   * A personal agent's key (ADR 0283 §8): the key it points at when it is its owner's own, else the workspace's default
   * of its provider while the admins lend it. A named workspace key, or someone else's, is never one.
   */
  async function personalKey(agent: Agent, provider: string): Promise<Key> {
    const named = pinnedKey(agent.model) ?? agent.credentialId;
    if (!named) return personalWorkspaceKey(agent.orgId, provider, agent.model);
    const owner = agent.ownerUserId;
    const row = owner ? await usableCredentialRow(db, agent.orgId, named, owner) : null;
    if (!row?.ownerUserId) {
      if (row) throw namedWorkspaceKey();
      throw new MissingCredentialError("This agent's API key was removed. Pick another one in the agent's settings.");
    }
    return resolveKey(agent.orgId, provider, named, row.ownerUserId);
  }

  const namedWorkspaceKey = () =>
    new ForbiddenError("A personal agent doesn't think on a named workspace key", "personal_agent.workspace_key");

  async function personalWorkspaceKey(orgId: string, provider: string, model: string) {
    await refuseWorkspaceKeyForPersonal({ orgId, scope: "personal" });
    if (pinnedKey(model)) throw namedWorkspaceKey();
    const defaultId = await orgDefaultCredentialId(orgId, provider);
    if (!defaultId) throw noKey(provider);
    return resolveKey(orgId, provider, defaultId);
  }

  /**
   * A personal agent costs the workspace nothing unless its admins lend it their key (ADR 0283 §8,
   * `personal_agents.workspaceKey`, off by default): on the workspace's key it thinks only while that switch is on. Its
   * owner's own key (`personalKey`) needs no switch.
   */
  async function refuseWorkspaceKeyForPersonal(agent: Pick<Agent, "orgId" | "scope"> | null) {
    if (agent?.scope !== "personal") return;
    const [row] = await db
      .select({
        lent: sql<boolean>`coalesce((${organizationSettings.personalAgents} ->> 'workspaceKey')::boolean, false)`,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.orgId, agent.orgId));
    if (!row?.lent) {
      throw new MissingCredentialError(
        "This personal agent has no API key of its own, and this workspace doesn't lend its key to personal agents.",
      );
    }
  }
  // Read durable run and trigger state just before sending any model request with run provenance.
  async function checkModelSource(
    call: { orgId: string; agentId?: string | null; runId?: string | null },
    auxiliary = false,
    /** The call goes to a provider the workspace configures, not the agent's own model (pictures, nineteenth round). */
    workspaceProvider = false,
    /** The call goes on its owner's own key (ADR 0283 §8): no workspace key is lent for it. */
    ownedKey = false,
  ) {
    if (!call.agentId && !call.runId) return false;
    const { agents, agentRuns, messages } = schema;
    const sources = await db
      .select({
        orgId: agents.orgId,
        scope: agents.scope,
        reached: agentRuns.personalReached,
        sealed: sql<boolean>`(${confidentialThreadSql(sql`${agentRuns.orgId}`, sql`${agentRuns.threadRootId}`)}
        or ${confidentialThreadSql(sql`${messages.orgId}`, sql`coalesce(${messages.threadId}, ${messages.id})`)}
        or coalesce(${messages.meta}->'confidential' = 'true'::jsonb, false))`,
      })
      .from(agents)
      .leftJoin(
        agentRuns,
        and(
          eq(agentRuns.orgId, agents.orgId),
          eq(agentRuns.agentId, agents.id),
          sql`${agentRuns.id} = ${call.runId ?? null}::uuid`,
        ),
      )
      .leftJoin(messages, and(eq(messages.orgId, agents.orgId), eq(messages.id, agentRuns.triggerMessageId)))
      .where(
        and(
          eq(agents.orgId, call.orgId),
          or(
            call.agentId ? eq(agents.id, call.agentId) : undefined,
            call.runId ? sql`${agentRuns.id} is not null` : undefined,
          ),
        ),
      );
    // Either identity can identify the personal source, even when the caller supplies both.
    for (const source of sources) {
      if (source.scope === "personal" && !ownedKey) await refuseWorkspaceKeyForPersonal(source);
      if (source.sealed && (auxiliary || source.scope === "personal")) {
        throw new ForbiddenError("This model call cannot read a confidential conversation");
      }
      // A personal agent's run that reached something private asks the workspace's small model nothing (ADR 0283,
      // nineteenth round): its judgments, intents and plans fall back to what is decided here without a model. Read
      // again right before dispatch (`beforeDispatch`).
      if ((auxiliary || workspaceProvider) && source.scope === "personal" && source.reached === true) {
        throw new ForbiddenError("This model call cannot read a run that reached something private");
      }
    }
    return sources.some((source) => source.scope === "personal");
  }
  async function checkOrgModelSource(call: OrgCall) {
    const personal = await checkModelSource(call, true);
    if (
      (call.threadRootId && (await threadIsConfidential(db, call.orgId, call.threadRootId))) ||
      (call.channelId && (await isPersonalDm(db, call.orgId, call.channelId)))
    ) {
      throw new ForbiddenError("This model call cannot read a private conversation");
    }
    return personal;
  }
  const orgKey = (orgId: string, provider: string, model: string) => resolveKey(orgId, provider, pinnedKey(model));

  /**
   * A model's entry from the catalog or OpenRouter's list (read first when due), or why there is none. Called once
   * its key resolved: no key, no read of OpenRouter's list.
   */
  async function infoFor(orgId: string, model: string): Promise<ModelInfo> {
    if (isCustomModel(model)) {
      await loadEndpointModels(db, orgId);
      const own = customModelOf(orgId, model);
      if (own) return own;
      throw new ValidationError(
        "This model was removed from its endpoint. Pick another model in the agent's settings.",
      );
    }
    if (isVercelModel(model)) {
      await ensureVercelModels(model);
      const info = modelInfo(model);
      if (info) return info;
      if (vercelListed())
        throw new ValidationError(
          `Vercel AI Gateway doesn't list ${model} anymore. Pick another model in the agent's settings.`,
        );
      const outage = new ProviderError("could not reach provider", true);
      outage.provider = label("vercel");
      throw outage;
    }
    if (isOpenRouterModel(model)) await ensureOpenRouterModels(model);
    const info = modelInfo(model);
    if (info) return info;
    if (!isOpenRouterModel(model)) throw new ValidationError(`Model ${model} is not in the catalog`);
    // Without its list no call can be priced: like an outage, the run tries again later.
    if (!openRouterListed()) {
      const outage = new ProviderError("could not reach provider", true);
      outage.provider = label("openrouter");
      throw outage;
    }
    throw new ValidationError(`OpenRouter doesn't list ${model} anymore. Pick another model in the agent's settings.`);
  }

  /**
   * The most each key and model may write (`${credentialId ?? "platform"}|${model}`), for what its row doesn't say or
   * says wrong: as its provider's list tells it (`ModelProvider.outputLimit`), or as a refusal did (`outputCapRefusal`).
   * Null: its provider was asked and told nothing.
   */
  // A workspace key's are kept (`model_output_limits`) and read once per process; the platform key's stay in the
  // process (ponytail: one list read or refused call per start and model, a row of their own if that ever shows).
  const learnedLimits = new Map<string, number | null>();
  const storedLimits = new Map<string, Promise<void>>();
  const limitKey = (key: Key, model: string) => `${key.credentialId ?? "platform"}|${model}`;

  /** What an earlier process learned for a workspace key and model, read the first time this one needs it. */
  const loadLimit = (at: string, key: Key, model: string) =>
    key.credentialId === null || learnedLimits.has(at)
      ? undefined
      : getOrMake(storedLimits, at, async () => {
          const [row] = await db
            .select({ max: modelOutputLimits.maxOutputTokens })
            .from(modelOutputLimits)
            .where(
              and(
                eq(modelOutputLimits.credentialId, key.credentialId as string),
                eq(modelOutputLimits.model, model),
                gt(modelOutputLimits.learnedAt, new Date(Date.now() - LEARNED_LIMIT_TTL_MS)),
              ),
            )
            .catch(() => []);
          if (row && !learnedLimits.has(at)) learnedLimits.set(at, row.max);
        });

  /** Learned now: kept for this process, and a workspace key's for the next ones. */
  async function learnLimit(at: string, key: Key, model: string, max: number | null) {
    learnedLimits.set(at, max);
    if (key.credentialId === null) return;
    await db
      .execute(sql`insert into ${modelOutputLimits} (org_id, credential_id, model, max_output_tokens, learned_at)
        select c.org_id, c.id, ${model}, ${max}::integer, now() from ${providerCredentials} c where c.id = ${key.credentialId}::uuid
        on conflict (credential_id, model) do update set max_output_tokens = excluded.max_output_tokens, learned_at = now()`)
      .catch(() => {});
  }

  /** The output cap sent: the call's, within the most the model may write (its row's, else what was learned). */
  async function capOf(
    maxTokens: number,
    info: ModelInfo,
    provider: ModelProvider,
    model: string,
    key: Key,
    signal?: AbortSignal,
  ) {
    const at = limitKey(key, model);
    // Also for a model its row knows: a refusal may have said the row is wrong for this key.
    await loadLimit(at, key, model);
    signal?.throwIfAborted();
    if (!info.maxOutputTokens && !learnedLimits.has(at) && provider.outputLimit) {
      const told = await provider
        .outputLimit(model, { apiKey: key.apiKey, ...(key.endpoint ? { endpoint: key.endpoint } : {}), signal })
        .catch(() => null);
      signal?.throwIfAborted();
      await learnLimit(at, key, model, told);
    }
    const windowCap = info.provider === "custom" ? outputLimitFromWindow(model) : maxTokens;
    return Math.min(maxTokens, windowCap, info.maxOutputTokens ?? maxTokens, learnedLimits.get(at) ?? maxTokens);
  }

  /**
   * `provider.stream`, sent again lower when the provider refuses the output cap before anything streamed
   * (`outputCapRefusal`): a lower cap only shrinks what the budget reserved. `request.maxTokens` ends as the cap sent.
   */
  async function streamWithinCap(
    provider: ModelProvider,
    request: ModelRequest,
    options: Parameters<ModelProvider["stream"]>[1],
    key: Key,
    beforeDispatch: () => Promise<unknown>,
  ): Promise<ModelResult> {
    for (let tries = 0; ; tries++) {
      await beforeDispatch();
      try {
        return await provider.stream(request, options);
      } catch (error) {
        const cut =
          tries < OUTPUT_CAP_RETRIES && error instanceof ProviderError && !error.partial
            ? outputCapRefusal(error, request.maxTokens)
            : null;
        if (!cut || cut.retry < MIN_OUTPUT_TOKENS) throw error;
        const at = limitKey(key, request.model);
        if (cut.learn)
          await learnLimit(at, key, request.model, Math.min(cut.learn, learnedLimits.get(at) ?? cut.learn));
        request.maxTokens = cut.retry;
      }
    }
  }

  /** Usage of a stream that failed midway: what the provider reported, else counted or estimated. */
  async function partialUsage(
    error: ProviderError,
    provider: ModelProvider,
    request: ModelRequest,
    key: { apiKey: string; workspaceId?: string; organization?: string; project?: string },
    beforeDispatch: () => Promise<unknown>,
  ): Promise<ModelUsage | null> {
    const p = error.partial;
    if (!p) return null;
    let inputTokens = p.inputTokens;
    if (inputTokens === null) {
      try {
        if (provider.countTokens) {
          await beforeDispatch();
          inputTokens = await provider.countTokens(request, key);
        }
      } catch {
        inputTokens = null;
      }
      inputTokens ??= estimateTokens(promptChars(request));
    }
    return {
      inputTokens,
      outputTokens: p.outputTokens ?? estimateTokens(p.outputChars),
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      ...(p.cacheWriteLongTokens ? { cacheWriteLongTokens: p.cacheWriteLongTokens } : {}),
    };
  }

  function settledCost(
    input: { model: string; usage: ModelUsage; reportedCost?: number; vercelRouting?: VercelRouting },
    requestedModel: string,
  ) {
    if (input.vercelRouting) {
      const models = input.vercelRouting.models;
      const at = now();
      const priced = models.find(({ id }) => id === input.model);
      return priced
        ? costNanoUsd(priced.info, input.usage, at)
        : Math.max(...models.map(({ info }) => costNanoUsd(info, input.usage, at)));
    }
    const priced = isKnownModel(input.model) ? input.model : requestedModel;
    return input.reportedCost ?? costNanoUsd(priced, input.usage, now());
  }

  async function recordUsage(
    tx: Executor,
    input: {
      orgId: string;
      agentId: string | null;
      kind: "agent" | "router" | "summary" | "image" | "video";
      runId?: string | null;
      personId?: string | null;
      credentialId: string | null;
      provider: string;
      model: string;
      requestedModel: string;
      usage: ModelUsage;
      /** What the provider says the call cost; absent: priced from the catalog. */
      reportedCost?: number;
      gatewayUsage?: VercelUsage;
      vercelRouting?: VercelRouting;
      partial: boolean;
      /** `person`: a person's own key paid (ADR 0283 §8); absent: the workspace (`org`). */
      billedTo?: "person";
    },
  ) {
    const cost = settledCost(input, input.requestedModel);
    const [record] = await tx
      .insert(usageRecords)
      .values({
        orgId: input.orgId,
        agentId: input.agentId,
        kind: input.kind,
        runId: input.runId,
        personId: input.personId ?? null,
        credentialId: input.credentialId,
        provider: input.provider,
        model: input.model,
        requestedModel: input.requestedModel,
        inputTokens: input.usage.inputTokens,
        outputTokens: input.usage.outputTokens,
        cacheReadTokens: input.usage.cacheReadTokens,
        cacheWriteTokens: input.usage.cacheWriteTokens,
        costNanoUsd: cost,
        gatewayUsage: input.gatewayUsage,
        partial: input.partial,
        ...(input.billedTo ? { billedTo: input.billedTo } : {}),
        createdAt: now(),
      })
      .returning({ id: usageRecords.id });
    if (!record) throw new Error("usage insert returned nothing");
    return { id: record.id, cost };
  }

  /**
   * Reserves the worst-case cost of a model call against the agent's counter for this month (`reserveBudget`),
   * shrinking the output cap to what fits. Throws BudgetExceededError when nothing useful fits.
   */
  async function reserve(
    agent: Agent,
    models: readonly ModelInfo[],
    promptTokens: number,
    maxTokens: number,
    longCache = false,
  ) {
    const worst = (cap: number) =>
      Math.max(...models.map((model) => maxCostNanoUsd(model, promptTokens, cap, longCache)));
    const fit = (left: number) => {
      const cap = Math.min(
        maxTokens,
        ...models.map((model) => outputTokensWithin(model, promptTokens, left, longCache)),
      );
      return cap < Math.min(MIN_OUTPUT_TOKENS, maxTokens) ? null : { amount: worst(cap), maxTokens: cap };
    };
    return reserveBudget(agent, { amount: worst(maxTokens), fit }, maxTokens);
  }

  /**
   * Reserves `ask.amount` (a call's worst case, computed by the caller) against the agent's counter for this month,
   * under a row lock. When less is left, `ask.fit` says what smaller call fits (a model call's lower output cap) or
   * that none does. Returns the reservation and the output cap that fits. Throws BudgetExceededError when nothing
   * useful fits.
   */
  async function reserveBudget(
    agent: Agent,
    ask: { amount: number; fit(left: number): { amount: number; maxTokens: number } | null },
    maxTokens: number,
    /** How long it holds before it counts as abandoned: a clip's job runs for minutes. */
    ttlMs = RESERVATION_TTL_MS,
  ): Promise<{
    reservation: Pick<typeof budgetReservations.$inferSelect, "id" | "agentId" | "periodStart"> | null;
    maxTokens: number;
  }> {
    // No budget (callers pass the effective one, so only defensive): nothing to reserve.
    if (agent.monthlyBudgetNanoUsd === null) return { reservation: null, maxTokens };
    const at = now();
    const period = periodOf(at);
    // Fast path, one statement: the worst case fits under the budget → reserve it atomically.
    const amount = ask.amount;
    const id = Bun.randomUUIDv7();
    const fast = rowsOf<{ ok: number }>(
      await db.execute(sql`with upd as (
          update ${agentBudgetPeriods}
          set reserved_nano_usd = reserved_nano_usd + ${amount}, updated_at = now()
          where agent_id = ${agent.id} and period_start = ${period}::date
            and spent_nano_usd + reserved_nano_usd + ${amount} <= ${agent.monthlyBudgetNanoUsd}
          returning agent_id
        ), res as (
          insert into ${budgetReservations} (id, org_id, agent_id, period_start, amount_nano_usd, expires_at, created_at)
          select ${id}::uuid, ${agent.orgId}::uuid, ${agent.id}::uuid, ${period}::date, ${amount},
                 ${new Date(at.getTime() + ttlMs).toISOString()}::timestamptz, now()
          from upd
          returning id
        )
        select count(*)::int as ok from res`),
    );
    if (Number(fast[0]?.ok ?? 0) > 0) return { reservation: { id, agentId: agent.id, periodStart: period }, maxTokens };
    // Slow path (first call of the month, expired reservations, or the cap must shrink): locked transaction.
    return db.transaction(async (tx) => {
      await tx
        .insert(agentBudgetPeriods)
        .values({
          orgId: agent.orgId,
          agentId: agent.id,
          periodStart: period,
          // First call of the month (or first since budgets existed): start from the agent's own recorded calls and
          // pictures (`agentSpendThisMonth`).
          spentNanoUsd: sql`(select coalesce(sum(${usageRecords.costNanoUsd}), 0) from ${usageRecords}
            where ${usageRecords.orgId} = ${agent.orgId} and ${usageRecords.agentId} = ${agent.id}
            and ${usageRecords.kind} in ('agent', 'image', 'video') and ${usageRecords.billedTo} <> 'person'
            and ${usageRecords.createdAt} >= ${monthStartUtc(at).toISOString()}::timestamptz)`,
        })
        .onConflictDoNothing();
      // Abandoned reservations (crashed workers) stop counting.
      const expired = await tx
        .delete(budgetReservations)
        .where(
          and(
            eq(budgetReservations.agentId, agent.id),
            eq(budgetReservations.periodStart, period),
            lt(budgetReservations.expiresAt, at),
          ),
        )
        .returning({ amount: budgetReservations.amountNanoUsd });
      const [row] = await tx
        .select()
        .from(agentBudgetPeriods)
        .where(and(eq(agentBudgetPeriods.agentId, agent.id), eq(agentBudgetPeriods.periodStart, period)))
        .for("update");
      if (!row) throw new Error("budget period row missing");
      const reserved = row.reservedNanoUsd - expired.reduce((n, e) => n + e.amount, 0);

      let cap = maxTokens;
      let held = amount;
      if (agent.monthlyBudgetNanoUsd !== null) {
        const left = agent.monthlyBudgetNanoUsd - row.spentNanoUsd - reserved;
        const fits = left > 0 ? ask.fit(left) : null;
        if (!fits) {
          if (expired.length > 0)
            await tx
              .update(agentBudgetPeriods)
              .set({ reservedNanoUsd: Math.max(0, reserved) })
              .where(and(eq(agentBudgetPeriods.agentId, agent.id), eq(agentBudgetPeriods.periodStart, period)));
          const room = agent.monthlyBudgetNanoUsd - row.spentNanoUsd;
          const byReservations = reserved > 0 && room > 0 && ask.fit(room) !== null;
          throw new BudgetExceededError(agent.id, row.spentNanoUsd, agent.monthlyBudgetNanoUsd, byReservations);
        }
        cap = fits.maxTokens;
        held = fits.amount;
      }
      const [reservation] = await tx
        .insert(budgetReservations)
        .values({
          orgId: agent.orgId,
          agentId: agent.id,
          periodStart: period,
          amountNanoUsd: held,
          expiresAt: new Date(at.getTime() + ttlMs),
        })
        .returning();
      await tx
        .update(agentBudgetPeriods)
        .set({ reservedNanoUsd: Math.max(0, reserved) + held, updatedAt: at })
        .where(and(eq(agentBudgetPeriods.agentId, agent.id), eq(agentBudgetPeriods.periodStart, period)));
      if (!reservation) throw new Error("reservation insert returned nothing");
      return { reservation, maxTokens: cap };
    });
  }

  /** Releases a reservation and adds `actual` to the spent counter, in the caller's transaction. */
  async function settle(
    tx: Executor,
    reservation: Pick<typeof budgetReservations.$inferSelect, "id" | "agentId" | "periodStart"> | null,
    actual: number,
    agent?: Agent,
  ) {
    if (!reservation) {
      if (!agent) return actual;
      const [row] = await tx
        .insert(agentBudgetPeriods)
        .values({ orgId: agent.orgId, agentId: agent.id, periodStart: periodOf(now()), spentNanoUsd: actual })
        .onConflictDoUpdate({
          target: [agentBudgetPeriods.agentId, agentBudgetPeriods.periodStart],
          set: { spentNanoUsd: sql`${agentBudgetPeriods.spentNanoUsd} + ${actual}`, updatedAt: now() },
        })
        .returning({ spent: agentBudgetPeriods.spentNanoUsd });
      return row?.spent ?? actual;
    }
    const [released] = await tx
      .delete(budgetReservations)
      .where(eq(budgetReservations.id, reservation.id))
      .returning({ amount: budgetReservations.amountNanoUsd });
    const updated = await tx
      .update(agentBudgetPeriods)
      .set({
        spentNanoUsd: sql`${agentBudgetPeriods.spentNanoUsd} + ${actual}`,
        reservedNanoUsd: sql`greatest(0, ${agentBudgetPeriods.reservedNanoUsd} - ${released?.amount ?? 0})`,
        updatedAt: now(),
      })
      .where(
        and(
          eq(agentBudgetPeriods.agentId, reservation.agentId),
          eq(agentBudgetPeriods.periodStart, reservation.periodStart),
        ),
      )
      .returning({ spent: agentBudgetPeriods.spentNanoUsd });
    return updated[0]?.spent ?? actual;
  }

  /**
   * After a successful agent call, one statement: the usage record, the
   * reservation released, the spend counter updated and the person's month
   * added to (no transaction round trips; a remote database costs one round
   * trip here).
   */
  async function settleCall(input: {
    agent: Agent;
    reservation: Pick<typeof budgetReservations.$inferSelect, "id" | "agentId" | "periodStart"> | null;
    runId?: string | null;
    personId?: string | null;
    credentialId: string | null;
    provider: string;
    model: string;
    usage: ModelUsage;
    reportedCost?: number;
    gatewayUsage?: VercelUsage;
    vercelRouting?: VercelRouting;
    /**
     * `image`: pictures (ADR 0197) and `video`: clips (ADR 0293), recorded at the model asked for; absent: a model call
     * (`agent`).
     */
    kind?: "agent" | "image" | "video";
    requestedModel?: string;
    /**
     * A personal agent's call on the workspace's key (ADR 0283 §8): its cost also counts in the person's spend on
     * personal agents (`person_usage_months.personal_nano_usd`), checked against the workspace's budget for them.
     */
    personal?: boolean;
  }) {
    const { agent, usage } = input;
    const kind = input.kind ?? "agent";
    // ponytail: OpenRouter may route to an upstream dearer than its listed price, so a call can spend past what it
    // reserved; the counter takes the reported cost. Its `provider.max_price` would cap the route.
    const cost = settledCost(input, agent.model);
    const id = Bun.randomUUIDv7();
    const period = input.reservation?.periodStart ?? periodOf(now());
    const at = now().toISOString();
    const rows = rowsOf<{ spent: string | number; person_spent: string | number | null }>(
      await db.execute(sql`with d as (
          delete from ${budgetReservations} where id = ${input.reservation?.id ?? null}::uuid returning amount_nano_usd
        ), u as (
          insert into ${usageRecords} (id, org_id, agent_id, kind, run_id, credential_id, provider, model, requested_model,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_nano_usd, gateway_usage, partial, person_id, created_at)
          values (${id}::uuid, ${agent.orgId}::uuid, ${agent.id}::uuid, ${kind}::usage_kind,
            ${input.runId ?? null}::uuid, ${input.credentialId}::uuid, ${input.provider}, ${input.model},
            ${input.requestedModel ?? agent.model}, ${usage.inputTokens}, ${usage.outputTokens},
            ${usage.cacheReadTokens}, ${usage.cacheWriteTokens}, ${cost}, ${input.gatewayUsage ? JSON.stringify(input.gatewayUsage) : null}::jsonb, false, ${input.personId ?? null},
            ${at}::timestamptz)
          returning id
        ), p as (
          insert into ${agentBudgetPeriods} (org_id, agent_id, period_start, spent_nano_usd, reserved_nano_usd, updated_at)
          values (${agent.orgId}::uuid, ${agent.id}::uuid, ${period}::date, ${cost}, 0, now())
          on conflict (agent_id, period_start) do update set
            spent_nano_usd = ${agentBudgetPeriods}.spent_nano_usd + excluded.spent_nano_usd,
            reserved_nano_usd = greatest(0, ${agentBudgetPeriods}.reserved_nano_usd - coalesce((select amount_nano_usd from d), 0)),
            updated_at = now()
          returning spent_nano_usd
        ), member as (
          -- The person's month must never fail this statement and lose the call's usage record. The key-share lock
          -- makes a removal racing this statement wait for it, and skips a membership already removed (even one the
          -- snapshot still shows), so the foreign key below always holds.
          select org_id, user_id from ${organizationMembers}
          where org_id = ${agent.orgId}::uuid and user_id = ${input.personId ?? null}::text and ${cost}::bigint > 0
          for key share
        ), m as (
          insert into ${personUsageMonths} (org_id, person_id, period_start, spent_nano_usd, personal_nano_usd, updated_at)
          select org_id, user_id, ${periodOf(now())}::date, ${cost}::bigint, ${input.personal ? cost : 0}::bigint,
            ${at}::timestamptz from member
          on conflict (org_id, person_id, period_start) do update set
            spent_nano_usd = ${personUsageMonths}.spent_nano_usd + excluded.spent_nano_usd,
            personal_nano_usd = ${personUsageMonths}.personal_nano_usd + excluded.personal_nano_usd,
            updated_at = excluded.updated_at
          returning spent_nano_usd
        )
        select (select spent_nano_usd from p) as spent, (select count(*) from u) as inserted,
          (select spent_nano_usd from m) as person_spent`),
    );
    const personSpent = rows[0]?.person_spent;
    return {
      record: { id, cost },
      spent: Number(rows[0]?.spent ?? cost),
      personSpent: personSpent === null || personSpent === undefined ? null : Number(personSpent),
    };
  }

  /** Tells the agent's owner when spend crosses 80% and 100% of the budget (once each per month). */
  async function checkThresholds(agent: Agent, spent: number, actual: number) {
    const budget = agent.monthlyBudgetNanoUsd;
    if (budget === null || budget <= 0 || !deps.onBudgetThreshold) return;
    const before = spent - actual;
    if (before < budget && spent >= budget) return budgetExhausted(agent, spent);
    if (before < budget * BUDGET_WARNING_RATIO && spent >= budget * BUDGET_WARNING_RATIO) {
      await deps.onBudgetThreshold({ agent, level: "warning", spentNanoUsd: spent, budgetNanoUsd: budget });
    }
  }

  /**
   * `budget.exhausted` once per agent and month, whether spend crossed the budget or a call was refused: the first
   * one inserts a finished outbox row whose dedupe key says so (never a job to run).
   */
  async function budgetExhausted(agent: Agent, spent: number) {
    const budget = agent.monthlyBudgetNanoUsd;
    if (budget === null || budget <= 0 || !deps.onBudgetThreshold) return;
    const [first] = await db
      .insert(schema.outbox)
      .values({
        orgId: agent.orgId,
        kind: "budget.exhausted",
        payload: { agentId: agent.id },
        status: "done",
        completedAt: now(),
        dedupeKey: `budget.exhausted:${agent.id}:${periodOf(now())}`,
      })
      .onConflictDoNothing()
      .returning({ id: schema.outbox.id });
    if (first) await deps.onBudgetThreshold({ agent, level: "exhausted", spentNanoUsd: spent, budgetNanoUsd: budget });
  }

  /**
   * The key for an image model's provider (ADR 0197): a workspace endpoint's own, else the agent's credential when it
   * is of that provider (never another provider's: an agent on Claude makes pictures on the workspace's Gemini key),
   * else the workspace's default for it, else the platform's.
   */
  async function imageKey(orgId: string, provider: string, model: string, agent: Agent | null): Promise<Key> {
    // A personal agent's pictures and clips go on the workspace's key, while lent (ADR 0283 §8): its owner's own key is
    // for its turns, of one provider.
    if (agent?.scope === "personal") return personalWorkspaceKey(orgId, provider, model);
    const pinned = pinnedKey(model);
    if (pinned) return resolveKey(orgId, provider, pinned);
    const own = agent?.credentialId ? await usableCredentialRow(db, orgId, agent.credentialId) : null;
    return resolveKey(orgId, provider, own?.provider === provider ? agent?.credentialId : null);
  }

  /** Whether a call to `provider` would find a key (the workspace's default, else the platform's), none decrypted. */
  async function providerHasKey(orgId: string, provider: string): Promise<boolean> {
    try {
      const defaultId = await orgDefaultCredentialId(orgId, provider);
      if (defaultId && (await usableCredentialRow(db, orgId, defaultId))?.provider === provider) return true;
      const platform = deps.platformCredentials;
      return platform.available
        ? await platform.available(orgId, provider)
        : (await platform.resolve(orgId, provider)) !== null;
    } catch {
      return false;
    }
  }

  /** A request within what the model takes: 1 to its most pictures, its aspect and size, references where taken. */
  function checkedImageRequest(info: ImageModelInfo, request: ImageCall["request"]): ImageCall["request"] {
    const prompt = request.prompt.trim();
    if (!prompt) throw new ValidationError("Say what the picture should show");
    if (prompt.length > MAX_IMAGE_PROMPT_CHARS)
      throw new ValidationError(`The prompt is over ${MAX_IMAGE_PROMPT_CHARS} characters`);
    const count = Math.floor(request.count);
    if (!Number.isFinite(count) || count < 1 || count > info.maxCount)
      throw new ValidationError(`Ask for 1 to ${info.maxCount} pictures`);
    if (!info.aspects.includes(request.aspect))
      throw new ValidationError(`${info.label} doesn't make ${request.aspect} pictures`);
    const size = request.size ?? "1K";
    if (!info.sizes.includes(size)) throw new ValidationError(`${info.label} doesn't make ${size} pictures`);
    const references = request.references ?? [];
    const most = imageReferencesAtMost(info);
    if (references.length > most)
      throw new ValidationError(
        most > 0
          ? `${info.label} starts from at most ${most} pictures`
          : `${info.label} takes no pictures to start from`,
        "images.reference",
      );
    return { ...request, prompt, count, size, ...(references.length ? { references } : { references: undefined }) };
  }

  /** A clip within what the model takes: its lengths, shapes and resolutions, frames where taken, sound where it is. */
  function checkedVideoRequest(info: VideoModelInfo, request: VideoCall["request"]): VideoCall["request"] {
    const prompt = request.prompt.trim();
    if (!prompt) throw new ValidationError("Say what the video should show");
    if (prompt.length > MAX_VIDEO_PROMPT_CHARS)
      throw new ValidationError(`The prompt is over ${MAX_VIDEO_PROMPT_CHARS} characters`);
    if (!info.seconds.includes(request.seconds))
      throw new ValidationError(`${info.label} makes clips of ${info.seconds.join(", ")} seconds`);
    if (!info.aspects.includes(request.aspect))
      throw new ValidationError(`${info.label} doesn't make ${request.aspect} videos`);
    if (!info.resolutions.includes(request.resolution))
      throw new ValidationError(`${info.label} doesn't make ${request.resolution} videos`);
    if ((request.firstFrame && !info.firstFrame) || (request.lastFrame && !info.lastFrame))
      throw new ValidationError(`${info.label} doesn't start or end on a picture`, "videos.frame");
    if (request.lastFrame && !request.firstFrame)
      throw new ValidationError("A clip ends on a picture only when it starts on one too", "videos.frame");
    if (request.firstFrame && request.lastFrame && info.framedSecondsMax && request.seconds > info.framedSecondsMax)
      throw new ValidationError(
        `${info.label} goes from one picture to another in at most ${info.framedSecondsMax} seconds`,
        "videos.frame",
      );
    return { ...request, prompt, audio: info.audioOptional ? request.audio : info.audio };
  }

  return {
    /**
     * Whether the agent's model brain can be called at all: its model is in
     * the catalog or is OpenRouter's, its provider is registered and a key would
     * resolve (its own, the org's default, or the platform's), in `resolveKey`'s
     * order. OpenRouter's list is checked by the call (`infoFor`): no list is an
     * outage it waits out, and a model it stopped listing fails with words of its
     * own, neither of them "no AI". Used by the computer brains' fallback
     * (ADR 0032 §5 "Fallback, by what exists") and the AI status (`ai-status.ts`).
     * No call is made and no key is decrypted: a page load must not unwrap every
     * key (a network call per key with a KMS wrapper).
     */
    async hasModelCredential(
      agent: Pick<Agent, "orgId" | "model" | "credentialId"> & Partial<Pick<Agent, "scope" | "ownerUserId">>,
    ): Promise<boolean> {
      const provider = modelProvider(agent.model);
      if (!provider || !deps.providers[provider]) return false;
      const usable = async (id: string) => (await usableCredentialRow(db, agent.orgId, id))?.provider === provider;
      try {
        const own = pinnedKey(agent.model) ?? agent.credentialId;
        // A personal agent (ADR 0283 §8): its owner's own key, else the workspace's default while it is lent.
        if (agent.scope === "personal") {
          if (own) {
            const row = agent.ownerUserId ? await usableCredentialRow(db, agent.orgId, own, agent.ownerUserId) : null;
            return row?.ownerUserId === agent.ownerUserId && row?.provider === provider;
          }
          await refuseWorkspaceKeyForPersonal({ orgId: agent.orgId, scope: "personal" });
          const defaultId = await orgDefaultCredentialId(agent.orgId, provider);
          return defaultId !== null && (await usable(defaultId));
        }
        if (own) return await usable(own);
        const defaultId = await orgDefaultCredentialId(agent.orgId, provider);
        if (defaultId && (await usable(defaultId))) return true;
        const platform = deps.platformCredentials;
        return platform.available
          ? await platform.available(agent.orgId, provider)
          : (await platform.resolve(agent.orgId, provider)) !== null;
      } catch {
        return false;
      }
    },

    /** An agent's model call (runs). Streams deltas through `onDelta`. */
    async stream(call: GatewayCall): Promise<GatewayResult> {
      await assertCanWork(db, call.orgId, call.agentId);
      const row =
        call.agent && call.agent.id === call.agentId && call.agent.orgId === call.orgId
          ? call.agent
          : await getAgent(db, call.orgId, call.agentId);
      if (!row || row.archivedAt) throw new NotFoundError("Agent not found");
      // Every agent has a budget: its own, else the organization's default.
      const agent = await withEffectiveBudget(db, row);
      const providerId = modelProvider(agent.model);
      if (!providerId) throw new ValidationError(`Model ${agent.model} is not in the catalog`);
      const provider = providerFor(providerId);
      const key = await agentKey(agent, providerId);
      // Its owner's own key (ADR 0283 §8): their money, so none of the workspace's brakes on money apply to it.
      const owned = key.owner !== null;
      const info = await infoFor(agent.orgId, agent.model);
      const vercelRouting = providerId === "vercel" ? await vercelRoutingFor(agent.model, key.gateway) : undefined;

      const request: ModelRequest = {
        model: agent.model,
        system: call.system,
        messages: call.messages,
        maxTokens: await capOf(
          call.maxTokens,
          vercelRouting?.models[0].info ?? info,
          provider,
          agent.model,
          key,
          call.signal,
        ),
        tools: call.tools,
        ...(call.effort ? { effort: call.effort } : {}),
        ...(call.cacheTtl ? { cacheTtl: call.cacheTtl } : {}),
        ...(call.notes ? { notes: call.notes } : {}),
        signal: call.signal,
      };
      // Conservative prompt estimate (3 chars/token) so the reservation is an upper bound in practice.
      const promptTokens = Math.ceil(promptChars(request) / 3);
      // Reserve 1-hour writes at catalog prices on direct and Vercel Claude calls. OpenRouter reports its cost.
      const longCache =
        request.cacheTtl === "1h" && (providerId === "anthropic" || agent.model.startsWith("vercel:anthropic/"));
      // ponytail: the person's month is checked, not reserved, so calls in flight together can pass the limit by
      // one step each (as a plan's can, ADR 0141); a reservation like the agent's would close it.
      // A personal agent's calls are its owner's, whoever is behind them (ADR 0283 §8, `accountablePerson`).
      const personId = (agent.scope === "personal" ? agent.ownerUserId : call.personId) ?? null;
      // On the workspace's key a personal agent also spends its owner's budget for personal agents (§8).
      const personal = agent.scope === "personal" && !owned;
      if (personId && !owned) await assertPersonUnderLimit(db, agent.orgId, personId, now());
      if (personId && personal) await assertPersonalUnderBudget(db, agent.orgId, personId, now());
      const { reservation, maxTokens } = owned
        ? { reservation: null, maxTokens: request.maxTokens }
        : await reserve(
            agent,
            vercelRouting?.models.map(({ info }) => info) ?? [info],
            promptTokens,
            request.maxTokens,
            longCache,
          ).catch(async (error: unknown) => {
            // The refusal itself is when the budget ran out for the owner (spend rarely crosses it on a call).
            if (error instanceof BudgetExceededError && !error.byReservations)
              await budgetExhausted(agent, error.spentNanoUsd).catch(() => {});
            throw error;
          });
      request.maxTokens = maxTokens;

      // If writing usage fails, release the hold separately. A failed database connection still has the reservation's TTL.
      const settleSafely = async <T>(write: () => Promise<T>) => {
        try {
          return await write();
        } catch (error) {
          if (reservation) await db.transaction((tx) => settle(tx, reservation, 0)).catch(() => {});
          throw error;
        }
      };
      let result: ModelResult;
      const beforeDispatch = async () => {
        if (agent.scope === "personal") await checkModelSource(call, false, false, owned);
      };
      try {
        result = await streamWithinCap(
          provider,
          request,
          {
            apiKey: key.apiKey,
            workspaceId: key.workspaceId,
            organization: key.organization,
            project: key.project,
            endpoint: key.endpoint,
            vercelRouting,
            ...(call.session ? { session: call.session } : {}),
            onDelta: call.onDelta,
            ...(call.onNote ? { onNote: call.onNote } : {}),
          },
          key,
          beforeDispatch,
        );
      } catch (error) {
        const usage =
          error instanceof ProviderError ? await partialUsage(error, provider, request, key, beforeDispatch) : null;
        const served = error instanceof ProviderError ? error.partial?.vercel : undefined;
        let actual = 0;
        await settleSafely(() =>
          db.transaction(async (tx) => {
            if (usage) {
              const record = await recordUsage(tx, {
                orgId: call.orgId,
                agentId: agent.id,
                kind: "agent",
                runId: call.runId,
                personId,
                credentialId: key.credentialId,
                provider: providerId,
                model: served?.model ?? agent.model,
                requestedModel: agent.model,
                usage,
                gatewayUsage: served?.usage,
                vercelRouting,
                partial: true,
                ...(owned ? { billedTo: "person" as const } : {}),
              });
              actual = record.cost;
            }
            if (!owned) await settle(tx, reservation, actual, agent);
          }),
        );
        if (personId && usage && !owned)
          await addPersonSpend(db, { orgId: agent.orgId, personId, amountNanoUsd: actual, at: now(), personal });
        throw masked(error, label(providerId), key);
      }

      // On its owner's own key: the call is recorded as theirs (`person`), and nothing of the workspace's moves.
      if (owned) {
        const record = await recordUsage(db, {
          orgId: call.orgId,
          agentId: agent.id,
          kind: "agent",
          runId: call.runId,
          personId,
          credentialId: key.credentialId,
          provider: providerId,
          model: result.model,
          requestedModel: agent.model,
          usage: result.usage,
          reportedCost: result.costNanoUsd,
          gatewayUsage: result.gatewayUsage,
          vercelRouting,
          partial: false,
          billedTo: "person",
        });
        return {
          ...result,
          ...(result.thinking?.refused
            ? { thinking: { ...result.thinking, refused: withoutKey(result.thinking.refused, key.apiKey) } }
            : {}),
          usageRecordId: record.id,
          costNanoUsd: record.cost,
          maxTokens: request.maxTokens,
        };
      }

      const { record, spent, personSpent } = await settleSafely(() =>
        settleCall({
          agent,
          reservation,
          runId: call.runId,
          personId,
          credentialId: key.credentialId,
          provider: providerId,
          model: result.model,
          usage: result.usage,
          reportedCost: result.costNanoUsd,
          gatewayUsage: result.gatewayUsage,
          vercelRouting,
          personal,
        }),
      );
      await checkThresholds(agent, spent, record.cost);
      if (personId && personSpent !== null)
        await personSpendAdded(
          db,
          { orgId: agent.orgId, personId, amountNanoUsd: record.cost, at: now() },
          personSpent,
        );
      const refused = result.thinking?.refused;
      return {
        ...result,
        // The refusal that sent the call again without its thinking: a provider's words, masked like its errors.
        ...(refused ? { thinking: { ...result.thinking, refused: withoutKey(refused, key.apiKey) } } : {}),
        usageRecordId: record.id,
        costNanoUsd: record.cost,
        maxTokens: request.maxTokens,
      };
    },

    /**
     * Pictures (ADR 0197), mirroring `stream`: the workspace's standing (and the agent's hold), the model checked
     * against the image catalog (or the workspace's endpoint), the key for the image model's provider (`imageKey`),
     * the person's limit when someone is behind the call, the agent's budget reserved at the request's worst case
     * (`maxImageCostNanoUsd`) before the call, then the call, and one `usage_records` row of kind `image` with the
     * cost the provider reported or the catalog's, the run, the agent and the person. A failed call is settled at what
     * the provider billed: nothing, as none reports a charge for a picture it didn't make. A call that made some
     * pictures before failing is recorded for those, with the failure in `error`.
     */
    async generateImages(call: ImageCall): Promise<ImageGatewayResult> {
      await assertCanWork(db, call.orgId, call.agentId);
      const model = call.request.model;
      const info = imageModelInfo(model);
      if (!info) throw new ValidationError(`Image model ${model} is not in the catalog`, "images.model_unavailable");
      let endpointPrices: { input: number; output: number } | undefined;
      if (info.provider === "custom") {
        await loadEndpointModels(db, call.orgId);
        const own = customModelOf(call.orgId, model);
        if (!own)
          throw new ValidationError("This image model was removed from its endpoint", "images.model_unavailable");
        if (own.prices.input > 0 || own.prices.output > 0)
          endpointPrices = { input: own.prices.input, output: own.prices.output };
      }
      const request = checkedImageRequest(info, call.request);
      const provider = providerFor(info.provider);
      if (!provider.generateImage)
        throw new ValidationError(`${label(info.provider)} makes no pictures here`, "images.model_unavailable");
      let agent: Agent | null = null;
      if (call.agentId) {
        const row =
          call.agent && call.agent.id === call.agentId && call.agent.orgId === call.orgId
            ? call.agent
            : await getAgent(db, call.orgId, call.agentId);
        if (!row || row.archivedAt) throw new NotFoundError("Agent not found");
        agent = await withEffectiveBudget(db, row);
      }
      // A reached personal run's prompt and references go to no workspace provider (ADR 0283, nineteenth round): every
      // personal agent's pictures are made on the workspace's key in this phase, so it makes none.
      const key =
        (await checkModelSource(call, false, true)) && agent?.scope !== "personal"
          ? await personalWorkspaceKey(call.orgId, info.provider, model)
          : await imageKey(call.orgId, info.provider, model, agent);
      if (key.endpoint && key.endpoint.style !== "openai")
        throw new ValidationError("This endpoint makes no pictures", "images.model_unavailable");
      const personal = agent?.scope === "personal";
      const personId = (personal ? agent?.ownerUserId : call.personId) ?? null;
      if (personId) await assertPersonUnderLimit(db, call.orgId, personId, now());
      if (personId && personal) await assertPersonalUnderBudget(db, call.orgId, personId, now());
      const worst = maxImageCostNanoUsd(model, request, endpointPrices);
      const { reservation } = agent
        ? await reserveBudget(
            agent,
            { amount: worst, fit: (left) => (left >= worst ? { amount: worst, maxTokens: 0 } : null) },
            0,
          ).catch(async (error: unknown) => {
            if (error instanceof BudgetExceededError && !error.byReservations && agent)
              await budgetExhausted(agent, error.spentNanoUsd).catch(() => {});
            throw error;
          })
        : { reservation: null };

      let result: ImageResult;
      try {
        await checkModelSource(call, false, true);
        // A model whose API takes no resolution gets none (`noSize`).
        const { size, ...sized } = request;
        result = await provider.generateImage(
          {
            ...sized,
            ...(info.noSize ? {} : { size }),
            model: info.apiModel,
            perCall: info.perCall,
            ...(call.signal ? { signal: call.signal } : {}),
          },
          {
            apiKey: key.apiKey,
            workspaceId: key.workspaceId,
            organization: key.organization,
            project: key.project,
            endpoint: key.endpoint,
          },
        );
        if (result.images.length === 0) throw result.error ?? new ProviderError("the provider sent no picture", true);
      } catch (error) {
        if (agent) {
          const settled = agent;
          await db.transaction((tx) => settle(tx, reservation, 0, settled));
        }
        throw masked(error, label(info.provider), key);
      }

      const cost = imageCostNanoUsd(model, request, result, endpointPrices);
      const usage: ModelUsage = {
        inputTokens: (result.usage?.textInputTokens ?? 0) + (result.usage?.imageInputTokens ?? 0),
        outputTokens: result.usage?.outputTokens ?? 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      let usageRecordId: string;
      if (agent) {
        const { record, spent, personSpent } = await settleCall({
          agent,
          reservation,
          runId: call.runId,
          personId,
          credentialId: key.credentialId,
          provider: info.provider,
          model,
          requestedModel: model,
          usage,
          reportedCost: cost,
          kind: "image",
          personal,
        });
        usageRecordId = record.id;
        await checkThresholds(agent, spent, record.cost);
        if (personId && personSpent !== null)
          await personSpendAdded(
            db,
            { orgId: call.orgId, personId, amountNanoUsd: record.cost, at: now() },
            personSpent,
          );
      } else {
        const record = await recordUsage(db, {
          orgId: call.orgId,
          agentId: null,
          kind: "image",
          runId: call.runId,
          personId,
          credentialId: key.credentialId,
          provider: info.provider,
          model,
          requestedModel: model,
          usage,
          reportedCost: cost,
          partial: false,
        });
        usageRecordId = record.id;
        if (personId) await addPersonSpend(db, { orgId: call.orgId, personId, amountNanoUsd: record.cost, at: now() });
      }
      const failed = result.error ? masked(result.error, label(info.provider), key) : undefined;
      return {
        images: result.images,
        model,
        provider: info.provider,
        ...(result.usage ? { usage: result.usage } : {}),
        usageRecordId,
        costNanoUsd: cost,
        ...(failed instanceof ProviderError ? { error: failed } : {}),
      };
    },

    /**
     * The image models a workspace can use now (ADR 0197), in the catalog's order (its default first), then its own
     * endpoints' image models: those whose provider has a key it would call with (its own or the platform's) and an
     * adapter that makes pictures. No key is decrypted.
     */
    async availableImageModels(orgId: string): Promise<string[]> {
      const providers = new Map<string, boolean>();
      const out: string[] = [];
      for (const id of IMAGE_MODEL_IDS) {
        const provider = IMAGE_CATALOG[id]?.provider;
        if (!provider || !deps.providers[provider]?.generateImage) continue;
        if (!providers.has(provider)) providers.set(provider, await providerHasKey(orgId, provider));
        if (providers.get(provider)) out.push(id);
      }
      if (deps.providers.custom?.generateImage) {
        await loadEndpointModels(db, orgId).catch(() => undefined);
        for (const [id] of customModelsOf(orgId)) {
          const parsed = parseCustomModel(id);
          if (!parsed || !looksLikeImageModel(parsed.model)) continue;
          const row = await usableCredentialRow(db, orgId, parsed.credentialId);
          if (row?.provider === "custom" && row.options?.endpoint?.style === "openai") out.push(id);
        }
      }
      return out;
    },

    /**
     * A clip handed to its provider (ADR 0293), mirroring `generateImages`: the workspace's standing (and the agent's
     * hold), the model checked against the video catalog, the key for its provider (`imageKey`: a workspace's own
     * endpoint makes none), the person's limit, the agent's budget reserved at the clip's worst case for as long as a
     * job may run (`VIDEO_RESERVATION_TTL_MS`), then the call. Nothing is recorded yet: `settleVideo` does when the
     * job ends. A call the provider refuses releases the reservation and throws, masked like every failure.
     */
    async startVideo(call: VideoCall): Promise<VideoStarted> {
      await assertCanWork(db, call.orgId, call.agentId);
      const model = call.request.model;
      const info = videoModelInfo(model);
      if (!info) throw new ValidationError(`Video model ${model} is not in the catalog`, "videos.model_unavailable");
      const request = checkedVideoRequest(info, call.request);
      const provider = providerFor(info.provider);
      if (!provider.startVideo || !provider.checkVideo)
        throw new ValidationError(`${label(info.provider)} makes no videos here`, "videos.model_unavailable");
      const row =
        call.agent && call.agent.id === call.agentId && call.agent.orgId === call.orgId
          ? call.agent
          : await getAgent(db, call.orgId, call.agentId);
      if (!row || row.archivedAt) throw new NotFoundError("Agent not found");
      const agent = await withEffectiveBudget(db, row);
      // As pictures: a personal source never thinks on a workspace key it isn't lent, nor reads a confidential thread.
      // A provider the workspace configures, as a picture's (ADR 0283, nineteenth round): no reached personal run's words.
      const key =
        (await checkModelSource(call, false, true)) && agent.scope !== "personal"
          ? await personalWorkspaceKey(call.orgId, info.provider, model)
          : await imageKey(call.orgId, info.provider, model, agent);
      if (key.endpoint) throw new ValidationError("This endpoint makes no videos", "videos.model_unavailable");
      const personId = (agent.scope === "personal" ? agent.ownerUserId : call.personId) ?? null;
      if (personId) await assertPersonUnderLimit(db, call.orgId, personId, now());
      if (personId && agent.scope === "personal") await assertPersonalUnderBudget(db, call.orgId, personId, now());
      const worst = maxVideoCostNanoUsd(model, request);
      const { reservation } = await reserveBudget(
        agent,
        { amount: worst, fit: (left) => (left >= worst ? { amount: worst, maxTokens: 0 } : null) },
        0,
        VIDEO_RESERVATION_TTL_MS,
      ).catch(async (error: unknown) => {
        if (error instanceof BudgetExceededError && !error.byReservations)
          await budgetExhausted(agent, error.spentNanoUsd).catch(() => {});
        throw error;
      });
      try {
        await checkModelSource(call, false, true);
        const job = await provider.startVideo(
          { ...request, model: info.apiModel, ...(call.signal ? { signal: call.signal } : {}) },
          { apiKey: key.apiKey },
        );
        return {
          jobId: job.jobId,
          model,
          provider: info.provider,
          credentialId: key.credentialId,
          reservationId: reservation?.id ?? null,
          request,
        };
      } catch (error) {
        await db.transaction((tx) => settle(tx, reservation, 0, agent));
        throw masked(error, label(info.provider), key);
      }
    },

    /**
     * Where a clip's job stands (ADR 0293), asked with the key it was made with (the same rule as `startVideo` picks
     * it again). A failure the provider reports comes back masked like one it throws.
     */
    async checkVideo(call: {
      orgId: string;
      agentId: string;
      model: string;
      jobId: string;
      signal?: AbortSignal;
    }): Promise<VideoCheck> {
      const info = videoModelInfo(call.model);
      if (!info)
        throw new ValidationError(`Video model ${call.model} is not in the catalog`, "videos.model_unavailable");
      const provider = providerFor(info.provider);
      if (!provider.checkVideo)
        throw new ValidationError(`${label(info.provider)} makes no videos here`, "videos.model_unavailable");
      const agent = await getAgent(db, call.orgId, call.agentId);
      const key = await imageKey(call.orgId, info.provider, call.model, agent ?? null);
      let check: VideoCheck;
      try {
        check = await provider.checkVideo(call.jobId, {
          apiKey: key.apiKey,
          ...(call.signal ? { signal: call.signal } : {}),
        });
      } catch (error) {
        throw masked(error, label(info.provider), key);
      }
      if (check.state !== "failed") return check;
      const failure = masked(check.error, label(info.provider), key);
      return { state: "failed", error: failure instanceof ProviderError ? failure : check.error };
    },

    /**
     * A clip's job ended (ADR 0293): its reservation released, and when the clip was made, one `usage_records` row of
     * kind `video` with the cost the provider reported (where it reports one) or the catalog's price of its seconds,
     * the run, the agent and the person. A clip that wasn't made costs nothing.
     */
    async settleVideo(input: {
      orgId: string;
      agentId: string;
      personId: string | null;
      runId: string | null;
      model: string;
      credentialId: string | null;
      reservationId: string | null;
      request: Pick<VideoRequest, "seconds" | "resolution" | "audio">;
      made: boolean;
      reportedCost?: number;
    }): Promise<{ usageRecordId: string | null; costNanoUsd: number }> {
      const info = videoModelInfo(input.model);
      const [held] = input.reservationId
        ? await db
            .select({
              id: budgetReservations.id,
              agentId: budgetReservations.agentId,
              periodStart: budgetReservations.periodStart,
            })
            .from(budgetReservations)
            .where(and(eq(budgetReservations.orgId, input.orgId), eq(budgetReservations.id, input.reservationId)))
        : [];
      const row = await getAgent(db, input.orgId, input.agentId);
      if (!row) return { usageRecordId: null, costNanoUsd: 0 };
      const agent = await withEffectiveBudget(db, row);
      if (!input.made || !info) {
        if (held) await db.transaction((tx) => settle(tx, held, 0, agent));
        return { usageRecordId: null, costNanoUsd: 0 };
      }
      const cost = videoCostNanoUsd(input.model, input.request, info.reportsCost ? input.reportedCost : undefined);
      const { record, spent, personSpent } = await settleCall({
        agent,
        reservation: held ?? null,
        runId: input.runId,
        personId: input.personId,
        credentialId: input.credentialId,
        provider: info.provider,
        model: input.model,
        requestedModel: input.model,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        reportedCost: cost,
        kind: "video",
        personal: agent.scope === "personal",
      });
      await checkThresholds(agent, spent, record.cost);
      if (input.personId && personSpent !== null)
        await personSpendAdded(
          db,
          { orgId: input.orgId, personId: input.personId, amountNanoUsd: record.cost, at: now() },
          personSpent,
        );
      return { usageRecordId: record.id, costNanoUsd: record.cost };
    },

    /**
     * The video models a workspace can use now (ADR 0293), in the catalog's order (its default first): those whose
     * provider has a key it would call with (its own or the platform's) and an adapter that makes clips. No key is
     * decrypted.
     */
    async availableVideoModels(orgId: string): Promise<string[]> {
      const providers = new Map<string, boolean>();
      const out: string[] = [];
      for (const id of VIDEO_MODEL_IDS) {
        const provider = VIDEO_CATALOG[id]?.provider;
        if (!provider || !deps.providers[provider]?.startVideo) continue;
        if (!providers.has(provider)) providers.set(provider, await providerHasKey(orgId, provider));
        if (providers.get(provider)) out.push(id);
      }
      return out;
    },

    /**
     * Usage of a non-model service called for an org (e.g. the Jev router):
     * recorded like every call, with its kind and provider, billed to the server's own key (`platform`).
     */
    async recordExternalUsage(input: {
      orgId: string;
      /** The agent and run the call was for (recorded, not billed to its budget). */
      agentId?: string | null;
      runId?: string;
      /** `agent`: a tool's own service for an agent's run (web search), never billed to its budget. */
      kind: "router" | "agent";
      provider: string;
      model: string;
      /** What was asked for, when it isn't the model: a Jev call's judgment (`auto_model`), so spend per judgment shows. */
      requestedModel?: string;
      inputTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }) {
      const [row] = await db
        .insert(usageRecords)
        .values({
          orgId: input.orgId,
          agentId: input.agentId ?? null,
          runId: input.runId,
          kind: input.kind,
          credentialId: null,
          provider: input.provider,
          model: input.model,
          requestedModel: input.requestedModel ?? input.model,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          costNanoUsd: input.costNanoUsd,
          billedTo: "platform",
          createdAt: now(),
        })
        .returning({ id: usageRecords.id });
      return row?.id ?? null;
    },

    /** Whether embeddings are available (else search falls back to full-text only). */
    hasEmbeddings: () => deps.embeddings !== undefined,

    /**
     * Embeds texts for the organization's search index (kind `embedding`, no agent), within a timeout: a query's is
     * short, a run waits on it. Null when no embedding provider is configured, when none of `kinds` gets vectors (the
     * kinds the texts are, or that a query searches; absent: any), or on a workspace that may not work. Throws when
     * the provider fails or a query's wait ends first, and callers go on with words alone; the failure that makes
     * `EMBED_FAILURES_REPORTED` in a row is reported. The same words of a query share one call: asked early (a run
     * asks when it reads its trigger), its vector is often there when memory and the wiki search.
     */
    async embed(call: {
      orgId: string;
      agentId?: string;
      runId?: string;
      channelId?: string;
      threadRootId?: string;
      texts: string[];
      inputType: "document" | "query";
      kinds?: readonly SearchKind[];
    }) {
      const embeddings = deps.embeddings;
      if (!embeddings || call.texts.length === 0) return null;
      const embedded = embeddings.kinds;
      const wanted = call.kinds?.length ? call.kinds : embedded;
      if (embedded && !wanted?.some((k) => embedded.includes(k))) return null;
      if (
        (await checkModelSource(call, true).catch(() => true)) ||
        (call.channelId && (await isPersonalDm(db, call.orgId, call.channelId))) ||
        (call.threadRootId && (await threadIsConfidential(db, call.orgId, call.threadRootId)))
      )
        return null;
      // Null, not a refusal: people on a hold still read and search, with full text alone.
      if (await standingRefusal(db, call.orgId)) return null;
      if (call.inputType === "document") return embedCall(embeddings, call, EMBED_DOCUMENT_TIMEOUT_MS);
      const waitMs = embeddings.queryTimeoutMs ?? EMBED_QUERY_TIMEOUT_MS;
      const key = `${call.orgId}\0${call.texts.join("\0")}`;
      let kept = queryVectors.get(key);
      const askedAt = Date.now();
      const wait = askedAt < slowSpellUntil ? Math.min(waitMs, EMBED_SLOW_SPELL_WAIT_MS) : waitMs;
      if (!kept || Date.now() - kept.at > QUERY_VECTOR_TTL_MS) {
        const once = () => embedCall(embeddings, call, waitMs * EMBED_QUERY_CALL_WAITS);
        const first = once();
        const result =
          EMBED_QUERY_HEDGE_MS >= waitMs
            ? first
            : Promise.any([
                first,
                new Promise<EmbeddingResult>((resolve, reject) => {
                  let sent = false;
                  const hedge = setTimeout(() => {
                    sent = true;
                    once().then(resolve, reject);
                  }, EMBED_QUERY_HEDGE_MS);
                  // Answered, or failed before the hedge: no second call (a failure is the query's at once).
                  first.then(
                    () => clearTimeout(hedge),
                    (error) => {
                      if (sent) return;
                      clearTimeout(hedge);
                      reject(error);
                    },
                  );
                }),
              ]).catch((error) => {
                throw error instanceof AggregateError ? error.errors[0] : error;
              });
        // Answered within the whole wait: the spell, if any, is over.
        result.then(
          () => {
            if (Date.now() - askedAt < waitMs) slowSpellUntil = 0;
          },
          () => {},
        );
        const entry = { at: Date.now(), result };
        kept = entry;
        queryVectors.delete(key);
        queryVectors.set(key, entry);
        if (queryVectors.size > QUERY_VECTORS_KEPT) queryVectors.delete(queryVectors.keys().next().value as string);
        result.catch(() => {
          if (queryVectors.get(key) === entry) queryVectors.delete(key);
        });
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (wait === waitMs) slowSpellUntil = Date.now() + EMBED_SLOW_SPELL_MS;
          reject(new ProviderError(`the embeddings server took more than ${wait} ms`, true));
        }, wait);
      });
      return Promise.race([kept.result, waited]).finally(() => clearTimeout(timer));
    },

    /**
     * One cheap real call with a key that isn't saved yet (or was just changed), so "connected" is never a guess. A
     * held workspace calls no model: its key stays unchecked. What the call used is recorded once the key has its row
     * (`record`), as a `summary` call of the organization.
     */
    async verifyKey(input: KeyToVerify): Promise<KeyCheck> {
      // ponytail: `record(id, owner)` bills a person's own key's test call to them (ADR 0283 §8).
      const provider = deps.providers[input.provider];
      if (!provider || (await standingRefusal(db, input.orgId))) return { state: "unchecked" };
      if (input.provider === "openrouter") await ensureOpenRouterModels().catch(() => {});
      if (input.provider === "vercel") await ensureVercelModels();
      const request = keyCheckRequest(input.provider, AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS));
      if (!request) return { state: "unchecked" };
      try {
        const vercelRouting =
          input.provider === "vercel" ? await vercelRoutingFor(request.model, input.key.gateway) : undefined;
        const result = await provider.stream(request, { ...input.key, vercelRouting, onDelta: () => {} });
        return {
          state: "ok",
          record: async (credentialId, owner) => {
            await recordUsage(db, {
              orgId: input.orgId,
              agentId: null,
              kind: "summary",
              credentialId,
              provider: input.provider,
              model: result.model,
              requestedModel: request.model,
              usage: result.usage,
              reportedCost: result.costNanoUsd,
              gatewayUsage: result.gatewayUsage,
              vercelRouting,
              partial: false,
              ...(owner ? { billedTo: "person" as const, personId: owner } : {}),
            });
          },
        };
      } catch (error) {
        const refusal = error instanceof ProviderError ? keyRefusalOf(error) : null;
        if (!refusal || !(error instanceof ProviderError)) return { state: "unchecked" };
        return {
          state: "refused",
          refusal,
          said: withoutKey(error.said ?? keyFailureWords(error.message), input.key.apiKey),
        };
      }
    },

    /**
     * `verifyKey` on a stored key; null when the org has no such key. The key stays here, only the result leaves. A
     * person's own key is found only with its `owner` (ADR 0283 §8).
     */
    async verifyStoredKey(orgId: string, credentialId: string, owner: string | null = null) {
      const credential = await decryptCredential(db, deps.keyWrappers, orgId, credentialId, owner);
      if (!credential) return null;
      const { provider, apiKey, workspaceId, options } = credential;
      // A workspace endpoint has no cheap catalog model to test its key with (`keyCheckRequest`): what its own models'
      // last tests said of it is the answer (`endpointKeyCheck`), so a saved endpoint key isn't reported as unchecked.
      if (provider === "custom") {
        const checked = endpointKeyCheck((options?.endpoint?.models ?? []).map((m) => m.check)) === "ok";
        // No call is made here, so there is no usage to record.
        const result: KeyCheck = checked ? { state: "ok", record: async () => {} } : { state: "unchecked" };
        return { provider, result };
      }
      const key = {
        apiKey,
        ...(workspaceId ? { workspaceId } : {}),
        ...(options?.organization ? { organization: options.organization } : {}),
        ...(options?.project ? { project: options.project } : {}),
        ...(options?.gateway ? { gateway: options.gateway } : {}),
      };
      return { provider, result: await this.verifyKey({ orgId, provider, key }) };
    },

    /** A call for the organization (router, summaries). Not streamed to anyone; no agent budget. */
    async complete(call: OrgCall): Promise<GatewayResult> {
      await assertCanWork(db, call.orgId, call.agentId);
      const personal = await checkOrgModelSource(call);
      const providerId = modelProvider(call.model);
      if (!providerId) throw new ValidationError(`Model ${call.model} is not in the catalog`);
      const isEndpoint = providerId === "custom";
      const timeout = isEndpoint ? AbortSignal.timeout(ENDPOINT_TASK_TIMEOUT_MS) : undefined;
      const signal = timeout && call.signal ? AbortSignal.any([timeout, call.signal]) : (timeout ?? call.signal);
      const provider = providerFor(providerId);
      const key = personal
        ? await personalWorkspaceKey(call.orgId, providerId, call.model)
        : await orgKey(call.orgId, providerId, call.model);
      const background = isEndpoint && !call.endpointCheck && !call.interactive;
      const parsed = parseCustomModel(call.model);
      if (background && (!parsed || !systemEndpointAllows(key.endpointSettings, parsed.model)))
        throw new MissingCredentialError("This endpoint is not ready for workspace background tasks");
      if (background && !(await endpointSourcesAllowed(db, call.orgId, call.sources))) throw new EndpointSourceError();
      const failureKey = background ? `${call.orgId}:${key.credentialId}` : null;
      if (failureKey && (endpointFailures.get(failureKey) ?? 0) >= 2)
        throw new ProviderError("The endpoint is cooling down after failed background tasks", true);
      const failed = () => {
        if (failureKey) endpointFailures.set(failureKey, (endpointFailures.get(failureKey) ?? 0) + 1);
      };
      const info = await infoFor(call.orgId, call.model);
      const vercelRouting = providerId === "vercel" ? await vercelRoutingFor(call.model, key.gateway) : undefined;
      const request: ModelRequest = {
        model: call.model,
        system: call.system,
        messages: call.messages,
        maxTokens: call.maxTokens,
        ...(call.tools ? { tools: call.tools } : {}),
        outputSchema: call.outputSchema,
        effort: call.effort,
        signal,
      };
      const base = {
        orgId: call.orgId,
        agentId: call.agentId ?? null,
        kind: call.kind,
        runId: call.runId,
        credentialId: key.credentialId,
        provider: providerId,
        requestedModel: call.model,
        vercelRouting,
      };
      let result: ModelResult;
      const beforeDispatch = () => checkOrgModelSource(call);
      try {
        request.maxTokens = await capOf(
          call.maxTokens,
          vercelRouting?.models[0].info ?? info,
          provider,
          call.model,
          key,
          signal,
        );
        signal?.throwIfAborted();
        if (call.history)
          request.messages = [
            ...request.messages,
            orgHistory(call.history, request, background ? contextWindowOf(call.model) : undefined),
          ];
        // The endpoint can be turned off while its output-limit lookup is in flight.
        if (background && parsed) {
          const [current] = await db
            .select({ options: providerCredentials.options })
            .from(providerCredentials)
            .where(
              and(
                eq(providerCredentials.id, parsed.credentialId),
                eq(providerCredentials.orgId, call.orgId),
                isNull(providerCredentials.revokedAt),
              ),
            );
          if (!systemEndpointAllows(current?.options.endpoint, parsed.model))
            throw new MissingCredentialError("This endpoint is not ready for workspace background tasks");
          signal?.throwIfAborted();
        }
        result = await streamWithinCap(
          provider,
          request,
          {
            apiKey: key.apiKey,
            workspaceId: key.workspaceId,
            endpoint: key.endpoint,
            vercelRouting,
            onDelta: () => {},
          },
          key,
          beforeDispatch,
        );
      } catch (error) {
        if (signal?.aborted || error instanceof ProviderError) failed();
        const usage =
          error instanceof ProviderError ? await partialUsage(error, provider, request, key, beforeDispatch) : null;
        const served = error instanceof ProviderError ? error.partial?.vercel : undefined;
        if (usage)
          await recordUsage(db, {
            ...base,
            model: served?.model ?? call.model,
            usage,
            gatewayUsage: served?.usage,
            partial: true,
          });
        throw masked(error, label(providerId), key);
      }
      const record = await recordUsage(db, {
        ...base,
        model: result.model,
        usage: result.usage,
        reportedCost: result.costNanoUsd,
        gatewayUsage: result.gatewayUsage,
        partial: false,
      });
      if (background && call.outputSchema && !result.structuredTool) {
        failed();
        throw new ProviderError("The endpoint did not call the structured-output tool", false);
      }
      if (failureKey) endpointFailures.delete(failureKey);
      return { ...result, usageRecordId: record.id, costNanoUsd: record.cost, maxTokens: request.maxTokens };
    },
  };
}

export type ModelGateway = ReturnType<typeof createModelGateway>;

/**
 * Budget hook that tells the agent's owner over the WebSocket
 * (`budget.warning` / `budget.exhausted`), or everyone holding its owner role; an agent with neither tells
 * the organization's admins.
 */
export function notifyOwnerOnBudget(pubsub: PubSub, db?: Database): NonNullable<ModelGatewayDeps["onBudgetThreshold"]> {
  return async ({ agent, level, spentNanoUsd, budgetNanoUsd }) => {
    const owners = db ? await agentOwnerIds(db, agent.orgId, agent) : agent.ownerUserId ? [agent.ownerUserId] : [];
    const recipients = owners.length > 0 ? owners : db ? await adminIds(db, agent.orgId) : [];
    for (const userId of recipients) {
      // A percentage only: owners who aren't admins never see money.
      await publishUserEvent(pubsub, agent.orgId, userId, {
        type: `budget.${level}`,
        agentId: agent.id,
        percent: budgetPercent(spentNanoUsd, budgetNanoUsd),
      });
    }
  };
}

/**
 * Who in an organization may `permission` (ADR 0085), owners included: by default who manages agents, who
 * decides when an agent has no owner.
 */
export async function adminIds(db: Database, orgId: string, permission: RolePermission = "manage_agents") {
  const rows = await db
    .select({ userId: schema.organizationMembers.userId })
    .from(schema.organizationMembers)
    .where(
      and(eq(schema.organizationMembers.orgId, orgId), maySql(orgId, schema.organizationMembers.userId, permission)),
    );
  return rows.map((r) => r.userId);
}
