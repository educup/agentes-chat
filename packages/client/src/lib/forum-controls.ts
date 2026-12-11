import type { TFunction } from "i18next";
import { useState } from "react";
import { useFollowThread, useThreadInfo, useThreadMessages } from "../api/queries";
import {
  type Forum,
  type ForumCreate,
  type ForumPatch,
  type ForumPost,
  type ForumRule,
  type ForumSettings,
  type ForumTemplate,
  sorts,
  statuses,
  validPost,
} from "./forum";

type Option = { value: string; label: string };
export type Control = { label: string } & (
  | { kind: "text"; value: string; change: (next: string) => void; long: boolean }
  | { kind: "select"; value: string; change: (next: string) => void; options: Option[] }
  | { kind: "action"; run: () => void; active: boolean }
  | { kind: "heading" }
);
const text = (label: string, value: string, change: (next: string) => void, long = false): Control => ({
  kind: "text",
  label,
  value,
  change,
  long,
});
const pick = (label: string, value: string, options: Option[], change: (next: string) => void): Control => ({
  kind: "select",
  label,
  value,
  options,
  change,
});
const action = (label: string, run: () => void, active = false): Control => ({ kind: "action", label, run, active });
const heading = (label: string): Control => ({ kind: "heading", label });
const option = (value: string, label = value) => ({ value, label });
const priorities = ["normal", "high"] as const;
function choices(t: TFunction, f: Forum) {
  const members = (agent = false) =>
    f.roster.filter((x) => x.type === (agent ? "agent" : "person")).map((x) => option(x.id, x.name));
  const named = (
    names: readonly (
      | (typeof sorts)[number]
      | (typeof statuses)[number]
      | (typeof priorities)[number]
      | ForumRule["event"]
      | RuleAction["type"]
    )[],
  ) => names.map((n) => option(n, t(`forum.${n}`)));
  return {
    named,
    people: members(),
    agents: members(true),
    tags: f.tags.map((x) => option(x)),
    none: option("", t("forum.none")),
    all: option("", t("forum.all")),
    unassigned: option("none", t("forum.unassigned")),
  };
}
export function filterControls(t: TFunction, f: Forum) {
  const { named, people, tags, all, unassigned } = choices(t, f);
  const v = f.filters;
  const change = (key: string) => (value: string) => f.setFilters({ ...v, [key]: value });
  return [
    text(t("forum.search"), v.search, change("search")),
    pick(t("forum.sort"), v.sort, named(sorts), change("sort")),
    pick(t("forum.status"), v.status, [all, ...named(statuses)], change("status")),
    pick(t("forum.priority"), v.priority, [all, ...named(priorities)], change("priority")),
    pick(t("forum.tags"), v.tag, [all, ...tags], change("tag")),
    pick(t("forum.assignee"), v.assignee, [all, unassigned, ...people], change("assignee")),
    action(t("forum.unread"), () => f.setFilters({ ...v, unread: !v.unread }), v.unread),
  ];
}
function tagsFor(t: TFunction, tags: string[], selected: string[], set: (next: string[]) => void) {
  return tags.length
    ? [
        heading(t("forum.tags")),
        ...tags.map((tag) =>
          action(
            tag,
            () => set(selected.includes(tag) ? selected.filter((x) => x !== tag) : [...selected, tag]),
            selected.includes(tag),
          ),
        ),
      ]
    : [];
}
export function usePostDraft(t: TFunction, f: Forum, open: (id: string) => void) {
  const [draft, set] = useState<ForumCreate>(() => ({
    title: "",
    content: "",
    templateId: f.settings.data?.templates[0]?.id,
  }));
  const { named } = choices(t, f);
  const settings = f.settings.data;
  const template = settings?.templates.find((x) => x.id === draft.templateId);
  const controls = [
    text(t("forum.title"), draft.title, (title) => set({ ...draft, title })),
    text(t("forum.description"), draft.content, (content) => set({ ...draft, content }), true),
    pick(t("forum.priority"), draft.priority ?? "normal", named(priorities), (priority) =>
      set({ ...draft, priority: priority as ForumCreate["priority"] }),
    ),
    ...tagsFor(t, f.tags, draft.tags ?? [], (tags) => set({ ...draft, tags })),
  ];
  if (settings?.templates.length)
    controls.push(
      pick(
        t("forum.template"),
        draft.templateId ?? "",
        settings.templates.map((x) => option(x.id, x.name)),
        (id) => set({ ...draft, templateId: id || undefined, fields: {} }),
      ),
    );
  for (const field of template?.fields ?? [])
    controls.push(
      text(field.label + (field.required ? " *" : ""), draft.fields?.[field.id] ?? "", (v) =>
        set({ ...draft, fields: { ...draft.fields, [field.id]: v } }),
      ),
    );
  return {
    controls,
    valid: settings && validPost(draft, settings),
    submit: () => f.create.mutate(draft, { onSuccess: (m) => open(m.id) }),
  };
}
export function usePostControls(
  t: TFunction,
  f: Forum,
  org: string,
  channel: string,
  id: string,
  p: ForumPost,
  update: (data: ForumPatch) => void,
) {
  const { named, people, none } = choices(t, f);
  const info = useThreadInfo(org, id);
  const follow = useFollowThread(org);
  const messages = useThreadMessages(org, channel, id);
  const replies = messages.data?.filter((m) => m.threadId === id && !m.deletedAt && !m.local) ?? [];
  const controls: Control[] = [];
  if (!p.resolvePending && !(p.externalId && p.status === "resolved"))
    controls.push(
      pick(t("forum.status"), p.status, named(statuses), (status) => update({ status: status as ForumPost["status"] })),
    );
  controls.push(
    pick(t("forum.assignee"), p.assigneeId ?? "", [option("", t("forum.unassigned")), ...people], (assigneeId) =>
      update({ assigneeId: assigneeId || null }),
    ),
    pick(t("forum.priority"), p.priority, named(priorities), (priority) =>
      update({ priority: priority as ForumPost["priority"] }),
    ),
    action(t(p.pinned ? "forum.unpin" : "forum.pin"), () => update({ pinned: !p.pinned }), p.pinned),
    ...tagsFor(t, f.tags, p.tags, (tags) => update({ tags })),
  );
  if (info.data)
    controls.push(
      action(
        t(info.data.following ? "forum.unfollow" : "forum.follow"),
        () => follow.mutate({ threadId: id, following: !info.data?.following }),
        Boolean(info.data.following),
      ),
    );
  if (!p.resolvePending && (replies.length || p.solutionId))
    controls.push(
      pick(
        t("forum.solution"),
        p.solutionId ?? "",
        [none, ...replies.map((m, i) => option(m.id, `${i + 1}. ${m.body.slice(0, 100)}`))],
        (solutionId) => update({ solutionId: solutionId || null }),
      ),
    );
  const template = f.settings.data?.templates.find((x) => x.id === p.templateId);
  for (const [key, value] of Object.entries(p.fields ?? {}))
    controls.push(heading([template?.fields.find((x) => x.id === key)?.label ?? key, value].join(" · ")));
  return { controls, follow, answer: replies.find((m) => m.id === p.solutionId)?.body };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const replace = <T extends { id: string }>(all: T[], item: T) => all.map((x) => (x.id === item.id ? item : x));
type RuleAction = ForumRule["actions"][number];
export function useSettingsDraft(t: TFunction, f: Forum, close: () => void) {
  const [draft, set] = useState<ForumSettings>(() => {
    const s = f.settings.data;
    return { layout: "forum", tags: s?.tags ?? [], templates: s?.templates ?? [], rules: s?.rules ?? [] };
  });
  const [raw, setRaw] = useState(draft.tags.join(", "));
  const { named, people, agents, none, all } = choices(t, f);
  const tags = [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const controls = [text(t("forum.tagList"), raw, setRaw)];
  const remove = (run: () => void) => action(t("forum.remove"), run);
  let valid =
    tags.length <= 128 &&
    tags.every((tag) => tag.length <= 48) &&
    draft.templates.length <= 20 &&
    draft.rules.length <= 32;
  for (const template of draft.templates) {
    const change = (patch: Partial<ForumTemplate>) =>
      set({ ...draft, templates: replace(draft.templates, { ...template, ...patch }) });
    const fields = template.fields;
    if (
      !template.name.trim() ||
      template.name.trim().length > 80 ||
      fields.length > 24 ||
      !fields.length ||
      fields.some((x) => !x.label.trim() || x.label.trim().length > 80)
    )
      valid = false;
    controls.push(
      heading(t("forum.template")),
      text(t("forum.name"), template.name, (name) => change({ name })),
      remove(() => set({ ...draft, templates: draft.templates.filter((x) => x !== template) })),
    );
    for (const field of fields) {
      controls.push(
        text(t("forum.field"), field.label, (label) => change({ fields: replace(fields, { ...field, label }) })),
        action(
          t("forum.required"),
          () => change({ fields: replace(fields, { ...field, required: !field.required }) }),
          field.required,
        ),
        remove(() => change({ fields: fields.filter((x) => x !== field) })),
      );
    }
    controls.push(
      action(t("forum.addField"), () => change({ fields: [...fields, { id: newId(), label: "", required: true }] })),
    );
  }
  controls.push(
    action(t("forum.addTemplate"), () =>
      set({
        ...draft,
        templates: [
          ...draft.templates,
          { id: newId(), name: "", fields: [{ id: newId(), label: "", required: true }] },
        ],
      }),
    ),
  );
  for (const rule of draft.rules) {
    const change = (patch: Partial<ForumRule>) => set({ ...draft, rules: replace(draft.rules, { ...rule, ...patch }) });
    const condition = (key: keyof ForumRule["conditions"], options: Option[]) =>
      pick(t(`forum.${key}`), rule.conditions[key] ?? "", [all, ...options], (value) =>
        change({ conditions: { ...rule.conditions, [key]: value || undefined } }),
      );
    if (
      !rule.name.trim() ||
      rule.name.trim().length > 80 ||
      rule.actions.length > 8 ||
      !rule.actions.length ||
      (rule.conditions.templateId && !draft.templates.some((x) => x.id === rule.conditions.templateId))
    )
      valid = false;
    controls.push(
      heading(t("forum.rule")),
      text(t("forum.name"), rule.name, (name) => change({ name })),
      action(t("forum.enabled"), () => change({ enabled: !rule.enabled }), rule.enabled),
      remove(() => set({ ...draft, rules: draft.rules.filter((x) => x !== rule) })),
      pick(t("forum.event"), rule.event, named(["created", "updated", "resolved", "replied"]), (event) =>
        change({ event: event as ForumRule["event"] }),
      ),
      condition(
        "tag",
        tags.map((x) => option(x)),
      ),
      condition("priority", named(priorities)),
      condition("status", named(statuses)),
      condition(
        "templateId",
        draft.templates.map((x) => option(x.id, x.name)),
      ),
    );
    for (const a of rule.actions) {
      const changeAction = (next: RuleAction) => change({ actions: rule.actions.map((x) => (x === a ? next : x)) });
      const initial: Record<RuleAction["type"], RuleAction> = {
        tag: { type: "tag", tag: tags[0] ?? "" },
        assign: { type: "assign", userId: null },
        priority: { type: "priority", priority: "high" },
        status: { type: "status", status: "open" },
        ai: { type: "ai", agentId: agents[0]?.value ?? "" },
      };
      controls.push(
        pick(t("forum.action"), a.type, named(["tag", "assign", "priority", "status", "ai"]), (type) =>
          changeAction(initial[type as RuleAction["type"]]),
        ),
      );
      switch (a.type) {
        case "ai":
          if (!a.agentId) valid = false;
          controls.push(
            pick(t("forum.ai"), a.agentId, [none, ...agents], (agentId) => changeAction({ ...a, agentId })),
          );
          break;
        case "tag":
          if (!a.tag.trim() || a.tag.trim().length > 48) valid = false;
          controls.push(text(t("forum.tag"), a.tag, (tag) => changeAction({ ...a, tag })));
          break;
        case "assign":
          controls.push(
            pick(t("forum.assignee"), a.userId ?? "", [none, ...people], (userId) =>
              changeAction({ ...a, userId: userId || null }),
            ),
          );
          break;
        case "status":
          controls.push(
            pick(t("forum.status"), a.status, named(statuses), (status) =>
              changeAction({ ...a, status: status as typeof a.status }),
            ),
          );
          break;
        case "priority":
          controls.push(
            pick(t("forum.priority"), a.priority, named(priorities), (priority) =>
              changeAction({ ...a, priority: priority as typeof a.priority }),
            ),
          );
          break;
      }
      controls.push(remove(() => change({ actions: rule.actions.filter((x) => x !== a) })));
    }
    controls.push(
      action(t("forum.addAction"), () =>
        change({ actions: [...rule.actions, { type: "priority", priority: "high" }] }),
      ),
    );
  }
  controls.push(
    action(t("forum.addRule"), () =>
      set({
        ...draft,
        rules: [
          ...draft.rules,
          {
            id: newId(),
            name: "",
            enabled: true,
            event: "created",
            conditions: {},
            actions: [{ type: "priority", priority: "high" }],
          },
        ],
      }),
    ),
  );
  return {
    controls,
    valid,
    submit: () => f.save.mutate({ tags, templates: draft.templates, rules: draft.rules }, { onSuccess: close }),
  };
}
