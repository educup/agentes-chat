import type { KeyWrapper } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, gte, or, schema, sql } from "@agenteschat/db";
import { type AuditEntry, auditEveryOrg } from "./audit";
import { openSecret, sealSecret } from "./crypto";
import { ConflictError, ValidationError } from "./errors";
import {
  createJevDecisionCatalog,
  DECISION_MODEL_ID,
  gatewayAnswersOf,
  JEV_MAX_FALLBACKS,
  type JevDecisionModel,
  type JevGatewaySettings,
  jevGatewayCheckUnavailable,
  jevModelInvalid,
  jevModelRefused,
  VERCEL_DECISIONS_URL,
} from "./jev-vercel";
import type { JudgeQuestion } from "./judge";
import { monthStartUtc } from "./usage";

const { instanceSecrets, usageRecords } = schema;

/**
 * The installation's key for Jev (ADR 0073): `TYPESAFE_API_KEY`, else the one its owner adds in Settings. A
 * TypeSafe key calls TypeSafe's API; an OpenRouter key calls the same Jev through OpenRouter's Decisions route,
 * which takes TypeSafe's request as written (§9). Read on every call, so a saved key works without a restart. Live
 * calls report how they went, and a broken key is skipped for a while, so the next step decides at once instead of
 * waiting on it.
 */

/** How a call with the key went. `unchecked`: a key nobody has called with yet. */
export type JevState = "off" | "unchecked" | "ok" | "invalid" | "no_credit" | "rate_limited" | "down";
/** What screens show: the two states the key's owner can fix. A limit, an outage or a slow answer reads `ok`. */
export type JevShownState = "off" | "ok" | "invalid" | "no_credit";

/** Where Jev is called and paid: TypeSafe's own API, or OpenRouter with an OpenRouter key (ADR 0073 §9). */
export type JevVia = "typesafe" | "openrouter" | "vercel";

export { JEV_MAX_FALLBACKS, type JevGatewaySettings } from "./jev-vercel";

const VIA = {
  typesafe: { name: "TypeSafe", url: "https://api.typesafe.ai", path: "/v1/systemone" },
  openrouter: { name: "OpenRouter", url: "https://openrouter.ai", path: "/api/alpha/decisions" },
  vercel: { name: "Vercel AI Gateway", url: VERCEL_DECISIONS_URL, path: "/typesafe/v1/systemone" },
};

/** OpenRouter's keys start with `sk-or-` (`sk-or-v1-…`); any other key is TypeSafe's. */
export const jevViaOf = (key: string): Exclude<JevVia, "vercel"> =>
  key.startsWith("sk-or-") ? "openrouter" : "typesafe";

/**
 * Jev's name on OpenRouter: the aliases go to `~typesafe/jev-latest`, which also answers images and boxes there
 * (OpenRouter has no preview alias); a release such as `jev-1.14` to `typesafe/jev-1.14`.
 */
export const openRouterJevModel = (model: string) =>
  model === "jev-latest" || model === "jev-preview" ? "~typesafe/jev-latest" : `typesafe/${model}`;

/** OpenRouter's attribution: the product, never a self-hosted server's own address (as for its models, ADR 0087 §5). */
const OPENROUTER_HEADERS = { "HTTP-Referer": "https://agentes.chat", "X-OpenRouter-Title": "agentes.chat" };

export interface JevKeyView {
  source: "env" | "settings" | null;
  /** Who the key is from. Null: no key, or a saved one this server can't open. */
  via: JevVia | null;
  /** The key's last 4 characters. The key itself never leaves the server. */
  hint: string | null;
  state: JevShownState;
  gateway?: JevGatewaySettings;
}

export interface JevKey {
  /** Resolves once the saved key was read (no TypeSafe call), so `usable()` is right from the first call. */
  ready(): Promise<void>;
  /** The key for a call now. Null: none, or skipped for now. */
  key(): Promise<string | null>;
  /** Whether a call now would get a key. */
  usable(): boolean;
  /** How a call went. `key`: the one it was made with, so an answer for a key replaced since is dropped. */
  report(state: JevState, retryAfterMs?: number, key?: string): void;
  view(): Promise<JevKeyView>;
  target(): Promise<JevTarget | null>;
  decisionModels(): Promise<JevDecisionModel[]>;
  /** Checked with TypeSafe or OpenRouter first: a refused key is never stored (`jev_key_invalid`). */
  /** `from`: a workspace's own key it was copied from (§9), named in the audit rows. */
  save(
    apiKey: string | undefined,
    userId: string,
    from?: { orgId: string; credentialId: string },
    gateway?: JevGatewaySettings,
  ): Promise<JevKeyView>;
  remove(userId: string): Promise<JevKeyView>;
  /** Asks again. An answer that says nothing about the key leaves its state as it was. */
  check(): Promise<JevKeyView>;
}

/** A fixed key (evals, tests), or the installation's. */
export type JevKeySource = string | (Pick<JevKey, "key" | "report" | "usable"> & Partial<Pick<JevKey, "target">>);

type DecisionCatalog = ReturnType<typeof createJevDecisionCatalog>;
type JevTarget =
  | { apiKey: string; via: "typesafe" | "openrouter" }
  | {
      apiKey: string;
      via: "vercel";
      gateway: JevGatewaySettings;
      decisionModels: DecisionCatalog;
      identity: string;
    };

export async function resolveJevTarget(source: JevKeySource): Promise<JevTarget | null> {
  if (typeof source !== "string" && source.target) return source.target();
  const apiKey = typeof source === "string" ? source : await source.key();
  return apiKey ? { apiKey, via: jevViaOf(apiKey) } : null;
}

function targetIdentity(target: JevTarget) {
  return target.via === "vercel" ? target.identity : target.apiKey;
}

/** No Jev key to call with now: the next step decides. */
export class JevOffError extends Error {
  constructor() {
    super("Jev has no key now");
    this.name = "JevOffError";
  }
}

const NAME = "typesafe";
const AAD = `instance-secret|${NAME}`;
// A newline keeps this format apart from old plaintext keys, including if a server rolls back.
const GATEWAY_PREFIX = "jev-gateway-v1\n";
const BAD_KEY_SKIP_MS = 30 * 60_000;
// TypeSafe's errors page says only "retry after a short delay" when `retry-after` is absent.
const RATE_LIMIT_SKIP_MS = 10_000;
const DOWN_SKIP_MS = 60_000;
const DOWNS_TO_SKIP = 3;
const REREAD_MS = 60_000;
const CHECK_TIMEOUT_MS = 5000;
const CREDIT_WORDS = /credit|balance|billing|payment|funds/i;
// A key is printable ASCII. Anything else, like a pasted curly quote or zero-width space, fails in fetch before the
// request leaves, which would read as an outage and keep a key TypeSafe never saw.
const KEY_SHAPE = /^[\x21-\x7E]+$/;

/**
 * What an answer says about the key, first match first. Null: the request's own fault (400, 404, 413, 415, 422,
 * such as an image outside 280 to 1568 px a side), which says nothing about the key. TypeSafe documents no status
 * for an account out of credit, so both 402 and credit words in the body count: TypeSafe's `detail`, OpenRouter's
 * `error.message`. Through OpenRouter (`via`), a 403 is also a key past its own spending limit (out of credit) or input
 * its moderation flagged (the request's fault), and a 404 an outage: its alpha route or Jev's name there moved, and
 * every call would fail the same way. Vercel uses the HTTP status and structured error types for key health.
 */
export function jevStateOf(status: number, body?: unknown, via: JevVia = "typesafe"): JevState | null {
  if (status >= 200 && status < 300) return "ok";
  if (via === "vercel") {
    if (status === 429) return "rate_limited";
    if (status >= 500) return "down";
    if (status === 401) return "invalid";
    if (status === 402) return "no_credit";
    if (status < 400 || status === 408) return null;

    const error = body as { error_type?: unknown; error?: { type?: unknown } } | null;
    const code = error?.error?.type ?? error?.error_type;
    if (code === "insufficient_credits" || code === "quota_for_entity_exceeded") return "no_credit";
    if (status === 403 && (code === "authentication_error" || code === "invalid_api_key")) return "invalid";
    return null;
  }
  const b = body as
    | { detail?: { error_type?: unknown; message?: unknown } | string; error?: { message?: unknown } }
    | null
    | undefined;
  const detail = b?.detail;
  const words = `${typeof detail === "string" ? detail : `${detail?.error_type ?? ""} ${detail?.message ?? ""}`} ${
    typeof b?.error?.message === "string" ? b.error.message : ""
  }`;
  if (status === 402 || CREDIT_WORDS.test(words)) return "no_credit";
  if (via === "openrouter") {
    if (status === 403 && /key limit/i.test(words)) return "no_credit";
    if (status === 403 && /flagged|moderation/i.test(words)) return null;
    if (status === 404) return "down";
  }
  // 403 is TypeSafe's answer to a request without a key (probed 2026-10-26), and OpenRouter's to a key it won't serve.
  if (status === 401 || status === 403) return "invalid";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "down";
  return null;
}

export interface JevCall {
  /** TypeSafe's request: `model` is TypeSafe's name (`jev-latest`), renamed for OpenRouter. */
  body: { model: string } & Record<string, unknown>;
  timeoutMs: number;
  /** TypeSafe's own headers (`TypeSafe-Danger-Zone-Images`): OpenRouter sets what Jev needs itself. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  baseURL?: string;
  vision?: boolean;
  calibrated?: boolean;
  waitForCatalog?: boolean;
}

/**
 * One `POST /v1/systemone` to TypeSafe, or `POST /api/alpha/decisions` to OpenRouter with an OpenRouter key: the
 * same request and the same answer (`answers`, `usage`), with OpenRouter's model name. `state` is null when our own
 * deadline passed or the answer is the request's fault.
 */
interface JevResponse {
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number };
  answers?: unknown;
}

async function systemOne(target: JevTarget, call: JevCall) {
  const { apiKey, via } = target;
  const route = VIA[via];
  const base = via === "typesafe" ? (call.baseURL ?? route.url).replace(/\/$/, "") : route.url;
  const auth = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  let headers: Record<string, string> =
    via === "openrouter" ? { ...auth, ...OPENROUTER_HEADERS } : { ...auth, ...call.headers };
  let payload: Record<string, unknown> =
    via === "openrouter" ? { ...call.body, model: openRouterJevModel(call.body.model) } : call.body;
  let chain: string[] = [];
  const questions = (call.body.questions ?? {}) as Record<string, JudgeQuestion>;
  if (via === "vercel") {
    const models = new Map(
      (await target.decisionModels(call.waitForCatalog === true)).map((model) => [model.id, model]),
    );
    const hasBox = Object.values(questions).some((question) => question.type === "box");
    chain = [target.gateway.model, ...target.gateway.fallbacks].filter((id) => {
      const model = models.get(id);
      return model && (!call.vision || (model.images && (!hasBox || id.startsWith("typesafe-ai/"))));
    });
    const [model, ...fallbacks] = chain;
    if (!model) throw jevModelRefused();
    const { state, assets } = call.body;
    // Build from an allowlist: even a caller's extra headers or fields cannot enable reporting or reasoning.
    headers = call.vision ? { ...auth, "TypeSafe-Danger-Zone-Images": "true" } : auth;
    payload = {
      model,
      state,
      questions,
      ...(call.vision && assets ? { assets } : {}),
      providerOptions: {
        gateway: {
          only: [...new Set(chain.map((id) => id.split("/")[0]))],
          ...(fallbacks.length ? { models: fallbacks } : {}),
        },
      },
    };
  }
  let res: Response;
  let body: unknown;
  try {
    res = await (call.fetch ?? fetch)(base + route.path, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(call.timeoutMs),
      ...(via === "vercel" ? { redirect: "error", verbose: false } : {}),
    });
    body = await res.json().catch(() => null);
  } catch (error) {
    // A deadline we set says the request was slow, not that the provider is down.
    const late = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { state: late ? null : ("down" as const), status: 0, body: null };
  }
  let state = jevStateOf(res.status, body, via);
  const named = body as JevResponse | null;
  if (via === "openrouter" && typeof named?.model === "string") named.model = named.model.replace(/^~?typesafe\//, "");
  let refused = false;
  if (via === "vercel" && state === "ok") {
    const meta = (
      body as { provider_metadata?: { gateway?: { cost?: unknown; routing?: { canonicalSlug?: string } } } } | null
    )?.provider_metadata?.gateway;
    const reportedModels = [
      res.headers.get("x-ai-gateway-decision-fallback-final-model"),
      meta?.routing?.canonicalSlug,
      named?.model,
    ].filter((id) => id !== null && id !== undefined);
    const served = reportedModels[0];
    const outsideChain = reportedModels.some((id) => !chain.includes(id));
    const cost = typeof meta?.cost === "string" && meta.cost.trim() ? Number(meta.cost) : meta?.cost;
    const answers = outsideChain ? [] : gatewayAnswersOf(questions, named?.answers);
    if (!named || typeof served !== "string" || !served || !answers) state = "down";
    else {
      named.model = DECISION_MODEL_ID.test(served) ? served : undefined;
      // Zero cost is authoritative. A missing cost must not be priced as if TypeSafe answered.
      named.usage = { ...named.usage, cost: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : 0 };
      refused =
        outsideChain ||
        answers.some((answer) => answer.type === "refusal" || (call.calibrated && answer.confidence === 0));
    }
  }
  const seconds = Number(res.headers.get("retry-after"));
  return {
    state,
    status: res.status,
    body,
    refused,
    retryAfterMs: seconds > 0 ? seconds * 1000 : undefined,
  };
}

/** A live call with the installation's key: its outcome reported, its answer returned. */
export async function callJev<T>(
  source: JevKeySource,
  call: JevCall,
  target = resolveJevTarget(source),
): Promise<T & { via: JevVia; refused?: boolean }> {
  const connection = await target;
  if (!connection) throw new JevOffError();
  const { via } = connection;
  const r = await systemOne(connection, call);
  if (r.state && typeof source !== "string") source.report(r.state, r.retryAfterMs, targetIdentity(connection));
  if (r.state !== "ok" || r.body === null) {
    if (via === "vercel" && r.status >= 200 && r.status < 300)
      throw new Error("Vercel AI Gateway returned invalid decision answers");
    if (via === "vercel" && r.status >= 400 && r.status < 500 && r.status !== 408 && r.state === null)
      throw jevModelRefused();
    const who = VIA[via].name;
    throw new Error(r.status ? `${who} answered ${r.status}` : `${who} didn't answer`);
  }
  return { ...(r.body as T), via, refused: r.refused };
}

/** A tiny real call (about 50 tokens): only a real call can say that a key has no credit. */
export async function checkJevKey(
  apiKey: string,
  o: { fetch?: typeof fetch; baseURL?: string } = {},
): Promise<JevState> {
  return checkTarget({ apiKey, via: jevViaOf(apiKey) }, o);
}

async function checkTarget(target: JevTarget, options: Pick<JevCall, "fetch" | "baseURL">) {
  const question = {
    type: "noul",
    instructions: "Is the state the word ok?",
    criteria: { true: "The state is the word ok.", false: "The state is something else." },
  };
  const result = await systemOne(target, {
    ...options,
    timeoutMs: CHECK_TIMEOUT_MS,
    body: { model: "jev-latest", state: "ok", questions: { ok: question } },
    calibrated: true,
    waitForCatalog: true,
  });
  if (target.via === "vercel") {
    if (result.refused || (result.status >= 400 && result.status !== 408 && result.state === null))
      throw jevModelRefused();
    if (result.state !== "ok" && result.state !== "invalid" && result.state !== "no_credit")
      throw jevGatewayCheckUnavailable();
  }
  return result.state ?? "unchecked";
}

/** Jev's calls this month (UTC), every workspace together: what the key's account pays for. */
export async function jevMonth(db: Database, now = new Date()) {
  // ponytail: scans the month's usage rows. Only a self-hosted server's owner asks (404 on the Cloud).
  const [row] = await db
    .select({ decisions: sql<number>`count(*)::int`, cost: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)` })
    .from(usageRecords)
    .where(
      and(
        or(
          eq(usageRecords.provider, "typesafe"),
          and(
            eq(usageRecords.provider, "vercel"),
            eq(usageRecords.kind, "router"),
            eq(usageRecords.billedTo, "platform"),
          ),
        ),
        gte(usageRecords.createdAt, monthStartUtc(now)),
      ),
    );
  return { decisions: row?.decisions ?? 0, costNanoUsd: Number(row?.cost ?? 0) };
}

/** Deletes the saved key, with a `jev.key_removed` row in each organization. Processes drop it at their next read. */
export async function deleteJevKey(tx: Executor, actor: AuditEntry["actor"]) {
  const [gone] = await tx
    .delete(instanceSecrets)
    .where(eq(instanceSecrets.name, NAME))
    .returning({ hint: instanceSecrets.keyHint });
  if (gone) await auditEveryOrg(tx, NAME, actor, "jev.key_removed", { hint: gone.hint });
}

const envError = () =>
  new ConflictError("The Jev key is set in this server's settings (TYPESAFE_API_KEY).", "jev_key_env");
const invalidError = (via: JevVia) =>
  new ValidationError(
    `${VIA[via].name} didn't accept this key.`,
    via === "vercel" ? "jev_gateway_key_invalid" : "jev_key_invalid",
  );

/**
 * The key and how its calls went, in memory: the saved row is read when built and again every 60 s (a second
 * replica sees a change within that), and the state isn't stored (after a restart it is `unchecked`, shown On).
 */
export function createJevKey(deps: {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  envKey?: string;
  fetch?: typeof fetch;
  baseURL?: string;
  now?: () => number;
}): JevKey {
  const now = deps.now ?? Date.now;
  const env = deps.envKey?.trim() || null;
  // An env key that can't be sent reads as not accepted, and nothing calls with it.
  const envKey = env && KEY_SHAPE.test(env) ? env : null;
  const tsa = { fetch: deps.fetch, baseURL: deps.baseURL };
  /** The saved row as last read. `key` is null when it doesn't open (another `AGENTES_SECRET`). */
  const decisionModels = createJevDecisionCatalog(deps.fetch ?? fetch, now);
  let saved: { target: JevTarget | null; hint: string; ciphertext: string } | null = null;
  let generation = 0;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;
  let state: JevState = env ? (envKey ? "unchecked" : "invalid") : "off";
  let skipUntil = 0;
  let downs = 0;

  const restart = (s: JevState) => {
    state = s;
    skipUntil = 0;
    downs = 0;
  };
  const current = (): JevTarget | null =>
    envKey ? { apiKey: envKey, via: jevViaOf(envKey) } : env ? null : (saved?.target ?? null);
  const openTarget = (secret: string): JevTarget => {
    if (!secret.startsWith(GATEWAY_PREFIX)) return { apiKey: secret, via: jevViaOf(secret) };
    const { apiKey, ...gateway } = JSON.parse(secret.slice(GATEWAY_PREFIX.length)) as JevGatewaySettings & {
      apiKey: string;
    };
    return { apiKey, via: "vercel", gateway, decisionModels, identity: secret };
  };

  async function read() {
    const before = generation;
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    if (before !== generation) return;
    readAt = now();
    if (!row) {
      if (saved) restart("off");
      saved = null;
      return;
    }
    if (saved?.ciphertext === row.ciphertext) return;
    const target = await openSecret(deps.keyWrappers, row, AAD)
      .then(openTarget)
      .catch(() => null);
    if (before !== generation) return;
    saved = { target, hint: row.keyHint, ciphertext: row.ciphertext };
    restart(target ? "unchecked" : "invalid");
  }
  const refresh = () => {
    if (env || now() - readAt < REREAD_MS) return Promise.resolve();
    reading ??= read().finally(() => {
      reading = null;
    });
    return reading;
  };
  const initial = refresh();
  // Awaited by `ready()`; nobody else has to.
  initial.catch(() => {});

  const snapshot = (): JevKeyView => ({
    source: env ? "env" : saved ? "settings" : null,
    via: env ? jevViaOf(env) : (saved?.target?.via ?? null),
    ...(!env && saved?.target?.via === "vercel" ? { gateway: saved.target.gateway } : {}),
    hint: env ? env.slice(-4) : (saved?.hint ?? null),
    state: !env && !saved ? "off" : state === "invalid" || state === "no_credit" ? state : "ok",
  });

  function report(s: JevState, retryAfterMs?: number, key?: string) {
    const target = current();
    if (key !== undefined && (!target || key !== targetIdentity(target))) return;
    const t = now();
    if (s === "ok") restart("ok");
    else if (s === "invalid" || s === "no_credit") {
      state = s;
      skipUntil = t + BAD_KEY_SKIP_MS;
    } else if (s === "rate_limited") skipUntil = t + (retryAfterMs ?? RATE_LIMIT_SKIP_MS);
    // One bad answer never turns Jev off for everyone: only a run of them.
    else if (s === "down" && ++downs >= DOWNS_TO_SKIP) skipUntil = t + DOWN_SKIP_MS;
  }

  return {
    ready: () => initial,
    async key() {
      await refresh();
      return now() < skipUntil ? null : (current()?.apiKey ?? null);
    },
    async target() {
      await refresh();
      return now() < skipUntil ? null : current();
    },
    decisionModels,
    usable: () => current() !== null && now() >= skipUntil,
    report,
    async view() {
      await refresh();
      return snapshot();
    },
    async save(apiKey, userId, from, gateway) {
      if (env) throw envError();
      await refresh();
      // Model-only edits use the current saved key and fail if another write changes it during the check.
      if (apiKey === undefined) await read();
      const previous = saved?.ciphertext;
      const existing = current();
      const key = apiKey?.trim() ?? (gateway && existing?.via === "vercel" ? existing.apiKey : "");
      const via = gateway ? "vercel" : jevViaOf(key);
      if (!KEY_SHAPE.test(key)) throw invalidError(via);
      if (gateway) {
        const chain = [gateway.model, ...gateway.fallbacks];
        const listed = new Set((await decisionModels()).map((model) => model.id));
        if (
          gateway.fallbacks.length > JEV_MAX_FALLBACKS ||
          new Set(chain).size !== chain.length ||
          chain.some((id) => !listed.has(id))
        )
          throw jevModelInvalid();
      }
      const secret = gateway
        ? GATEWAY_PREFIX + JSON.stringify({ apiKey: key, model: gateway.model, fallbacks: gateway.fallbacks })
        : key;
      const target = openTarget(secret);
      const checked = await checkTarget(target, tsa);
      if (checked === "invalid") throw invalidError(via);
      const values = {
        ...(await sealSecret(deps.keyWrapper, secret, AAD)),
        keyHint: key.slice(-4),
        updatedBy: userId,
        updatedAt: new Date(),
      };
      await deps.db.transaction(async (tx) => {
        if (apiKey === undefined && previous) {
          const [updated] = await tx
            .update(instanceSecrets)
            .set(values)
            .where(and(eq(instanceSecrets.name, NAME), eq(instanceSecrets.ciphertext, previous)))
            .returning({ name: instanceSecrets.name });
          if (!updated) throw new ConflictError("The Jev key changed. Reload its settings and try again.");
        } else {
          await tx
            .insert(instanceSecrets)
            .values({ name: NAME, ...values })
            .onConflictDoUpdate({ target: instanceSecrets.name, set: values });
        }
        await auditEveryOrg(tx, NAME, { type: "person", id: userId }, "jev.key_saved", {
          hint: values.keyHint,
          via,
          ...(from ? { fromOrgId: from.orgId, fromCredentialId: from.credentialId } : {}),
        });
      });
      generation++;
      saved = { target, hint: values.keyHint, ciphertext: values.ciphertext };
      readAt = now();
      restart("unchecked");
      if (checked === "ok" || checked === "no_credit") report(checked);
      return snapshot();
    },
    async remove(userId) {
      if (env) throw envError();
      await deps.db.transaction((tx) => deleteJevKey(tx, { type: "person", id: userId }));
      generation++;
      saved = null;
      readAt = now();
      restart("off");
      return snapshot();
    },
    async check() {
      await refresh();
      const target = current();
      if (target) {
        const checked = await checkTarget(target, tsa);
        if (checked === "ok" || checked === "invalid" || checked === "no_credit")
          report(checked, undefined, targetIdentity(target));
      }
      return snapshot();
    },
  };
}
