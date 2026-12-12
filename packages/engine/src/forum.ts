import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, eq, isNull, schema, sql } from "@agenteschat/db";
import type { z } from "zod";
import { isChannelMember, managesChannel, postRefusal, requireChannelAccess } from "./channels";
import { threadIsConfidential } from "./confidential";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelsChanged, publishMessageCreated } from "./events";
import {
  type ForumCreateSchema,
  type ForumEvent,
  type ForumPatchSchema,
  type ForumPost,
  type ForumSettings,
  ForumSettingsSchema,
} from "./forum-schema";
import { appAuthorOf } from "./integrations/author";
import { messageView, postPersonMessage } from "./messages";
import { can } from "./organizations";
import { enqueue } from "./outbox";
import { visibleMessageSql } from "./personal-agents/activity";
import { heldMessageSql } from "./personal-agents/admit";
import { enqueueIndex } from "./search";
import { closedRefusal } from "./standing";

const { forumSettings, channels, messages, agents, channelMembers } = schema;
type Deps = { db: Database; pubsub: PubSub };
export type ForumScope = { orgId: string; channelId: string };
type Person = ForumScope & { userId: string };
const whereSettings = ({ orgId, channelId }: ForumScope) =>
  and(eq(forumSettings.orgId, orgId), eq(forumSettings.channelId, channelId));
async function forumAccess(db: Database, { userId, orgId, channelId }: Person, write = false) {
  const { channel, membership, workspace } = await requireChannelAccess(db, userId, orgId, channelId);
  if (channel.kind !== "channel") throw new NotFoundError();
  if (write) {
    const refusal = closedRefusal(workspace.standing);
    if (refusal) throw refusal;
    if (!can(membership, "post")) throw postRefusal(workspace);
  }
  return {
    channel,
    standing: workspace.standing,
    canManage: await managesChannel(db, workspace, userId, channel),
    canCall: can(membership, "talk_to_agents"),
  };
}
async function config(db: Database, s: ForumScope, layout: ForumSettings["layout"]) {
  const [row] = await db.select().from(forumSettings).where(whereSettings(s));
  return {
    settings: ForumSettingsSchema.parse({ tags: [], templates: [], rules: [], ...row?.settings, layout }),
    owner: row?.configuredBy,
  };
}
export async function getForumSettings(db: Database, s: Person) {
  const { channel, canManage } = await forumAccess(db, s);
  const { settings } = await config(db, s, channel.layout);
  return { ...settings, rules: canManage ? settings.rules : [], canManage };
}
async function agentHandle(db: Database, s: ForumScope, id: string) {
  const [agent] = await db
    .select({ handle: agents.handle })
    .from(agents)
    .innerJoin(channelMembers, eq(channelMembers.agentId, agents.id))
    .where(
      and(
        eq(agents.orgId, s.orgId),
        eq(agents.scope, "workspace"),
        eq(channelMembers.orgId, s.orgId),
        eq(channelMembers.channelId, s.channelId),
        eq(agents.id, id),
      ),
    );
  return agent?.handle;
}
export async function setForumSettings(deps: Deps, s: Person, patch: Partial<ForumSettings>) {
  const { orgId, channelId, userId } = s;
  const result = await deps.db.transaction(async (tx) => {
    await tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)))
      .for("update");
    const { channel, canManage, canCall, standing } = await forumAccess(tx, s);
    if (!canManage) throw new ForbiddenError();
    const refusal = closedRefusal(standing);
    if (refusal) throw refusal;
    const current = await config(tx, s, channel.layout);
    const { layout, ...settings } = { ...current.settings, ...patch };
    for (const rule of patch.rules ?? [])
      for (const a of rule.actions) {
        if (a.type === "assign" && a.userId && !(await isChannelMember(tx, orgId, channelId, a.userId)))
          throw new ValidationError("Choose a channel member");
        if (a.type === "ai" && (!canCall || !(await agentHandle(tx, s, a.agentId)))) throw new ForbiddenError();
      }
    const configuredBy = patch.rules ? userId : current.owner;
    await tx
      .insert(forumSettings)
      .values({ orgId, channelId, settings, configuredBy })
      .onConflictDoUpdate({ target: forumSettings.channelId, set: { settings, configuredBy } });
    await tx
      .update(channels)
      .set({ layout })
      .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)));
    return { ...settings, layout, canManage };
  });
  await publishChannelsChanged(deps.pubsub, orgId);
  return result;
}
export function newForumPost(input: z.infer<typeof ForumCreateSchema>): ForumPost {
  return {
    title: input.title,
    tags: [...new Set(input.tags)],
    priority: input.priority ?? "normal",
    status: "open",
    pinned: false,
    assigneeId: null,
    solutionId: null,
    templateId: input.templateId ?? null,
    fields: input.fields ?? {},
  };
}
async function ruleOwner(db: Database, s: ForumScope, owner: string) {
  try {
    return await forumAccess(db, { ...s, userId: owner }, true);
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return null;
    throw error;
  }
}
// Conditions all see the same event snapshot. An action never generates a second rule event.
export async function forumRules(db: Database, s: ForumScope, post: ForumPost, event: ForumEvent) {
  const { settings, owner } = await config(db, s, "forum");
  const matches = settings.rules.filter((rule) => {
    const c = rule.conditions;
    return (
      rule.enabled &&
      rule.event === event &&
      (!c.tag || post.tags.includes(c.tag)) &&
      (!c.priority || post.priority === c.priority) &&
      (!c.status || post.status === c.status) &&
      (!c.templateId || post.templateId === c.templateId)
    );
  });
  if (!owner || !matches.length) return [];
  const authority = await ruleOwner(db, s, owner);
  if (!authority?.canManage || authority.channel.layout !== "forum") return [];
  const ai = new Set<string>();
  for (const rule of matches)
    for (const a of rule.actions) {
      switch (a.type) {
        case "tag":
          if (post.tags.length < 32 && !post.tags.includes(a.tag)) post.tags.push(a.tag);
          break;
        case "priority":
          post.priority = a.priority;
          break;
        case "assign":
          if (!a.userId || (await isChannelMember(db, s.orgId, s.channelId, a.userId))) post.assigneeId = a.userId;
          break;
        case "status":
          if (!post.externalId) {
            post.status = a.status;
            if (post.status !== "resolved") post.solutionId = null;
          }
          break;
        case "ai":
          if (authority.canCall && ai.size < 2 && (await agentHandle(db, s, a.agentId))) ai.add(a.agentId);
          break;
      }
    }
  return [...ai];
}
export async function createForumPost(deps: Deps, s: Person, input: z.infer<typeof ForumCreateSchema>) {
  const { channel, canCall } = await forumAccess(deps.db, s, true);
  if (channel.layout !== "forum") throw new NotFoundError();
  const { templates } = await getForumSettings(deps.db, s);
  const post = newForumPost(input);
  const template = templates.find((t) => t.id === post.templateId);
  if (
    (templates.length && !template) ||
    (!template && post.templateId) ||
    Object.keys(post.fields).some((k) => !template?.fields.some((f) => f.id === k)) ||
    template?.fields.some(
      (f) => (f.required && !Object.hasOwn(post.fields, f.id)) || (f.required && !post.fields[f.id]?.trim()),
    )
  )
    throw new ValidationError("Complete the selected template");
  const ai = await forumRules(deps.db, s, post, "created");
  const result = await postPersonMessage(deps, s.userId, s.orgId, s.channelId, {
    body: input.content,
    meta: { forum: post },
    forumAgents: canCall ? ai : [],
  });
  return result;
}
export async function lockForumPost(db: Database, s: ForumScope, id: string) {
  const [root] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.orgId, s.orgId),
        eq(messages.channelId, s.channelId),
        eq(messages.id, id),
        isNull(messages.threadId),
        isNull(messages.deletedAt),
      ),
    )
    .for("update");
  if (!root?.meta.forum || root.meta.confidential || (await threadIsConfidential(db, s.orgId, id)))
    throw new NotFoundError("Forum post not found");
  return { root, post: structuredClone(root.meta.forum) as ForumPost };
}
export async function saveForumPost(db: Database, s: ForumScope, id: string, post: ForumPost, body?: string) {
  const [row] = await db
    .update(messages)
    .set({
      meta: sql`jsonb_set(${messages.meta},'{forum}',${JSON.stringify(post)}::jsonb)`,
      ...(body !== undefined ? { body, editedAt: new Date() } : {}),
    })
    .where(
      and(
        eq(messages.orgId, s.orgId),
        eq(messages.channelId, s.channelId),
        eq(messages.id, id),
        isNull(messages.deletedAt),
      ),
    )
    .returning();
  if (!row) throw new NotFoundError();
  await enqueueIndex(db, { orgId: s.orgId, kind: "message", sourceId: id });
  return messageView(row);
}
export const FORUM_RESOLVE_JOB = "forum.resolve_requested";
export async function patchForumPost(deps: Deps, s: Person, id: string, patch: z.infer<typeof ForumPatchSchema>) {
  const { orgId, channelId, userId } = s;
  const result = await deps.db.transaction(async (tx) => {
    const { channel, canCall } = await forumAccess(tx, s, true);
    if (channel.layout !== "forum") throw new NotFoundError();
    const { root, post } = await lockForumPost(tx, s, id);
    if (patch.assigneeId && !(await isChannelMember(tx, orgId, channelId, patch.assigneeId)))
      throw new ValidationError("Choose a channel member");
    if (patch.solutionId) {
      // A solution id is shared with every channel reader, even if only one person can see a card.
      const [solution] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.orgId, orgId),
            eq(messages.channelId, channelId),
            eq(messages.threadId, id),
            eq(messages.id, patch.solutionId),
            isNull(messages.deletedAt),
            visibleMessageSql(null),
            sql`not ${heldMessageSql(sql`${messages}`)} and ${messages.meta}->>'confidential' is distinct from 'true'`,
          ),
        );
      if (!solution) throw new ValidationError("Choose a reply to this post");
    }
    const before = post.status;
    Object.assign(post, patch);
    if (patch.solutionId) post.status = "resolved";
    if (post.externalId) {
      if (before === "resolved" && post.status !== "resolved")
        throw new ValidationError("Only the source can reopen this post");
      if (post.status === "resolved" && before !== "resolved") {
        post.status = before;
        if (!post.resolvePending) {
          if (!(await isChannelMember(tx, orgId, channelId, userId))) throw new ForbiddenError();
          const app = appAuthorOf(root.meta);
          if (!app) throw new NotFoundError();
          await requireResolutionTarget(tx, s, app.id);
          post.resolvePending = true;
          post.requestId = crypto.randomUUID();
          await enqueue(tx, {
            orgId,
            kind: FORUM_RESOLVE_JOB,
            payload: { requestId: post.requestId, appId: app.id, channelId, postId: id, actorId: userId },
          });
        }
      }
    }
    if (post.status !== "resolved" && !post.resolvePending) post.solutionId = null;
    const event = post.status === "resolved" && before !== "resolved" ? "resolved" : "updated";
    if (JSON.stringify(post) === JSON.stringify(root.meta.forum)) return { view: messageView(root), ai: [], event };
    const ai = await forumRules(tx, s, post, event);
    const view = await saveForumPost(tx, s, id, post);
    return { view, ai: canCall ? ai : [], event };
  });
  await publishMessageCreated(deps.pubsub, result.view, { activity: false });
  if (result.ai.length)
    await postPersonMessage(deps, userId, orgId, channelId, {
      threadId: id,
      body: `Forum automation (${result.event})`,
      origin: "surface",
      meta: { forumAutomation: true },
      forumAgents: result.ai,
    });
  return result.view;
}
export async function requireResolutionTarget(db: Database, s: ForumScope, appId: string) {
  const { integrationApps: apps, integrationAppChannels: grants } = schema;
  const [target] = await db
    .select({ url: apps.webhookUrl, token: apps.tokenHash, secret: apps.webhookSecretCiphertext })
    .from(apps)
    .innerJoin(grants, eq(grants.appId, apps.id))
    .where(
      and(
        eq(apps.id, appId),
        eq(apps.orgId, s.orgId),
        eq(grants.orgId, s.orgId),
        eq(grants.channelId, s.channelId),
        eq(grants.canPost, true),
      ),
    );
  if (!target?.url || !target.token || !target.secret)
    throw new ValidationError("The source needs a connected webhook");
}

// In the reply transaction: its duplicate check also guards the changes to the root.
export async function forumReply(db: Database, s: ForumScope, id: string) {
  try {
    const { post, root } = await lockForumPost(db, s, id);
    const ai = await forumRules(db, s, post, "replied");
    return {
      ai,
      commit: () =>
        JSON.stringify(post) === JSON.stringify(root.meta.forum) ? undefined : saveForumPost(db, s, id, post),
    };
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}
