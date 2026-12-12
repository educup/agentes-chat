import type { TFunction } from "i18next";
import { useState } from "react";
import { useFollowThread, useThreadInfo, useThreadMessages } from "../api/queries";
import {
  defaults,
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
  | { kind: "action"; run: () => void; active: boolean; mode?: "toggle" | "remove" }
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
  const fields = [
    pick(t("forum.status"), v.status, [all, ...named(statuses)], change("status")),
    pick(t("forum.priority"), v.priority, [all, ...named(priorities)], change("priority")),
    pick(t("forum.tags"), v.tag, [all, ...tags], change("tag")),
    pick(t("forum.assignee"), v.assignee, [all, unassigned, ...people], change("assignee")),
    action(t("forum.unread"), () => f.setFilters({ ...v, unread: !v.unread }), v.unread),
  ];
  const chips = fields.flatMap((field): { label: string; remove: () => void }[] => {
    if (field.kind === "action" && field.active) return [{ label: field.label, remove: field.run }];
    if (field.kind !== "select" || !field.value) return [];
    const label = field.options.find((x) => x.value === field.value)?.label ?? field.value;
    return [{ label: `${field.label} · ${label}`, remove: () => field.change("") }];
  });
  return {
    fields,
    chips,
    clear: () => f.setFilters({ ...defaults, search: v.search, sort: v.sort }),
    search: change("search"),
    sort: change("sort"),
    sorts: named(sorts),
  };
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
  const selectors: {
    id: "status" | "assignee" | "priority" | "solution";
    icon: "clock" | "person" | "flag" | "check";
    label: string;
    value: string;
    options: Option[];
    change: (value: string) => void;
  }[] = [];
  if (!p.resolvePending && !(p.externalId && p.status === "resolved"))
    selectors.push({
      id: "status",
      icon: "clock",
      label: t("forum.status"),
      value: p.status,
      options: named(statuses),
      change: (status) => update({ status: status as ForumPost["status"] }),
    });
  selectors.push(
    {
      id: "assignee",
      icon: "person",
      label: t("forum.assignee"),
      value: p.assigneeId ?? "",
      options: [option("", t("forum.unassigned")), ...people],
      change: (assigneeId) => update({ assigneeId: assigneeId || null }),
    },
    {
      id: "priority",
      icon: "flag",
      label: t("forum.priority"),
      value: p.priority,
      options: named(priorities),
      change: (priority) => update({ priority: priority as ForumPost["priority"] }),
    },
  );
  if (!p.resolvePending && (replies.length || p.solutionId))
    selectors.push({
      id: "solution",
      icon: "check",
      label: t("forum.solution"),
      value: p.solutionId ?? "",
      options: [none, ...replies.map((m, i) => option(m.id, `${i + 1}. ${m.body.slice(0, 100)}`))],
      change: (solutionId) => update({ solutionId: solutionId || null }),
    });
  const template = f.settings.data?.templates.find((x) => x.id === p.templateId);
  const fields = Object.entries(p.fields ?? {}).map(([key, value]) => ({
    key,
    label: template?.fields.find((x) => x.id === key)?.label ?? key,
    value,
  }));
  const tags = f.tags.map((tag) => ({
    label: tag,
    active: p.tags.includes(tag),
    run: () => update({ tags: p.tags.includes(tag) ? p.tags.filter((x) => x !== tag) : [...p.tags, tag] }),
  }));
  const actions = [
    { icon: "pin" as const, label: t("forum.pin"), active: p.pinned, run: () => update({ pinned: !p.pinned }) },
    ...(info.data
      ? [
          {
            icon: "bell" as const,
            label: t("forum.follow"),
            active: Boolean(info.data.following),
            run: () => follow.mutate({ threadId: id, following: !info.data?.following }),
          },
        ]
      : []),
  ];
  return {
    selectors: selectors.map((item) => ({
      ...item,
      current: item.options.find((o) => o.value === item.value)?.label ?? t("forum.none"),
    })),
    tags,
    actions,
    fields,
    follow,
    answer: replies.find((m) => m.id === p.solutionId)?.body,
  };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const replace = <T extends { id: string }>(all: T[], item: T) => all.map((x) => (x.id === item.id ? item : x));
type RuleAction = ForumRule["actions"][number];
export type SettingsItem = {
  id: string;
  name: string;
  error?: string;
  rows: Control[][];
  conditions?: Control[];
  entries: Control[][];
  add: () => void;
  remove: () => void;
};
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
  const templates: SettingsItem[] = [];
  const rules: SettingsItem[] = [];
  const remove = (run: () => void): Control => ({
    kind: "action",
    label: t("forum.remove"),
    active: false,
    run,
    mode: "remove",
  });
  const toggle = (label: string, run: () => void, active: boolean): Control => ({
    kind: "action",
    label,
    run,
    active,
    mode: "toggle",
  });
  const validTags = tags.length <= 128 && tags.every((tag) => tag.length <= 48);
  for (const template of draft.templates) {
    const change = (patch: Partial<ForumTemplate>) =>
      set({ ...draft, templates: replace(draft.templates, { ...template, ...patch }) });
    const fields = template.fields;
    const invalid =
      !template.name.trim() ||
      template.name.trim().length > 80 ||
      fields.length > 24 ||
      !fields.length ||
      fields.some((x) => !x.label.trim() || x.label.trim().length > 80);
    templates.push({
      id: template.id,
      name: template.name,
      error: invalid ? t("forum.invalidTemplate") : undefined,
      rows: [[text(t("forum.name"), template.name, (name) => change({ name }))]],
      entries: fields.map((field) => [
        text(t("forum.field"), field.label, (label) => change({ fields: replace(fields, { ...field, label }) })),
        toggle(
          t("forum.required"),
          () => change({ fields: replace(fields, { ...field, required: !field.required }) }),
          field.required,
        ),
        remove(() => change({ fields: fields.filter((x) => x !== field) })),
      ]),
      add: () => change({ fields: [...fields, { id: newId(), label: "", required: true }] }),
      remove: () => set({ ...draft, templates: draft.templates.filter((x) => x !== template) }),
    });
  }
  const addTemplate = () =>
    set({
      ...draft,
      templates: [...draft.templates, { id: newId(), name: "", fields: [{ id: newId(), label: "", required: true }] }],
    });
  for (const rule of draft.rules) {
    const change = (patch: Partial<ForumRule>) => set({ ...draft, rules: replace(draft.rules, { ...rule, ...patch }) });
    const condition = (key: keyof ForumRule["conditions"], options: Option[]) =>
      pick(t(`forum.${key}`), rule.conditions[key] ?? "", [all, ...options], (value) =>
        change({ conditions: { ...rule.conditions, [key]: value || undefined } }),
      );
    let invalid = Boolean(
      !rule.name.trim() ||
        rule.name.trim().length > 80 ||
        rule.actions.length > 8 ||
        !rule.actions.length ||
        (rule.conditions.templateId && !draft.templates.some((x) => x.id === rule.conditions.templateId)),
    );
    const rows = [
      [
        text(t("forum.name"), rule.name, (name) => change({ name })),
        toggle(t("forum.enabled"), () => change({ enabled: !rule.enabled }), rule.enabled),
      ],
      [
        pick(t("forum.event"), rule.event, named(["created", "updated", "resolved", "replied"]), (event) =>
          change({ event: event as ForumRule["event"] }),
        ),
      ],
    ];
    const conditions = [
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
    ];
    const entries: Control[][] = [];
    for (const a of rule.actions) {
      const controls: Control[] = [];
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
          if (!a.agentId) invalid = true;
          controls.push(
            pick(t("forum.ai"), a.agentId, [none, ...agents], (agentId) => changeAction({ ...a, agentId })),
          );
          break;
        case "tag":
          if (!a.tag.trim() || a.tag.trim().length > 48) invalid = true;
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
      entries.push(controls);
    }
    rules.push({
      id: rule.id,
      name: rule.name,
      rows,
      conditions,
      entries,
      error: invalid ? t("forum.invalidRule") : undefined,
      remove: () => set({ ...draft, rules: draft.rules.filter((x) => x !== rule) }),
      add: () => change({ actions: [...rule.actions, { type: "priority", priority: "high" }] }),
    });
  }
  const addRule = () =>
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
    });
  const error = !validTags
    ? t("forum.tagsHint")
    : (templates.find((x) => x.error)?.error ?? rules.find((x) => x.error)?.error);
  return {
    raw,
    setRaw,
    tags,
    templates,
    rules,
    addTemplate,
    addRule,
    error,
    valid: !error && templates.length <= 20 && rules.length <= 32,
    submit: () => f.save.mutate({ tags, templates: draft.templates, rules: draft.rules }, { onSuccess: close }),
  };
}
