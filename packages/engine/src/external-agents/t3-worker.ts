import { and, asc, type Database, eq, gt, inArray, isNull, schema, sql } from "@agenteschat/db";
import { z } from "zod";
import { audienceSql } from "../audience";
import type { McpSession } from "../connectors/mcp";
import { can, getMembership } from "../organizations";
import { enqueue } from "../outbox";
import { standingRefusal } from "../standing";
import { managesExternalAgent } from "./manage";
import { type Binding, bindingWhere, selectable, T3_JOB, type T3Deps, t3Call, t3Session } from "./t3";
import { EXTERNAL_TEXT_MAX, type ExternalTrafficDeps, postAsExternalAgent } from "./traffic";
import { wakeById } from "./wakes";

const { t3Bindings: b, externalAgentWakes: w, agents, channelMembers: members, messages } = schema;
type Wake = typeof w.$inferSelect;
type Deps = T3Deps & ExternalTrafficDeps;
const target = (r: Binding) => ({
  threadId: r.threadId,
  ...(r.environmentId ? { environmentId: r.environmentId } : {}),
});
const run = z.object({ runId: z.string().min(1), status: z.string() });
const item = z.object({
  sourceThreadId: z.string(),
  visibility: z.string(),
  runId: z.string().nullable(),
  type: z.string(),
  status: z.string(),
  text: z.string().nullable(),
  textTruncated: z.boolean(),
  createdBy: z.string().nullable(),
  creationSource: z.string().nullable(),
});
const read = z.object({
  thread: z.object({
    threadId: z.string(),
    title: z.string(),
    archived: z.boolean(),
    pinned: z.boolean().optional(),
    relationshipToParent: z.string().nullish(),
    pendingRequestCount: z.number(),
    pendingQuestionRequestIds: z.array(z.string()).optional(),
  }),
  items: z.array(item),
});
const marker = (wake: Wake) => `[agentes.chat ${wake.id}]`;
async function current(db: Database, r: Binding, wake: Wake) {
  const { orgId, agentId, owner } = r;
  const view = (await wakeById(db, wake.id))?.view;
  const user = view?.author.id;
  if (!user || view.author.type !== "person" || !view.untrusted_snippet || !r.allowedUsers.includes(user)) return null;
  if (await standingRefusal(db, orgId, agentId, { fresh: true })) return null;
  const manager = await getMembership(db, owner, orgId, { fresh: true });
  if (!manager || !(await getMembership(db, user, orgId, { fresh: true }))) return null;
  const [row] = await db
    .select({ agent: agents, body: messages.body, mentions: messages.mentionedAgentIds })
    .from(agents)
    .innerJoin(b, and(bindingWhere(r), eq(b.agentId, agents.id), eq(b.activeWake, wake.id)))
    .innerJoin(
      messages,
      and(
        eq(messages.orgId, orgId),
        eq(messages.id, wake.messageId),
        eq(messages.channelId, wake.channelId),
        eq(messages.authorUserId, user),
        isNull(messages.editedAt),
        isNull(messages.deletedAt),
      ),
    )
    .innerJoin(members, and(eq(members.orgId, orgId), eq(members.channelId, wake.channelId), eq(members.userId, user)))
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.id, agentId),
        eq(agents.external, true),
        isNull(agents.deletedAt),
        isNull(agents.archivedAt),
        audienceSql("agents", sql`${user}::text`, { channelId: sql`${wake.channelId}::uuid` }),
      ),
    );
  if (!row || !managesExternalAgent(row.agent, owner, manager)) return null;
  const personal = row.agent.scope === "personal";
  if (personal ? user !== owner || row.agent.ownerUserId !== owner : !can(manager, "manage_agents")) return null;
  if (view.conversation_kind === "dm") {
    if (wake.reason !== "dm") return null;
  } else if (
    wake.reason !== "mention" ||
    !row.mentions.includes(agentId) ||
    (!personal && !r.allowedChannels.includes(wake.channelId))
  )
    return null;
  return row;
}

async function checkThread(s: McpSession, r: Binding, full: boolean, personal: boolean) {
  const page = await t3Call(
    s,
    "t3_thread_read",
    { ...target(r), limit: full ? 100 : 1, maxCharsPerItem: full ? EXTERNAL_TEXT_MAX : 1 },
    read,
  );
  const t = page.thread;
  if (t.threadId !== r.threadId || t.archived || !selectable(t, personal)) throw new Error("Unavailable thread");
  return {
    blocked: t.pendingRequestCount > 0 || !!t.pendingQuestionRequestIds?.length,
    items: page.items.filter((i) => i.sourceThreadId === r.threadId && i.visibility === "local"),
  };
}

async function step(d: Deps, r: Binding, wake: Wake, s: McpSession, personal: boolean) {
  const { agentId, orgId } = r;
  let runId = r.remoteRun;
  if (!runId) {
    const recovering = r.state === "sending" || r.state === "uncertain";
    const page = await checkThread(s, r, recovering, personal);
    if (page.blocked) return recovering ? "uncertain" : "waiting";
    if (recovering) {
      // A fresh MCP session may have lost its deduplication cache. Never blindly replay a POST.
      const matches = page.items.filter(
        (i) => i.type === "user_message" && i.creationSource === "mcp" && i.text?.startsWith(`${marker(wake)}\n`),
      );
      runId = matches.length === 1 ? (matches[0]?.runId ?? null) : null;
      if (!runId) return "uncertain";
    } else {
      const claimed = await d.db
        .update(b)
        .set({ state: "sending" })
        .where(and(bindingWhere(r), eq(b.activeWake, wake.id), eq(b.state, r.state), isNull(b.remoteRun)))
        .returning({ id: b.agentId });
      if (!claimed.length) return "stale";
      const input = await current(d.db, r, wake);
      if (!input) return "done";
      const sent = await t3Call(
        s,
        "t3_thread_send",
        { ...target(r), clientRequestId: wake.id, mode: "queue", message: `${marker(wake)}\n${input.body}` },
        run.extend({ threadId: z.string(), delivery: z.enum(["started", "queued"]) }),
      );
      if (sent.threadId !== r.threadId) return "uncertain";
      runId = sent.runId;
    }
    await d.db
      .update(b)
      .set({ remoteRun: runId, state: "running" })
      .where(and(bindingWhere(r), eq(b.activeWake, wake.id)));
    return "running";
  }
  const result = await t3Call(
    s,
    "t3_thread_wait",
    { ...target(r), runId, timeoutMs: 4000, untilDelegatedWorkSettled: true },
    run.extend({ threadId: z.string(), timedOut: z.boolean(), resultRun: run.optional() }),
  );
  if (result.threadId !== r.threadId || result.runId !== runId) return "offline";
  const final = result.resultRun ?? result;
  if (final.status === "waiting") return "waiting";
  if (result.timedOut) return "running";
  if (["failed", "cancelled", "interrupted", "rolled_back"].includes(final.status)) return "done";
  if (final.status !== "completed") return "running";
  const page = await checkThread(s, r, true, personal);
  if (page.blocked) return "waiting";
  const answer = page.items.find(
    (i) =>
      i.runId === final.runId && i.type === "assistant_message" && i.createdBy === "agent" && i.status === "completed",
  );
  if (!answer?.text?.trim() || answer.textTruncated) return "unresolved";
  const source = await current(d.db, r, wake);
  if (!source) return "done";
  await postAsExternalAgent(
    d,
    {
      kind: "external_agent",
      orgId,
      orgName: "",
      agentId,
      name: source.agent.name,
      handle: source.agent.handle,
      principal: `t3:${r.generation}`,
      grantId: null,
      grantGeneration: null,
      tokenId: null,
      scopes: ["write"],
    },
    { replyTo: wake.messageId, idempotencyKey: wake.id, text: answer.text },
    async (tx) => {
      await tx.select({ id: b.agentId }).from(b).where(bindingWhere(r)).for("update");
      if (!(await current(tx, r, wake))) throw new Error("Revoked");
      // Survives a crash after commit, even past the one-day external post deduplication window.
      await tx.update(b).set({ state: "posted" }).where(bindingWhere(r));
    },
  );
  return "done";
}

// Only the transition out of ready starts a pump. Successors commit with their cursor, including delayed polls.
export async function deliverT3(d: Deps, orgId: string, agentId: string, generation: string, jobId: string) {
  const where = and(eq(b.orgId, orgId), eq(b.agentId, agentId), eq(b.generation, generation));
  const work = await d.db.transaction(async (tx) => {
    const [r] = await tx.select().from(b).where(where).for("update");
    if (!r?.threadId || r.state === "ready") return;
    if (!r.expires || r.expires.getTime() <= Date.now()) {
      // Keep the send phase intact across renewal, especially an uncertain acknowledgement.
      await enqueue(tx, {
        orgId,
        kind: T3_JOB,
        payload: { agentId, generation },
        dedupeKey: `${T3_JOB}:${jobId}`,
        runAt: new Date(Date.now() + 60000),
        maxAttempts: 20,
      });
      return;
    }
    const [wake] = await tx
      .select()
      .from(w)
      .where(and(eq(w.orgId, orgId), eq(w.agentId, agentId), gt(w.seq, r.cursor), inArray(w.reason, ["mention", "dm"])))
      .orderBy(asc(w.seq))
      .limit(1);
    if (!wake) {
      await tx.update(b).set({ state: "ready", activeWake: null, remoteRun: null }).where(where);
      return;
    }
    if (r.activeWake && r.activeWake !== wake.id) {
      await tx.update(b).set({ state: "queued", remoteRun: null, activeWake: null }).where(where);
      r.remoteRun = null;
      r.state = "queued";
    }
    await tx.update(b).set({ activeWake: wake.id }).where(where);
    return { r, wake };
  });
  if (!work) return;
  const { r, wake } = work;
  let state: string;
  try {
    const source = r.state === "posted" ? null : await current(d.db, r, wake);
    if (!source) state = "done";
    else {
      const s = await t3Session(d, r);
      try {
        state = await step(d, r, wake, s, source.agent.scope === "personal");
      } finally {
        await s.close().catch(() => {});
      }
    }
  } catch {
    state = "offline";
  }
  if (state === "stale") return;
  await d.db.transaction(async (tx) => {
    const [latest] = await tx
      .select()
      .from(b)
      .where(and(where, eq(b.activeWake, wake.id)))
      .for("update");
    if (!latest) return;
    if (latest.state === "posted") state = "done";
    if (state === "offline" && !latest.remoteRun && ["sending", "uncertain"].includes(latest.state))
      state = "uncertain";
    const done = state === "done";
    await tx
      .update(b)
      .set(done ? { state: "queued", cursor: wake.seq, activeWake: null, remoteRun: null } : { state })
      .where(where);
    await enqueue(tx, {
      orgId,
      kind: T3_JOB,
      payload: { agentId, generation },
      dedupeKey: `${T3_JOB}:${jobId}`,
      maxAttempts: 20,
      runAt: new Date(Date.now() + (done ? 0 : state === "running" ? 2000 : 30000)),
    });
  });
}
