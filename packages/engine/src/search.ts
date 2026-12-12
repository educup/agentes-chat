import type {
  MessageFilter,
  SearchDocument,
  SearchHit,
  SearchIndexResolver,
  SearchKind,
  SearchQuery,
} from "@agenteschat/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  rowsOf,
  schema,
  sql,
} from "@agenteschat/db";
import type { EmbeddingResult } from "@agenteschat/providers";
import { agentIdsSeen, isPlaybook, personalActivityVisibleSql } from "./audience";
import { caches } from "./cache";
import { CONFIDENTIAL_STUB, isConfidential, threadIsConfidential } from "./confidential";
import { ACCESS_WORD, HOW_TO_WORD } from "./context/items";
import { standingReadableSql } from "./context/standing";
import { personAgentDmKey, personalDmSql } from "./dms";
import { cutText, wordCount } from "./format";
import type { ModelGateway } from "./gateway";
import { mediaOf } from "./media";
import { readableBody, snippetOf, voiceOf } from "./message-preview";
import { type Message, replyExcerpt } from "./messages";
import { isQuietNotice } from "./notices";
import { can, requirePermission } from "./organizations";
import { enqueue } from "./outbox";
import { personalAgentOwners, visibleMessageSql } from "./personal-agents/activity";
import { fileHeldFromSql, heldItemSql } from "./personal-agents/admit";
import { fileHeldLocked } from "./personal-agents/files";
import { publicUsageBody } from "./personal-agents/plan-quotas";
import { personalScopeOf } from "./personal-agents/reach";
import { rightHandId } from "./right-hand";
import { isRoutineRoomKey, routineInstructionSql } from "./routine-brief";
import { openOrg } from "./standing";
import { adminChannelSql, artifactCol, fileSeenSql, fileSharedSql, taskSeenSql } from "./task-access";
import { visibleWikiPageIds } from "./wiki-links";

const { messages, channelMembers, channels, contextItems, organizationMembers, routines, teamActions } = schema;

export interface SearchDeps {
  db: Database;
  search: SearchIndexResolver;
  gateway: Pick<ModelGateway, "embed">;
}

/** Builds the search document of one source, or null when it should not be in the index. */
type IndexDocument = SearchDocument & { modelAgentId?: string | null; threadRootId?: string | null };
export type DocumentBuilder = (db: Executor, orgId: string, sourceId: string) => Promise<IndexDocument | null>;

const builders = new Map<SearchKind, DocumentBuilder>();
const searchableMessage = and(
  isNull(messages.deletedAt),
  sql`(${messages.body} <> '' or not (${messages.meta} ? 'threadStart'))`,
);

/** Registers how a kind of source becomes a search document (messages, context items, issues, files). */
export function registerDocumentBuilder(kind: SearchKind, builder: DocumentBuilder) {
  builders.set(kind, builder);
}

registerDocumentBuilder("message", async (db, orgId, id) => {
  const [m] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, id),
        eq(messages.orgId, orgId),
        searchableMessage,
        not(routineInstructionSql(sql`${messages.authorType}`, sql`${messages.meta}`)),
      ),
    );
  // A notice only its agent reads, or one written for the agent that is never news, is nobody's to find. Nor is a
  // message of a confidential thread (ADR 0190): the job that asks for it deletes what was indexed before the mark.
  if (!m || isQuietNotice(m.meta) || isConfidential(m.meta)) return null;
  if (await threadIsConfidential(db, orgId, m.threadId ?? m.id)) return null;
  return {
    orgId,
    kind: "message",
    sourceId: m.id,
    channelIds: [m.channelId],
    ...(m.meta.forum ? { title: (m.meta.forum as { title: string }).title } : {}),
    body: publicUsageBody(m.body, m.meta),
    modelAgentId: m.authorAgentId,
    createdAt: m.createdAt,
  };
});

registerDocumentBuilder("context_item", async (db, orgId, id) => {
  const [c] = await db
    .select()
    .from(contextItems)
    .where(
      and(
        eq(contextItems.id, id),
        eq(contextItems.orgId, orgId),
        // An item made of held words (ADR 0283 §13, fifteenth round): no title, body or key in the shared index nor an
        // embedding. Its agent's runs read it through `admitHeldItems`, its owner on its memory page.
        sql`not ${heldItemSql('"context_items"')}`,
        // Nor a shared item the standing-context read predicate keeps out (R10 b, twenty-ninth round).
        standingReadableSql(),
      ),
    );
  // Archived and superseded items leave the index; `expand` still reaches them by id.
  if (c?.status !== "active" || c.supersededBy) return null;
  return {
    orgId,
    kind: "context_item",
    sourceId: c.id,
    channelIds: c.channelIds,
    title: `${c.kind}${c.title ? `: ${c.title}` : ""}`,
    body: c.content,
    modelAgentId: c.agentId,
    // Its key is English (`KEY_DESCRIPTION`): a request in another language still finds it by those words (ADR 0167).
    keywords: c.subjectKey
      .split(" ")
      .filter((w) => w !== HOW_TO_WORD && w !== ACCESS_WORD)
      .join(" "),
    createdAt: c.createdAt,
  };
});

/** Remove documents after their source rows were changed or deleted in this transaction. */
export async function removeIndexedSources(tx: Executor, orgId: string, kind: SearchKind, sourceIds: string[]) {
  if (sourceIds.length === 0) return;
  const { searchDocuments: index } = schema;
  await tx
    .delete(index)
    .where(
      and(
        eq(index.orgId, orgId),
        eq(index.kind, kind),
        sql`${index.sourceId} = any(${`{${sourceIds.join(",")}}`}::uuid[])`,
      ),
    );
}

/** Enqueues (re)indexing of one source, in the caller's transaction. */
export async function enqueueIndex(tx: Executor, input: { orgId: string; kind: SearchKind; sourceId: string }) {
  await enqueue(tx, {
    orgId: input.orgId,
    kind: "search.index",
    payload: { kind: input.kind, sourceId: input.sourceId },
  });
}

/** Job `search.index`: builds the document (or removes it), embeds it if possible, upserts. */
export async function indexSource(deps: SearchDeps, input: { orgId: string; kind: SearchKind; sourceId: string }) {
  const builder = builders.get(input.kind);
  if (!builder) return;
  const index = await deps.search.forOrg(input.orgId);
  const doc = await builder(deps.db, input.orgId, input.sourceId);
  if (!doc) {
    await index.delete([{ kind: input.kind, sourceId: input.sourceId }]);
    return;
  }
  await upsertWithEmbeddings(deps, input.orgId, [doc]);
}

/**
 * Upserts documents, with vectors for the kinds that get them (`EMBEDDINGS_KINDS`). When the vectors fail, the
 * documents still go in, found by their words, and the failure is thrown so the job tries them again.
 */
async function upsertWithEmbeddings(deps: SearchDeps, orgId: string, docs: IndexDocument[]) {
  if (docs.length === 0) return;
  const stale = new Set((await deletedSources(deps.db, orgId, docs)).map(indexedRef));
  const live = docs.filter((doc) => !stale.has(indexedRef(doc)));
  if (live.length === 0) return;
  const withVectors: SearchDocument[] = [];
  let failed = false;
  let failure: unknown;
  for (const kind of new Set(live.map((d) => d.kind))) {
    const all = live.filter((d) => d.kind === kind);
    const channelIds = [...new Set(all.flatMap((d) => d.channelIds))];
    const personal = channelIds.length
      ? await deps.db
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), inArray(channels.id, channelIds), personalDmSql))
      : [];
    const privateIds = new Set(personal.map((c) => c.id));
    const privateAgents = await personalAgentOwners(
      deps.db,
      orgId,
      all.flatMap((d) => (d.modelAgentId ? [d.modelAgentId] : [])),
    );
    const group: SearchDocument[] = [];
    for (const { modelAgentId, threadRootId, ...doc } of all) {
      if ((modelAgentId && privateAgents.has(modelAgentId)) || doc.channelIds.some((id) => privateIds.has(id))) {
        withVectors.push({ ...doc, embedding: null, embeddingModel: null });
      } else {
        group.push(doc);
      }
    }
    if (group.length === 0) continue;
    let embedded: EmbeddingResult | null = null;
    try {
      embedded = await deps.gateway.embed({
        orgId,
        texts: group.map((d) =>
          cutText(`${d.title ? `${d.title}\n` : ""}${d.body}${d.keywords ? `\n${d.keywords}` : ""}`, 8000),
        ),
        inputType: "document",
        kinds: [kind],
      });
    } catch (error) {
      failed = true;
      failure = error;
    }
    for (const [i, d] of group.entries()) {
      withVectors.push({ ...d, embedding: embedded?.vectors[i] ?? null, embeddingModel: embedded?.model ?? null });
    }
  }
  const index = await deps.search.forOrg(orgId);
  const beforeWrite = new Set((await deletedSources(deps.db, orgId, withVectors)).map(indexedRef));
  const current = withVectors.filter((doc) => !beforeWrite.has(indexedRef(doc)));
  const originals = new Map(docs.map((doc) => [`${doc.kind}:${doc.sourceId}`, doc]));
  if (current.length)
    await index.upsert(current, (tx, doc) => sourceStillCurrent(tx, originals.get(`${doc.kind}:${doc.sourceId}`)));
  // An embedding call may finish after the deletion has already removed its old index row.
  const obsolete = await deletedSources(deps.db, orgId, current);
  if (obsolete.length) {
    await index.delete(obsolete);
    // A quote redaction changes an otherwise live source. Its replacement may have raced this delete.
    for (const ref of obsolete.filter((ref) => ref.kind === "message")) await enqueueIndex(deps.db, { orgId, ...ref });
  }
  if (failed) throw failure;
}

const sourceTables = {
  message: messages,
  context_item: contextItems,
  issue: schema.issues,
  file: schema.artifacts,
  wiki: schema.wikiPages,
  action: teamActions,
};

/** Lock the source after preparing its embedding. Mutations either precede this check or purge after it writes. */
async function sourceStillCurrent(tx: Executor, doc: IndexDocument | undefined) {
  if (!doc) return false;
  if (doc.kind === "context_item" && doc.modelAgentId) {
    // Agent erasure locks the agent before removing its memories and index rows.
    const [agent] = await tx
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(
        and(
          eq(schema.agents.orgId, doc.orgId),
          eq(schema.agents.id, doc.modelAgentId),
          isNull(schema.agents.deletedAt),
        ),
      )
      .for("share");
    if (!agent) return false;
  }
  if (doc.threadRootId) {
    await tx.execute(sql`select 1 from ${messages}
      where org_id = ${doc.orgId}::uuid and id = ${doc.threadRootId}::uuid for share`);
  }
  const table = sourceTables[doc.kind];
  const locked = rowsOf(
    await tx.execute(sql`select 1 from ${table}
    where org_id = ${doc.orgId}::uuid and id = ${doc.sourceId}::uuid for share`),
  );
  if (!locked.length) return false;
  // A file's producers too (ADR 0283 §13, seventeenth round, R6): the change that marks one reached updates its row and
  // purges the file's document, so it waits for this upsert or this sees it, and the builder below decides on that.
  if (doc.kind === "file") await fileHeldLocked(tx, doc.sourceId);
  const current = await builders.get(doc.kind)?.(tx, doc.orgId, doc.sourceId);
  return !!current && JSON.stringify(current) === JSON.stringify(doc);
}

/**
 * Job `search.reindex`: rebuilds an organization's index (messages, context items, then the kinds modules register),
 * in pages, embedding each page in one call. `kinds`: only those.
 */
export async function reindexOrg(
  deps: SearchDeps,
  orgId: string,
  options: { pageSize?: number; kinds?: readonly SearchKind[] } = {},
) {
  const page = options.pageSize ?? 200;
  const wanted = (kind: SearchKind) => !options.kinds?.length || options.kinds.includes(kind);
  let indexed = 0;
  let cursor = new Date(0);
  let cursorId = "";
  while (wanted("message")) {
    const rows = await deps.db
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.orgId, orgId), isNull(messages.deletedAt), gt(messages.createdAt, cursor)))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .limit(page);
    const docs: SearchDocument[] = [];
    for (const r of rows) {
      if (r.id === cursorId) continue;
      const doc = await builders.get("message")?.(deps.db, orgId, r.id);
      if (doc) docs.push(doc);
    }
    await upsertWithEmbeddings(deps, orgId, docs);
    indexed += docs.length;
    if (rows.length < page) break;
    const last = rows.at(-1);
    if (!last) break;
    cursor = new Date(last.createdAt.getTime() - 1);
    cursorId = last.id;
  }
  const items = wanted("context_item")
    ? await deps.db
        .select({ id: contextItems.id })
        .from(contextItems)
        .where(and(eq(contextItems.orgId, orgId), eq(contextItems.status, "active"), isNull(contextItems.supersededBy)))
    : [];
  for (let i = 0; i < items.length; i += page) {
    const docs: SearchDocument[] = [];
    for (const it of items.slice(i, i + page)) {
      const doc = await builders.get("context_item")?.(deps.db, orgId, it.id);
      if (doc) docs.push(doc);
    }
    await upsertWithEmbeddings(deps, orgId, docs);
    indexed += docs.length;
  }
  for (const [kind, builder] of builders) {
    if (kind === "message" || kind === "context_item" || !wanted(kind)) continue;
    for (const id of (await extraSources.get(kind)?.(deps.db, orgId)) ?? []) {
      const doc = await builder(deps.db, orgId, id);
      if (doc) {
        await upsertWithEmbeddings(deps, orgId, [doc]);
        indexed++;
      } else {
        await (await deps.search.forOrg(orgId)).delete([{ kind, sourceId: id }]);
      }
    }
  }
  return indexed;
}

/** Remove searchable copies made before personal actions were excluded from the team's index. */
export async function removePersonalActionDocuments(deps: Pick<SearchDeps, "db" | "search">) {
  const rows = await deps.db
    .select({ orgId: teamActions.orgId, sourceId: teamActions.id })
    .from(teamActions)
    .where(sql`not ${personalActivityVisibleSql(sql`${teamActions.orgId}`, sql`${teamActions.agentId}`, null)}`)
    .orderBy(teamActions.orgId);
  const byOrg = new Map<string, { kind: "action"; sourceId: string }[]>();
  for (const { orgId, sourceId } of rows) {
    const docs = byOrg.get(orgId) ?? [];
    docs.push({ kind: "action", sourceId });
    byOrg.set(orgId, docs);
  }
  for (const [orgId, docs] of byOrg) {
    const index = await deps.search.forOrg(orgId);
    for (let i = 0; i < docs.length; i += 200) await index.delete(docs.slice(i, i + 200));
  }
  return rows.length;
}

/** Lists the source ids of other kinds for reindexing (registered by their modules). */
const extraSources = new Map<SearchKind, (db: Database, orgId: string) => Promise<string[]>>();
export function registerReindexSource(kind: SearchKind, list: (db: Database, orgId: string) => Promise<string[]>) {
  extraSources.set(kind, list);
}

/**
 * At boot (ADR 0167): each open workspace holding documents of `kinds` that `model` didn't embed gets one reindex of
 * those kinds, once per model and kinds (its dedupe key), and again at a later start when that one failed (the
 * provider was down, or its key wrong). Turning vectors on, changing the model or adding a kind takes no step of
 * anyone's; a workspace on hold gets it at a start after it opens again. Returns how many it queued.
 */
export async function queueEmbeddingBackfill(db: Database, input: { model: string; kinds: readonly SearchKind[] }) {
  const kinds = [...new Set(input.kinds)].sort();
  if (kinds.length === 0) return 0;
  const o = schema.organizations;
  const d = schema.searchDocuments;
  const queued = await db.execute(sql`insert into ${schema.outbox} (id, org_id, kind, payload, dedupe_key)
    select gen_random_uuid(), ${o.id}, 'search.reindex', ${JSON.stringify({ kinds })}::jsonb,
      'search.reindex:' || ${o.id} || ':' || ${input.model}::text || ':' || ${kinds.join(",")}::text
    from ${o}
    where ${openOrg} and exists (select 1 from ${d} where ${d.orgId} = ${o.id}
      and ${d.kind} = any(${`{${kinds.join(",")}}`}::text[]) and ${d.embeddingModel} is distinct from ${input.model}::text)
    on conflict (dedupe_key) do update
      set status = 'pending', attempts = 0, next_attempt_at = now(), last_error = null, locked_by = null
      where ${schema.outbox.status} = 'failed'
    returning id`);
  return rowsOf(queued).length;
}

/** Channels an agent can see: the ones it belongs to (resolved at query time, ADR 0017). */
export async function agentVisibleChannels(db: Database, orgId: string, agentId: string): Promise<string[]> {
  return caches.scopes.getOrLoad(`${orgId}:${agentId}:visible`, () => loadAgentChannels(db, orgId, agentId)) as Promise<
    string[]
  >;
}

async function loadAgentChannels(db: Database, orgId: string, agentId: string) {
  const rows = await db
    .select({ id: channelMembers.channelId })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.agentId, agentId), isNull(channels.archivedAt)));
  return rows.map((r) => r.id);
}

/**
 * Channels an agent's explicit search (`search_context`, `expand`) may read:
 * its public channels plus the run's own channel. Other private channels and
 * DMs it belongs to stay out, so a question in one place can't pull private
 * conversations from another. A routine's room (ADR 0053 §4) is read only by
 * that routine's own runs: never by another routine's run or a conversation's.
 * A routine's run also reads the conversation it reports to, private or a DM,
 * while its creator is still in it (`routineReportChannel`); `files: true` leaves that conversation out, since a
 * routine never holds its creator's files (ADR 0053 §2).
 */
export async function agentSearchChannels(
  db: Database,
  orgId: string,
  agentId: string,
  currentChannelId: string,
  {
    files = false,
    runId,
  }: {
    files?: boolean;
    /**
     * The run reading: a personal agent consulted in the agents' DM reads for where its chain began
     * (`personalScopeOf`). Without it, there it reads that DM alone.
     */
    runId?: string | null;
  } = {},
) {
  // A personal agent reads its owner's reach, never its own memberships (ADR 0283 §5), resolved at every call.
  const personal = await personalScopeOf(db, { orgId, agentId, channelId: currentChannelId, runId });
  if (personal) return personal.channels;
  const rows = (await caches.scopes.getOrLoad(`${orgId}:${agentId}:visible-kind`, async () =>
    db
      .select({
        id: channelMembers.channelId,
        visibility: channels.visibility,
        kind: channels.kind,
        dmKey: channels.dmKey,
      })
      .from(channelMembers)
      .innerJoin(channels, eq(channels.id, channelMembers.channelId))
      .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.agentId, agentId), isNull(channels.archivedAt))),
  )) as { id: string; visibility: string; kind: string; dmKey: string | null }[];
  const room = rows.find((r) => r.id === currentChannelId && isRoutineRoomKey(r.dmKey));
  const reports = room?.dmKey && !files ? await routineReportChannel(db, orgId, agentId, room.dmKey) : null;
  return rows
    .filter(
      (r) =>
        r.id === currentChannelId ||
        r.id === reports ||
        (r.visibility === "public" && r.kind === "channel" && !isRoutineRoomKey(r.dmKey)),
    )
    .map((r) => r.id);
}

/**
 * The conversation the routine of this room reports to, when its creator is still a member of it and of the
 * workspace: its runs summarize it, so they read what the creator reads there and nothing else. Null otherwise.
 */
async function routineReportChannel(db: Database, orgId: string, agentId: string, roomKey: string) {
  const routineId = roomKey.match(/\|r:([^|]+)$/)?.[1];
  if (!routineId) return null;
  const [routine] = await db
    .select({ target: routines.target, creator: routines.createdByUserId })
    .from(routines)
    .where(
      and(
        eq(routines.orgId, orgId),
        eq(routines.id, routineId),
        eq(routines.agentId, agentId),
        isNull(routines.deletedAt),
      ),
    );
  const creator = routine?.creator;
  if (!creator) return null;
  const target = routine.target as { type?: unknown; channelId?: unknown };
  const channelId =
    (target.type === "channel" || target.type === "conversation") && typeof target.channelId === "string"
      ? target.channelId
      : target.type === "dm"
        ? (
            await db
              .select({ id: channels.id })
              .from(channels)
              .where(and(eq(channels.orgId, orgId), eq(channels.dmKey, personAgentDmKey(creator, agentId))))
          )[0]?.id
        : undefined;
  if (!channelId) return null;
  const [reads] = await db
    .select({ id: channelMembers.id })
    .from(channelMembers)
    .innerJoin(
      organizationMembers,
      and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, channelMembers.userId)),
    )
    .where(
      and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId), eq(channelMembers.userId, creator)),
    );
  return reads ? channelId : null;
}

/**
 * Channels a person can read: the ones they belong to and, for an administrator, every channel (never a DM).
 * `archived`: archived ones too; `"code"`: closed code sessions too, whose memory is still recalled where everyone
 * reads them (ADR 0215 §19), and no other archived channel.
 */
export async function userVisibleChannels(
  db: Database,
  orgId: string,
  userId: string,
  options: { archived?: boolean | "code" } = {},
) {
  const archived =
    options.archived === "code"
      ? or(isNull(channels.archivedAt), eq(channels.kind, "code"))
      : options.archived
        ? undefined
        : isNull(channels.archivedAt);
  const rows = await db
    .select({ id: channels.id })
    .from(channels)
    .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, userId)))
    .where(
      and(
        eq(channels.orgId, orgId),
        archived,
        or(isNotNull(channelMembers.id), adminChannelSql(sql`${orgId}::uuid`, sql`${userId}::text`)),
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * The tasks a person sees outside what `userVisibleChannels` gives them, as the ids their search documents carry: one
 * limited to people is its own scope, one tied to a conversation that conversation (for an administrator, a DM it never
 * reads). Only tasks' documents are searched with them (`visibleIssueScopes`).
 */
async function issueSearchScopes(db: Database, orgId: string, userId: string) {
  const rows = rowsOf<{ scope: string }>(
    await db.execute(sql`select coalesce(i.channel_id, i.id) as scope from ${schema.issues} i
      where i.org_id = ${orgId}::uuid and (i.restricted or i.channel_id is not null)
        and ${taskSeenSql("i", sql`${userId}::text`)}`),
  );
  return [...new Set(rows.map((r) => r.scope))];
}

/**
 * The files a list shares with this person (ADR 0157), by id: their documents carry their conversation, which they may
 * not read, so they're found by their own id (`visibleFileScopes`). So are the files of the Drive itself not shared
 * with everyone that they read, whose documents carry their own id (amendment 2026-11-17).
 */
async function fileSearchScopes(db: Database, orgId: string, userId: string) {
  const user = sql`${userId}::text`;
  const rows = await db
    .select({ id: schema.artifacts.id })
    .from(schema.artifacts)
    .where(
      and(
        eq(schema.artifacts.orgId, orgId),
        isNull(schema.artifacts.deletedAt),
        or(
          and(eq(schema.artifacts.share, "people"), fileSharedSql(user)),
          and(isNull(schema.artifacts.channelId), ne(schema.artifacts.share, "everyone"), fileSeenSql(user)),
        ),
      ),
    );
  return rows.map((r) => r.id);
}

export type QueryEmbedding = Awaited<ReturnType<ModelGateway["embed"]>>;
export type SearchModelSource = { agentId: string; runId?: string; channelId?: string; threadRootId?: string };

/**
 * Retrieval that must say nothing when nothing fits takes a full-text hit only when its matches' density
 * (`SearchQuery.minTextRank`) reaches this, and it matches two of the words or one in its title: about one match every
 * 40 words. Measured on a 200-page pt-BR vault (`test/wiki-corpus.ts`): pages about the question pass at 0.003 and up,
 * long pages that mention it in passing stay under 0.002, and a message that shares one word with a page gets nothing.
 */
// ponytail: one fixed floor calibrated on pt/en pages; make it per-workspace if a wiki needs it looser.
export const MIN_TEXT_RANK = 0.0025;

/** The words of a memory item's kind, which its document's title starts with (`decision: …`, `thread_summary: …`). */
const KIND_TITLE_WORDS = new Set(schema.contextKindEnum.enumValues.flatMap((k) => k.split("_")));

/**
 * A query without the words of memory's kinds: searched by any word (`match: "any"`), one of them would match the
 * title of every item of that kind.
 */
export const withoutKindWords = (text: string) =>
  text
    .split(/\s+/)
    .filter((w) => w && !KIND_TITLE_WORDS.has(w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")))
    .join(" ");

/** A run's memory and wiki search the first this many characters of its trigger. */
export const RUN_QUERY_CHARS = 500;

/** Below this many words (mentions aside) a person's message says too little to search by alone ("and now?"). */
const THIN_QUERY_WORDS = 4;
/** A message with files and a caption shorter than this (in words) is mostly its files (a screenshot, "see the list"). */
const CAPTION_WORDS = 30;
/** How many messages before a thin trigger its search adds. */
const EARLIER_QUERY_MESSAGES = 3;

const fileTitles = (meta: Record<string, unknown> | null | undefined): string[] =>
  Array.isArray(meta?.artifacts)
    ? meta.artifacts.flatMap((f) => (typeof f?.title === "string" && f.title.trim() ? [cutText(f.title, 120)] : []))
    : [];

/** A person's message whose words alone say too little to search memory by: short, or mostly its files. */
export function thinTrigger(m: { body: string; authorType: string; meta?: Record<string, unknown> | null }) {
  // Past `CAPTION_WORDS` the rest can't change the answer: a long message isn't segmented whole on every run.
  const words = wordCount(m.body.slice(0, 1000).replace(/@\S+/g, " "));
  return (
    m.authorType === "person" && (words < THIN_QUERY_WORDS || (words < CAPTION_WORDS && fileTitles(m.meta).length > 0))
  );
}

/**
 * What a run's memory searches by (its wiki shares the vector): its trigger's words (cut to `RUN_QUERY_CHARS` where
 * searched), or for a thin one (`thinTrigger`) those plus its files' names and the last messages before it in the same
 * conversation, which say what it continues. Only messages its history shows anyway: the same channel and thread, none
 * confidential, and no personal agent's owner-only card.
 */
export async function runQueryText(
  db: Executor,
  trigger: Pick<Message, "orgId" | "channelId" | "threadId" | "createdAt" | "body" | "authorType" | "meta">,
): Promise<string> {
  const own = trigger.body.trim();
  if (!thinTrigger(trigger)) return own;
  const earlier = await db
    .select({ body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, trigger.orgId),
        eq(messages.channelId, trigger.channelId),
        trigger.threadId
          ? or(eq(messages.threadId, trigger.threadId), eq(messages.id, trigger.threadId))
          : isNull(messages.threadId),
        lt(messages.createdAt, trigger.createdAt),
        isNull(messages.deletedAt),
        sql`coalesce(${messages.meta}->>'confidential', '') <> 'true'`,
        // A personal agent's owner-only card (ADR 0283) never reaches the workspace's embedding or other readers.
        visibleMessageSql(null),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(EARLIER_QUERY_MESSAGES)
    .catch(() => []);
  return [own, ...fileTitles(trigger.meta), ...earlier.map((m) => cutText(m.body.trim(), 160))]
    .filter(Boolean)
    .join("\n")
    .slice(0, RUN_QUERY_CHARS);
}

/**
 * One query embedding for several searches of the same words (a run's memory and its wiki both search the trigger
 * message): asked by the first search that needs it, for every kind they search, then shared.
 */
export function sharedQueryEmbedding(
  deps: Pick<SearchDeps, "gateway">,
  orgId: string,
  text: string,
  kinds: SearchKind[],
  source?: SearchModelSource,
) {
  let embedded: Promise<QueryEmbedding> | null = null;
  return () => {
    embedded ??= deps.gateway
      .embed({
        orgId,
        agentId: source?.agentId,
        runId: source?.runId,
        channelId: source?.channelId,
        threadRootId: source?.threadRootId,
        texts: [text],
        inputType: "query",
        kinds,
      })
      .catch(() => null);
    return embedded;
  };
}

/** Hybrid search with the query embedded when possible (else full-text only). */
export async function searchVisible(
  deps: SearchDeps,
  input: {
    orgId: string;
    text: string;
    visibleChannelIds: string[];
    kinds?: SearchKind[];
    limit?: number;
    match?: "all" | "any";
    /**
     * The query's words go to no embeddings provider: asked from a confidential thread (ADR 0190), they may repeat
     * what was read there.
     */
    wordsOnly?: boolean;
    source?: SearchModelSource;
    /** The query's embedding from `sharedQueryEmbedding`, in place of its own. */
    queryEmbedding?: () => Promise<QueryEmbedding>;
  } & Pick<
    SearchQuery,
    "after" | "before" | "messages" | "sort" | "visibleIssueScopes" | "visibleFileScopes" | "minTextRank"
  >,
): Promise<SearchHit[]> {
  // A list by date ranks by no vector: no embedding to pay for. A provider that fails or is slow leaves the words.
  const embedded =
    !input.wordsOnly && input.text.trim() && (input.sort ?? "relevance") === "relevance"
      ? await (input.queryEmbedding?.() ??
          deps.gateway
            .embed({
              orgId: input.orgId,
              agentId: input.source?.agentId,
              runId: input.source?.runId,
              channelId: input.source?.channelId,
              threadRootId: input.source?.threadRootId,
              texts: [input.text],
              inputType: "query",
              kinds: input.messages ? ["message"] : input.kinds,
            })
            .catch(() => null))
      : null;
  const index = await deps.search.forOrg(input.orgId);
  // A held file is in no shared index (ADR 0283 §13): a stale document of one (indexed before a producer reached
  // something private, or before a reached run added a picture) never ranks, for anyone, in its audience or not
  // (fifteenth and sixteenth rounds, F8, L). Who may read it opens it where it lives.
  const wantsFiles = !input.messages && (!input.kinds || input.kinds.includes("file"));
  const hits = await index.query({
    fileExcluded: wantsFiles ? (fileId) => fileHeldFromSql(fileId, null) : undefined,
    // A shared memory item the standing-context read predicate keeps out, at query time before ranking (R12): a row
    // indexed before the gate, or since its lineage changed, never ranks.
    itemExcluded: (itemId) =>
      // No readable row behind it (thirty-third round, files L2): one whose row is gone stays out too.
      sql`not exists (select 1 from context_items sx_ci where sx_ci.id = ${itemId}
        and ${standingReadableSql("sx_ci")})`,
    text: input.text,
    embedding: embedded?.vectors[0] ?? null,
    embeddingModel: embedded?.model,
    visibleChannelIds: input.visibleChannelIds,
    visibleIssueScopes: input.visibleIssueScopes,
    visibleFileScopes: input.visibleFileScopes,
    kinds: input.kinds,
    limit: input.limit,
    match: input.match,
    minTextRank: input.minTextRank,
    after: input.after,
    before: input.before,
    messages: input.messages,
    sort: input.sort,
  });
  // The source decides what leaves search, even when the index still holds a deleted document.
  const hidden = new Set((await deletedSources(deps.db, input.orgId, hits)).map(indexedRef));
  const redacted = new Map((await redactedSearchMessages(deps.db, input.orgId, hits)).map((m) => [m.id, m.body]));
  const liveHits = hits
    .filter((hit) => !hidden.has(indexedRef(hit)))
    .map((hit) =>
      hit.kind === "message" && redacted.has(hit.sourceId)
        ? { ...hit, snippet: snippetOf(redacted.get(hit.sourceId), 240) }
        : hit,
    );
  const actions = liveHits.filter((hit) => hit.kind === "action").map((hit) => hit.sourceId);
  const visibleActions = actions.length
    ? await deps.db
        .select({ id: teamActions.id })
        .from(teamActions)
        .where(
          and(
            eq(teamActions.orgId, input.orgId),
            inArray(teamActions.id, actions),
            personalActivityVisibleSql(input.orgId, sql`${teamActions.agentId}`, null),
          ),
        )
    : [];
  const actionIds = new Set(visibleActions.map((row) => row.id));
  const visibleHits = liveHits.filter((hit) => hit.kind !== "action" || actionIds.has(hit.sourceId));
  const sourceAgentId = input.source?.agentId;
  if (!sourceAgentId) return visibleHits;
  const items = liveHits.flatMap((hit) => (hit.kind === "context_item" ? [hit.sourceId] : []));
  const messageIds = liveHits.flatMap((hit) => (hit.kind === "message" ? [hit.sourceId] : []));
  const [privateItems, privateCards] = await Promise.all([
    items.length
      ? deps.db
          .select({ id: contextItems.id })
          .from(contextItems)
          .innerJoin(schema.agents, eq(schema.agents.id, contextItems.agentId))
          .where(
            and(
              eq(contextItems.orgId, input.orgId),
              inArray(contextItems.id, items),
              eq(schema.agents.scope, "personal"),
              ne(schema.agents.id, sourceAgentId),
            ),
          )
      : [],
    messageIds.length
      ? deps.db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.orgId, input.orgId),
              inArray(messages.id, messageIds),
              sql`${messages.authorAgentId} is distinct from ${sourceAgentId}`,
              sql`not ${visibleMessageSql(null)}`,
            ),
          )
      : [],
  ]);
  const hiddenItems = new Set(privateItems.map((item) => item.id));
  const hiddenCards = new Set(privateCards.map((card) => card.id));
  return visibleHits.filter(
    (hit) =>
      (hit.kind !== "context_item" || !hiddenItems.has(hit.sourceId)) &&
      (hit.kind !== "message" || !hiddenCards.has(hit.sourceId)),
  );
}

type SearchRef = Pick<SearchDocument, "kind" | "sourceId"> & { body?: string };
const indexedRef = (ref: SearchRef) => `${ref.kind}:${ref.sourceId}`;

function redactedSearchMessages(db: Database, orgId: string, refs: SearchRef[]) {
  const ids = refs.filter((ref) => ref.kind === "message").map((ref) => ref.sourceId);
  return ids.length
    ? db
        .select({ id: messages.id, body: messages.body, meta: messages.meta })
        .from(messages)
        .where(
          and(
            eq(messages.orgId, orgId),
            inArray(messages.id, ids),
            sql`${messages.meta}->'quotesRedacted' = 'true'::jsonb`,
          ),
        )
        .then((rows) => rows.map((m) => ({ id: m.id, body: publicUsageBody(m.body, m.meta) })))
    : Promise.resolve([]);
}

async function deletedSources(db: Database, orgId: string, refs: SearchRef[]) {
  const sources = [
    { kind: "message", table: messages, live: searchableMessage },
    { kind: "file", table: schema.artifacts, live: isNull(schema.artifacts.deletedAt) },
    { kind: "context_item", table: contextItems, live: eq(contextItems.status, "active") },
  ] as const;
  const hidden = await Promise.all(
    sources.map(async ({ kind, table, live }) => {
      const ids = refs.filter((ref) => ref.kind === kind).map((ref) => ref.sourceId);
      if (!ids.length) return [];
      const rows = await db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.orgId, orgId), inArray(table.id, ids), live));
      const visible = new Set(rows.map((row) => row.id));
      return ids.filter((id) => !visible.has(id)).map((sourceId) => ({ kind, sourceId }));
    }),
  );
  const docs = refs.filter((ref) => ref.body !== undefined);
  const changed = new Map((await redactedSearchMessages(db, orgId, docs)).map((m) => [m.id, m.body]));
  return [
    ...hidden.flat(),
    ...docs
      .filter((ref) => ref.kind === "message" && changed.has(ref.sourceId) && changed.get(ref.sourceId) !== ref.body)
      .map(({ kind, sourceId }) => ({ kind, sourceId })),
  ];
}

/** A person's search filters (ADR 0123): what `searchForUser` takes besides the words. */
export interface UserSearchFilters extends Pick<SearchQuery, "after" | "before" | "sort"> {
  /** Only these channels and DMs (`in:`); the ones the person can't read are dropped, never searched. */
  channelIds?: string[];
  /** What an agent reads for them, in place of `userVisibleChannels` (`personReach`). */
  reach?: string[];
  messages?: MessageFilter;
}

/** A person's search across what they can read. */
export async function searchForUser(
  deps: SearchDeps,
  userId: string,
  orgId: string,
  input: {
    text: string;
    kinds?: SearchKind[];
    limit?: number;
    wordsOnly?: boolean;
    source?: SearchModelSource;
  } & UserSearchFilters &
    Pick<SearchQuery, "match" | "minTextRank">,
) {
  const membership = await requirePermission(deps.db, userId, orgId, "read");
  const { channelIds, reach, ...rest } = input;
  let visible = reach ?? (await userVisibleChannels(deps.db, orgId, userId));
  if (channelIds) {
    const wanted = new Set(channelIds);
    visible = visible.filter((id) => wanted.has(id));
    if (visible.length === 0) return [];
  }
  // A channel scope or a message filter searches messages alone (a workspace-wide wiki page is in no channel).
  const kinds = channelIds || input.messages ? (["message"] satisfies SearchKind[]) : input.kinds;
  const messages = input.messages ?? (channelIds ? {} : undefined);
  const [visibleIssueScopes, visibleFileScopes] = channelIds
    ? [[], []]
    : await Promise.all([
        issueSearchScopes(deps.db, orgId, userId),
        // An agent reading for them follows the wiki's rule for what sharing adds, which a person's list can't check.
        reach ? [] : fileSearchScopes(deps.db, orgId, userId),
      ]);
  let hits = await searchVisible(deps, {
    orgId,
    ...rest,
    kinds,
    messages,
    visibleChannelIds: visible,
    visibleIssueScopes,
    visibleFileScopes,
  });
  // An archived thread is out of search (ADR 0029 §11): its replies go, its root stays with the channel's timeline.
  const found = hits.filter((h) => h.kind === "message").map((h) => h.sourceId);
  if (found.length > 0) {
    const { messages: m, threads: t } = schema;
    const archived = await deps.db
      .select({ id: m.id })
      .from(m)
      .leftJoin(t, and(eq(t.orgId, m.orgId), eq(t.rootMessageId, m.threadId)))
      .where(
        and(
          eq(m.orgId, orgId),
          inArray(m.id, found),
          or(eq(t.state, "archived"), sql`not ${visibleMessageSql(userId)}`),
        ),
      );
    const gone = new Set(archived.map((r) => r.id));
    hits = hits.filter((h) => h.kind !== "message" || !gone.has(h.sourceId));
  }
  // A file's document follows a change of who sees it a moment later: the file itself decides.
  const files = hits.filter((h) => h.kind === "file").map((h) => h.sourceId);
  if (files.length > 0) {
    const shown = await deps.db
      .select({ id: schema.artifacts.id })
      .from(schema.artifacts)
      .where(
        and(
          inArray(schema.artifacts.id, files),
          fileSeenSql(sql`${userId}::text`),
          // A file a held run wrote into (ADR 0283 §13): only inside its audience. Kept out of the index besides.
          sql`not ${fileHeldFromSql(artifactCol("id"), [userId])}`,
        ),
      );
    const seen = new Set(shown.map((f) => f.id));
    hits = hits.filter((h) => h.kind !== "file" || seen.has(h.sourceId));
  }
  // A task's document follows a change of who sees it a moment later: the task itself decides.
  const tasks = hits.filter((h) => h.kind === "issue").map((h) => h.sourceId);
  if (tasks.length > 0) {
    const shown = await deps.db
      .select({ id: schema.issues.id })
      .from(schema.issues)
      .where(and(inArray(schema.issues.id, tasks), taskSeenSql("issues", sql`${userId}::text`)));
    const seen = new Set(shown.map((t) => t.id));
    hits = hits.filter((h) => h.kind !== "issue" || seen.has(h.sourceId));
  }
  // Memory is indexed by channel only: the same rule as `listContextItems` for an agent's and a person's items.
  const items = hits.filter((h) => h.kind === "context_item").map((h) => h.sourceId);
  if (items.length > 0) {
    const [rows, agentsSeen, rightHand] = await Promise.all([
      deps.db
        .select({
          id: contextItems.id,
          agentId: contextItems.agentId,
          scopeType: contextItems.scopeType,
          scopeId: contextItems.scopeId,
          kind: contextItems.kind,
          createdByKind: contextItems.createdByKind,
        })
        .from(contextItems)
        .where(
          and(
            eq(contextItems.orgId, orgId),
            inArray(contextItems.id, items),
            personalActivityVisibleSql(orgId, sql`${contextItems.agentId}`, userId),
            // Held words (ADR 0283 §13): never a person's search hit, even from a document indexed before they were.
            sql`not ${heldItemSql('"context_items"')}`,
          ),
        ),
      agentIdsSeen(deps.db, userId, orgId),
      rightHandId(deps.db, orgId),
    ]);
    const reviews = can(membership, "review_memory");
    const shown = new Set(
      rows
        .filter(
          (r) =>
            (!r.agentId || agentsSeen.details.has(r.agentId)) &&
            (!isPlaybook(r) || agentsSeen.playbook.has(r.agentId ?? "")) &&
            // What the right hand keeps for one person is theirs alone, reviewers included (ADR 0137).
            (r.scopeType !== "person" || r.scopeId === userId || (reviews && r.agentId !== rightHand)),
        )
        .map((r) => r.id),
    );
    hits = hits.filter((h) => h.kind !== "context_item" || shown.has(h.sourceId));
  }
  // Wiki pages are indexed for the whole workspace; a restricted one only reaches its audience.
  const pages = hits.filter((h) => h.kind === "wiki").map((h) => h.sourceId);
  if (pages.length === 0) return hits;
  const seen = await visibleWikiPageIds(deps.db, userId, pages);
  return hits.filter((h) => h.kind !== "wiki" || seen.has(h.sourceId));
}

export interface HitSource {
  /** Message hits: the message, its thread (null = main timeline) and its author. */
  messageId: string | null;
  threadId: string | null;
  /** Message hits in a thread: its title, else its root message's first line; null on the main timeline. */
  threadTitle: string | null;
  author: { type: "person" | "agent"; id: string; name: string } | null;
  /**
   * Message hits: a voice message (its snippet is empty: people hear it, ADR 0100), a GIF or a sticker (ADR 0091), so
   * the app says what it was where no words show. A search by filters alone lists messages with no words too.
   */
  mediaKind?: "voice" | "gif" | "sticker";
}

/** A thread named by its root's first line: as long as a search result's heading holds. */
const THREAD_TITLE_LENGTH = 80;

/** Adds where a message hit lives and who wrote it (an action hit: the agent that did it), so the app can jump to it. */
export async function describeHits<H extends SearchHit>(
  db: Database,
  orgId: string,
  hits: H[],
): Promise<(H & HitSource)[]> {
  const ids = hits.filter((h) => h.kind === "message").map((h) => h.sourceId);
  const rows = ids.length
    ? await db
        .select({
          id: messages.id,
          meta: messages.meta,
          threadId: messages.threadId,
          authorType: messages.authorType,
          userId: messages.authorUserId,
          agentId: messages.authorAgentId,
          userName: schema.users.name,
          agentName: schema.agents.name,
        })
        .from(messages)
        .leftJoin(schema.users, eq(schema.users.id, messages.authorUserId))
        .leftJoin(schema.agents, eq(schema.agents.id, messages.authorAgentId))
        .where(and(eq(messages.orgId, orgId), inArray(messages.id, ids)))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Replies: their thread's title, else its root message's first line.
  const rootIds = [...new Set(rows.flatMap((r) => (r.threadId && r.threadId !== r.id ? [r.threadId] : [])))];
  const roots = rootIds.length
    ? await db
        .select({ id: messages.id, body: messages.body, meta: messages.meta, title: schema.threads.title })
        .from(messages)
        .leftJoin(schema.threads, and(eq(schema.threads.orgId, orgId), eq(schema.threads.rootMessageId, messages.id)))
        .where(and(eq(messages.orgId, orgId), inArray(messages.id, rootIds)))
    : [];
  const threadTitles = new Map(
    roots.map((r) => [r.id, r.title?.trim() || replyExcerpt(readableBody(r.body, r.meta), THREAD_TITLE_LENGTH)]),
  );
  // The team's outside actions (ADR 0064): the agent that did it.
  const actionIds = hits.filter((h) => h.kind === "action").map((h) => h.sourceId);
  const actionRows = actionIds.length
    ? await db
        .select({ id: schema.teamActions.id, agentId: schema.teamActions.agentId, agentName: schema.agents.name })
        .from(schema.teamActions)
        .leftJoin(schema.agents, eq(schema.agents.id, schema.teamActions.agentId))
        .where(and(eq(schema.teamActions.orgId, orgId), inArray(schema.teamActions.id, actionIds)))
    : [];
  const actionsById = new Map(actionRows.map((r) => [r.id, r]));
  return hits.map((h) => {
    const a = h.kind === "action" ? actionsById.get(h.sourceId) : undefined;
    if (a) {
      return {
        ...h,
        messageId: null,
        threadId: null,
        threadTitle: null,
        author: { type: "agent" as const, id: a.agentId, name: a.agentName ?? "" },
      };
    }
    const m = h.kind === "message" ? byId.get(h.sourceId) : undefined;
    if (!m) return { ...h, messageId: null, threadId: null, threadTitle: null, author: null };
    // A voice message is found by its words, and shows as its audio, or as the text typed beside it (ADR 0100).
    const voice = voiceOf(m.meta);
    // A hit's snippet is the index's own copy: one made before its thread turned confidential may still be there.
    const snippet = isConfidential(m.meta)
      ? CONFIDENTIAL_STUB
      : voice
        ? replyExcerpt(readableBody(h.snippet, m.meta))
        : readableBody(h.snippet, m.meta);
    const media = mediaOf(m.meta);
    const mediaKind = voice ? (voice.text ? undefined : ("voice" as const)) : media?.kind;
    const author =
      m.authorType === "agent" && m.agentId
        ? { type: "agent" as const, id: m.agentId, name: m.agentName ?? "" }
        : m.userId
          ? { type: "person" as const, id: m.userId, name: m.userName ?? "" }
          : null;
    const threadTitle = m.threadId && m.threadId !== m.id ? (threadTitles.get(m.threadId) ?? null) : null;
    return {
      ...h,
      snippet,
      messageId: m.id,
      threadId: m.threadId,
      threadTitle,
      author,
      ...(mediaKind ? { mediaKind } : {}),
    };
  });
}

const ROUTINE_SEARCH_CLEANUP = "search-routine-instructions";
const FIRST_SEARCH_SOURCE = "00000000-0000-0000-0000-000000000000";

/**
 * Remove old routine instructions from the Postgres index (ADR 0290). Page on (kind, source_id) until the
 * historical scan finishes. After that use the partial index of messages newly indexed by older releases.
 * Each batch commits its cursor with the deletes. A failed batch leaves both ready for the next sweep.
 */
export async function removeRoutineSearchInstructions(db: Database, batchSize = 500, stopped = () => false) {
  const { serverTasks, searchDocuments } = schema;
  await db
    .insert(serverTasks)
    .values({ name: ROUTINE_SEARCH_CLEANUP, ranAt: new Date(), cursor: FIRST_SEARCH_SOURCE })
    .onConflictDoNothing();
  while (!stopped()) {
    const found = await db.transaction(async (tx) => {
      const [task] = await tx
        .select({ cursor: serverTasks.cursor })
        .from(serverTasks)
        .where(eq(serverTasks.name, ROUTINE_SEARCH_CLEANUP))
        .for("update", { skipLocked: true });
      if (!task) return false;
      await tx.execute(sql`set local lock_timeout = '1s'`);
      const pageFilter = task.cursor ? sql`source_id > ${task.cursor}::uuid` : sql`legacy_indexer is true`;
      const [last] = rowsOf<{ source_id: string }>(
        await tx.execute(sql`
        with page as materialized (
          select id, org_id, source_id, source_created_at from ${searchDocuments}
          where kind = 'message' and ${pageFilter}
          order by source_id limit ${batchSize}
        ), classified as materialized (
          select p.id, exists (
            select 1 from ${messages} m where m.org_id = p.org_id and m.id = p.source_id
              and m.created_at >= p.source_created_at
              and m.created_at < p.source_created_at + interval '1 millisecond'
              and ${routineInstructionSql(sql`m.author_type`, sql`m.meta`)}
            offset 0
          ) as instruction from page p
        ), removed as (
          delete from ${searchDocuments} d using classified c where d.id = c.id and c.instruction
        ), cleared as (
          update ${searchDocuments} d set legacy_indexer = null from classified c
          where d.id = c.id and not c.instruction and d.legacy_indexer is true
        )
        select source_id from page order by source_id desc limit 1
      `),
      );
      if (task.cursor) {
        await tx
          .update(serverTasks)
          .set({ cursor: last?.source_id ?? null, ranAt: new Date() })
          .where(eq(serverTasks.name, ROUTINE_SEARCH_CLEANUP));
        // Once the historical pass ends, also reconcile any legacy writes behind its cursor.
        return true;
      }
      return Boolean(last);
    });
    if (!found) return;
  }
}
