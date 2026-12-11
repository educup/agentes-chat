import { enc, type Requester } from "./http";
import type { Message } from "./types";

export type ForumStatus = "open" | "in_progress" | "resolved";
export type ForumPriority = "normal" | "high";
export type ForumTemplate = { id: string; name: string; fields: { id: string; label: string; required: boolean }[] };
export type ForumRule = {
  id: string;
  name: string;
  enabled: boolean;
  event: "created" | "updated" | "resolved" | "replied";
  conditions: { tag?: string; status?: ForumStatus; priority?: ForumPriority; templateId?: string };
  actions: (
    | { type: "tag"; tag: string }
    | { type: "assign"; userId: string | null }
    | { type: "priority"; priority: ForumPriority }
    | { type: "status"; status: ForumStatus }
    | { type: "ai"; agentId: string }
  )[];
};
export type ForumSettings = {
  layout: "chat" | "forum";
  tags: string[];
  templates: ForumTemplate[];
  rules: ForumRule[];
};
export type ForumPost = {
  title: string;
  tags: string[];
  priority: ForumPriority;
  status: ForumStatus;
  pinned: boolean;
  assigneeId: string | null;
  solutionId: string | null;
  templateId: string | null;
  fields: Record<string, string>;
  externalUrl?: string;
  externalId?: string;
  resolvePending?: boolean;
};
export type ForumCreate = {
  title: string;
  content: string;
  tags?: string[];
  priority?: ForumPriority;
  templateId?: string;
  fields?: Record<string, string>;
};
export type ForumPatch = Partial<
  Pick<ForumPost, "title" | "tags" | "priority" | "status" | "pinned" | "assigneeId" | "solutionId">
>;

export type SettingsView = ForumSettings & { canManage: boolean };
export function createForumApi(request: Requester) {
  return (org: string, channel: string) => {
    const base = `/api/app/organizations/${enc(org)}/channels/${enc(channel)}/forum`;
    return {
      settings: () => request<SettingsView>(`${base}/settings`),
      save: (json: Partial<ForumSettings>) => request<SettingsView>(`${base}/settings`, { method: "PUT", json }),
      list: (before?: string) =>
        request<{ messages: Message[] }>(`${base}/posts?limit=100${before ? `&before=${enc(before)}` : ""}`),
      create: (json: ForumCreate) => request<Message>(`${base}/posts`, { json }),
      patch: (id: string, json: ForumPatch) => request<Message>(`${base}/posts/${enc(id)}`, { method: "PATCH", json }),
    };
  };
}
