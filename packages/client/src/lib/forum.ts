import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useApi } from "../api/context";
import type { ForumCreate, ForumPatch, ForumPost, ForumSettings, ForumStatus } from "../api/forum";
import { keys } from "../api/keys";
import { useChannelThreads, useRedactedPages, useRoster } from "../api/queries";
import type { Message } from "../api/types";

export type * from "../api/forum";
export const statuses = ["open", "in_progress", "resolved"] as const;
export const sorts = ["activity", "newest", "priority", "replies"] as const;
export function safeLink(raw: unknown) {
  if (typeof raw !== "string" || !/^https:\/\//i.test(raw)) return;
  try {
    const u = new URL(raw);
    if (u.hostname && !u.username && !u.password) return u.href;
  } catch {
    return;
  }
}
export function actionLinks(m: Message) {
  const actions = m.meta?.actions;
  if (m.deletedAt || !Array.isArray(actions)) return [];
  return actions.slice(0, 4).flatMap((a) => {
    const url = safeLink(a?.url);
    return url &&
      url.length <= 2048 &&
      !/[?#]/.test(url) &&
      typeof a.label === "string" &&
      a.label.trim() &&
      a.label.length <= 80
      ? [{ label: String(a.label), url }]
      : [];
  });
}
export function tagTone(tag: string) {
  let hash = 0;
  for (const c of tag) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return (["ink", "ok", "warn", "danger"] as const)[hash % 4] ?? "ink";
}
export function postOf(m: Message) {
  const p = m.meta?.forum as ForumPost | undefined;
  return !m.deletedAt &&
    !m.threadId &&
    p &&
    typeof p.title === "string" &&
    Array.isArray(p.tags) &&
    statuses.includes(p.status)
    ? p
    : null;
}
export const defaults = {
  search: "",
  tag: "",
  status: "",
  priority: "",
  assignee: "",
  sort: "activity",
  unread: false,
};
export type Filters = typeof defaults;
export function visiblePosts(messages: Message[], filter: Filters, unread: Set<string>) {
  const q = filter.search.trim().toLowerCase();
  const seen = new Set<string>();
  return messages
    .flatMap((m) => {
      const p = postOf(m);
      if (
        !p ||
        seen.has(m.id) ||
        (filter.unread && !unread.has(m.id)) ||
        (filter.status && p.status !== filter.status) ||
        (filter.tag && !p.tags.includes(filter.tag)) ||
        (filter.priority && p.priority !== filter.priority) ||
        (filter.assignee && filter.assignee !== (p.assigneeId ?? "none")) ||
        (q && ![p.title, m.body, ...p.tags, ...Object.values(p.fields ?? {})].some((v) => v.toLowerCase().includes(q)))
      )
        return [];
      seen.add(m.id);
      return [{ m, p, unread: unread.has(m.id) }];
    })
    .sort(
      (a, b) =>
        Number(b.p.pinned) - Number(a.p.pinned) ||
        (filter.sort === "priority"
          ? Number(b.p.priority === "high") - Number(a.p.priority === "high")
          : filter.sort === "replies"
            ? (b.m.replies?.count ?? 0) - (a.m.replies?.count ?? 0)
            : 0) ||
        (filter.sort === "newest"
          ? b.m.createdAt.localeCompare(a.m.createdAt)
          : (b.m.replies?.lastAt ?? b.m.createdAt).localeCompare(a.m.replies?.lastAt ?? a.m.createdAt)),
    );
}
export function validPost(draft: ForumCreate, settings: ForumSettings) {
  const template = settings.templates.find((x) => x.id === draft.templateId);
  return Boolean(
    draft.title.trim() &&
      draft.content.trim() &&
      draft.title.trim().length <= 240 &&
      draft.content.trim().length <= 100000 &&
      (draft.tags?.length ?? 0) <= 32 &&
      Object.entries(draft.fields ?? {}).every(
        ([key, value]) => value.trim().length <= 2000 && template?.fields.some((f) => f.id === key),
      ) &&
      ((!settings.templates.length && !draft.templateId) ||
        template?.fields.every((f) => !f.required || draft.fields?.[f.id]?.trim())),
  );
}
export function needsConfirmation(p: ForumPost, patch: ForumPatch) {
  return Boolean(
    (p.externalId || p.externalUrl) && (patch.status === "resolved" || patch.solutionId) && p.status !== "resolved",
  );
}
function useEndpoint(org: string, channel: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = ["org", org, "channel", channel, "forum"];
  const endpoint = () => {
    if (!api.forum) throw new Error("forum.unavailable");
    return api.forum(org, channel);
  };
  return { qc, key, endpoint };
}
export function useForumSave(org: string, channel: string) {
  const { qc, key, endpoint } = useEndpoint(org, channel);
  return useMutation({
    mutationFn: (data: Partial<ForumSettings>) => endpoint().save(data),
    onSuccess: (data) => {
      qc.setQueryData([...key, "settings"], data);
      qc.setQueryData<import("../api/types").Channel[]>(keys.channels(org), (old) =>
        old?.map((c) => (c.id === channel ? { ...c, layout: data.layout } : c)),
      );
      void qc.invalidateQueries({ queryKey: keys.channels(org) });
    },
  });
}
export function useForum(org: string, channel: string) {
  const { qc, key, endpoint } = useEndpoint(org, channel);
  const settings = useQuery({ queryKey: [...key, "settings"], queryFn: () => endpoint().settings() });
  const list = useInfiniteQuery({
    queryKey: [...key, "posts"],
    initialPageParam: "",
    queryFn: ({ pageParam }) => endpoint().list(pageParam),
    getNextPageParam: ({ messages }) => (messages.length === 100 ? messages[0]?.createdAt : undefined),
    refetchInterval: 30000,
  });
  const roster = useRoster(org, channel);
  const threads = useChannelThreads(org, channel, "all");
  const unread = new Set(threads.data?.threads.filter((x) => x.unread).map((x) => x.id));
  const [filters, setFilters] = useState(defaults);
  const [board, setBoard] = useState(false);
  const messages = useRedactedPages(org, channel, list.data?.pages.flatMap((page) => page.messages) ?? []);
  const tags = [...new Set([...(settings.data?.tags ?? []), ...messages.flatMap((m) => postOf(m)?.tags ?? [])])];
  const refresh = (m: Message) => {
    for (const queryKey of [
      [...key, "posts"],
      keys.thread(org, channel, m.id),
      keys.threadInfo(org, m.id),
      keys.channelThreads(org, channel, "all"),
      keys.messages(org, channel),
    ])
      void qc.invalidateQueries({ queryKey });
  };
  const create = useMutation({ mutationFn: (draft: ForumCreate) => endpoint().create(draft), onSuccess: refresh });
  const patch = useMutation({
    mutationFn: ({ id, data }: { id: string; data: ForumPatch }) => endpoint().patch(id, data),
    onSuccess: refresh,
  });
  const save = useForumSave(org, channel);
  const posts = visiblePosts(messages, filters, unread);
  const columns: (ForumStatus | null)[] = board
    ? statuses.filter((s) => !filters.status || s === filters.status)
    : [null];
  return {
    list,
    settings,
    create,
    patch,
    save,
    tags,
    filters,
    setFilters,
    board,
    setBoard,
    posts,
    columns,
    roster: roster.data ?? [],
  };
}
export type Forum = ReturnType<typeof useForum>;
