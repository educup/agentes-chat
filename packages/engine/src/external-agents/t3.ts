import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, schema } from "@agenteschat/db";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { type McpSession, mcpSessionOver, tolerantMcpFetch } from "../connectors/mcp";
import { openSecret, sealSecret, sha256 } from "../crypto";
import { ForbiddenError, ValidationError } from "../errors";
import { callbackFetch } from "../net-guard";
import { type ExternalDeps, managedExternalAgent, requireChange } from "./manage";

const { t3Bindings: b, externalAgents } = schema;
export type Binding = typeof b.$inferSelect;
export type T3Deps = ExternalDeps & {
  publicUrl: string;
  fetch?: typeof fetch;
};
export const T3_JOB = "external_agent.t3";
const id = z.string().min(1).max(256);
export const t3Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("connect"), url: z.string().max(512) }),
  z.object({ action: z.literal("disconnect") }),
  z.object({ action: z.literal("list"), environmentId: id.optional(), search: z.string().max(256).optional() }),
  z.object({
    action: z.literal("bind"),
    environmentId: id,
    threadId: id,
    users: z.array(id).max(200),
    channels: z.array(z.uuid()).max(200),
    acknowledged: z.literal(true),
  }),
]);
const invalid = () => new ValidationError("T3 connection unavailable", "t3.unavailable");
const aad = (r: Pick<Binding, "orgId" | "owner" | "agentId" | "origin">) =>
  JSON.stringify(["t3", r.orgId, r.agentId, r.owner, r.origin]);
const redirect = (d: T3Deps, org: string, agent: string) =>
  new URL(`/api/app/organizations/${org}/external-agents/${agent}/t3/callback`, d.publicUrl).href;
export function t3Origin(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/mcp"
  )
    throw invalid();
  return url.origin;
}

async function oauth(d: T3Deps, origin: string, method: "register" | "token", body: Record<string, unknown>) {
  const register = method === "register";
  const response = await tolerantMcpFetch(d.fetch ?? callbackFetch())(`${origin}/oauth/mcp/${method}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": register ? "application/json" : "application/x-www-form-urlencoded" },
    body: register ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString(),
  });
  if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    await response.body?.cancel();
    throw invalid();
  }
  return response.json() as Promise<unknown>;
}
export const bindingWhere = (r: Binding) =>
  and(eq(b.orgId, r.orgId), eq(b.agentId, r.agentId), eq(b.generation, r.generation));
export async function t3Session(d: T3Deps, r: Binding) {
  if (!r.credential || !r.expires || r.expires.getTime() <= Date.now()) throw invalid();

  const token = await openSecret(d.keyWrappers, r.credential, aad(r));
  const url = new URL(`${r.origin}/mcp`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: tolerantMcpFetch(d.fetch ?? callbackFetch()),
  });
  const session = await mcpSessionOver(transport, AbortSignal.timeout(30000), true);
  return {
    ...session,
    callTool: async (name: string, args: Record<string, unknown>) => {
      const result = await session.callTool(name, args);
      // Provider responses never get to echo the bearer into the settings page or a conversation.
      if (result.content.includes(token) || JSON.stringify(result.data ?? null).includes(token)) throw invalid();
      return result;
    },
  };
}
export async function t3Call<T>(
  s: McpSession,
  name: "t3_environment_links" | "t3_thread_list" | "t3_thread_read" | "t3_thread_send" | "t3_thread_wait",
  args: Record<string, unknown>,
  shape: z.ZodType<T>,
) {
  const result = await s.callTool(name, args);
  if (result.isError) throw invalid();
  return shape.parse(result.data ?? JSON.parse(result.content));
}
const links = z.object({
  environmentId: id,
  links: z.array(z.object({ environmentId: id, label: z.string(), status: z.string(), access: z.string() })),
});
const thread = z.object({
  threadId: id,
  title: z.string(),
  relationshipToParent: z.string().nullish(),
  pinned: z.boolean().optional(),
});
export const selectable = (t: z.infer<typeof thread>, personal: boolean) =>
  t.relationshipToParent !== "subagent" && (personal || (!t.pinned && !/orchestrator/i.test(t.title)));
export async function configureT3(
  d: T3Deps,
  owner: string,
  orgId: string,
  agentId: string,
  input: z.infer<typeof t3Action>,
) {
  await requireChange(d.db, owner, orgId, agentId);
  const { agent } = await managedExternalAgent(d.db, owner, orgId, agentId);
  const where = and(eq(b.orgId, orgId), eq(b.agentId, agentId));
  const [r] = await d.db.select().from(b).where(where);
  if (input.action === "disconnect") {
    await d.db.delete(b).where(where);
    return { state: "disconnected" };
  }
  if (r && r.owner !== owner) return { state: "managed" };
  if (input.action === "status")
    return r
      ? {
          state: r.expires && r.expires.getTime() <= Date.now() ? "expired" : r.state,
          url: `${r.origin}/mcp`,
          environmentId: r.environmentId,
          threadId: r.threadId,
          users: r.allowedUsers,
          channels: r.allowedChannels,
          expires: r.expires?.toISOString(),
        }
      : { state: "disconnected" };
  if (input.action === "connect") {
    const origin = t3Origin(input.url);
    if (r && r.origin !== origin) throw invalid();
    const redirect_uri = redirect(d, orgId, agentId);
    const { client_id } = z.object({ client_id: z.string().min(1).max(10240) }).parse(
      await oauth(d, origin, "register", {
        client_name: "agentes.chat",
        redirect_uris: [redirect_uri],
        grant_types: ["authorization_code"],
        token_endpoint_auth_method: "none",
      }),
    );
    const state = randomBytes(32).toString("base64url"),
      verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256").update(verifier).digest("base64url");
    const wrapper = d.keyWrappers[0];
    if (!wrapper) throw invalid();
    const secret = await sealSecret(wrapper, verifier, aad({ owner, orgId, agentId, origin }) + state);
    const values = {
      pending: JSON.stringify({ hash: sha256(state), client_id, secret }),
      pendingUntil: new Date(Date.now() + 600000),
    };
    if (r) await d.db.update(b).set(values).where(bindingWhere(r));
    else await d.db.insert(b).values({ orgId, agentId, owner, origin, ...values });
    return {
      authorize:
        origin +
        "/oauth/mcp/authorize?" +
        new URLSearchParams({
          client_id,
          redirect_uri,
          response_type: "code",
          code_challenge,
          code_challenge_method: "S256",
          state,
          resource: `${origin}/mcp`,
          scope: "orchestration:read orchestration:operate",
        }),
    };
  }
  if (!r) throw invalid();
  const s = await t3Session(d, r);
  try {
    // The links tool is hidden when linked environments are disabled in T3 Labs.
    // The connected origin still addresses its own environment in that case.
    const env = await t3Call(s, "t3_environment_links", {}, links).catch(() => ({
      environmentId: r.origin,
      links: [] as z.infer<typeof links>["links"],
    }));
    const environments = [
      { value: env.environmentId, label: env.environmentId },
      ...env.links
        .filter((x) => x.status === "reachable" && x.access !== "read-only")
        .map((x) => ({ value: x.environmentId, label: x.label })),
    ];
    const environmentId = input.environmentId ?? env.environmentId;
    if (!environments.some((x) => x.value === environmentId)) throw invalid();
    const target = environmentId === env.environmentId ? {} : { environmentId };
    if (input.action === "list") {
      const { threads } = await t3Call(
        s,
        "t3_thread_list",
        { ...target, allProjects: true, limit: 100, ...(input.search ? { titleContains: input.search } : {}) },
        z.object({ threads: z.array(thread) }),
      );
      return {
        environments,
        environmentId,
        threads: threads
          .filter((t) => selectable(t, agent.scope === "personal"))
          .map((t) => ({ value: t.threadId, label: t.title })),
      };
    }
    if (r.threadId || (agent.scope !== "personal" && !input.users.length)) throw invalid();
    const { thread: t } = await t3Call(
      s,
      "t3_thread_read",
      { ...target, threadId: input.threadId, limit: 1, maxCharsPerItem: 1 },
      z.object({ thread: thread.extend({ archived: z.boolean(), readOnly: z.boolean().optional() }) }),
    );
    if (t.threadId !== input.threadId || t.archived || t.readOnly || !selectable(t, agent.scope === "personal"))
      throw invalid();
    await d.db.transaction(async (tx) => {
      const [a] = await tx.select().from(externalAgents).where(eq(externalAgents.agentId, agentId)).for("update");
      if (!a) throw invalid();
      const changed = await tx
        .update(b)
        .set({
          environmentId: target.environmentId ?? "",
          threadId: t.threadId,
          cursor: a.wakeSeq,
          allowedUsers: agent.scope === "personal" ? [owner] : input.users,
          allowedChannels: agent.scope === "personal" ? [] : input.channels,
          state: "ready",
        })
        .where(and(bindingWhere(r), isNull(b.threadId)))
        .returning({ id: b.agentId });
      if (!changed.length) throw invalid();
    });
    return { state: "ready" };
  } finally {
    await s.close().catch(() => {});
  }
}

export async function finishT3(
  d: T3Deps,
  owner: string,
  orgId: string,
  agentId: string,
  query: { state: string; iss: string; code: string },
) {
  await requireChange(d.db, owner, orgId, agentId);
  await managedExternalAgent(d.db, owner, orgId, agentId);
  const [r] = await d.db
    .select()
    .from(b)
    .where(and(eq(b.orgId, orgId), eq(b.agentId, agentId), eq(b.owner, owner)));
  if (!r?.pending || !r.pendingUntil || r.pendingUntil.getTime() < Date.now() || query.iss !== r.origin)
    throw new ForbiddenError();
  const { hash, client_id, secret } = JSON.parse(r.pending);
  if (hash !== sha256(query.state)) throw new ForbiddenError();
  const claimed = await d.db
    .update(b)
    .set({ pending: null, pendingUntil: null })
    .where(and(bindingWhere(r), eq(b.pending, r.pending)))
    .returning({ agent: b.agentId });
  if (!claimed.length) throw invalid();
  const code_verifier = await openSecret(d.keyWrappers, secret, aad(r) + query.state);
  const token = z
    .object({ access_token: z.string().min(1), scope: z.string(), expires_in: z.number().positive() })
    .parse(
      await oauth(d, r.origin, "token", {
        grant_type: "authorization_code",
        client_id,
        redirect_uri: redirect(d, orgId, agentId),
        code: query.code,
        code_verifier,
        resource: `${r.origin}/mcp`,
      }),
    );
  const wrapper = d.keyWrappers[0];
  if (!wrapper || !token.scope.split(" ").includes("orchestration:operate")) throw invalid();
  const credential = await sealSecret(wrapper, token.access_token, aad(r));
  await d.db.transaction(async (tx) => {
    const updated = await tx
      .update(b)
      .set({
        credential,
        expires: new Date(Date.now() + token.expires_in * 1000),
        ...(!r.threadId ? { state: "connected" } : {}),
      })
      .where(and(bindingWhere(r), isNull(b.pending)))
      .returning({ thread: b.threadId });
    if (!updated.length) throw invalid();
  });
}
