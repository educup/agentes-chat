import type { HubDecision, HubDetail, HubRule } from "@agenteschat/client";

export type Choice = HubDecision | "none";
export type Scope = Pick<HubRule, "roleId" | "context" | "channelId">;

export const matches = (rule: HubRule, scope: Scope) =>
  rule.roleId === scope.roleId &&
  rule.context === scope.context &&
  (rule.channelId ?? null) === (scope.channelId ?? null);

export function assign(rules: HubRule[], scope: Scope, ids: string[], choice: Choice) {
  const selected = new Set(ids);
  const next = rules.filter((r) => !(matches(r, scope) && selected.has(r.bindingId)));
  if (choice !== "none") for (const bindingId of selected) next.push({ ...scope, bindingId, decision: choice });
  return next;
}

export function copyRules(rules: HubRule[], from: string, to: string) {
  if (!from || !to || from === to) return rules;
  return [
    ...rules.filter((r) => r.roleId !== to),
    ...rules.filter((r) => r.roleId === from).map((r) => ({ ...r, roleId: to })),
  ];
}

const identity = (r: HubRule) => JSON.stringify([r.bindingId, r.roleId, r.context, r.channelId ?? null]);

export function changes(base: HubDetail, rules: HubRule[], active: Set<string>) {
  const before = new Map(base.rules.map((r) => [identity(r), r]));
  const after = new Map(rules.map((r) => [identity(r), r]));
  return {
    tools: base.tools.filter((x) => x.active !== active.has(x.bindingId)),
    rules: [...new Map([...before, ...after])].flatMap(([key, rule]) => {
      const was: Choice = before.get(key)?.decision ?? "none";
      const next: Choice = after.get(key)?.decision ?? "none";
      return was === next ? [] : [{ key, rule, was, next }];
    }),
  };
}

export function manifestUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    if (url.pathname === "/" && !url.search) url.pathname = "/.well-known/agent-card.json";
    return url.href;
  } catch {
    return null;
  }
}

/** The suggested scope points to a real grant, including case rules tied to a specific channel. */
export function defaultScope(rules: HubRule[], roleId: string): Scope {
  const rule = rules.find((r) => r.roleId === roleId);
  return { roleId, context: rule?.context ?? "any", channelId: rule?.channelId ?? null };
}

export function withActive(active: Set<string>, ids: Iterable<string>, on: boolean) {
  const next = new Set(active);
  for (const id of ids) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}

type Tool = HubDetail["tools"][number];
export type Filter = Choice | "all" | "on" | "off" | "pendingChanges" | "differentRules";

export function groupTools(tools: Tool[]) {
  const groups = new Map<string, { source: Tool["source"]; prefix: string; tools: Tool[] }>();
  for (const tool of tools) {
    const prefix = tool.name.split(".").slice(0, -1).join(".");
    const key = `${tool.source}/${prefix}`;
    const group = groups.get(key) ?? { source: tool.source, prefix, tools: [] };
    group.tools.push(tool);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}

export function filterTools(
  tools: Tool[],
  criteria: {
    search: string;
    source: string;
    effect: string;
    filter: Filter;
    active: Set<string>;
    changed: Set<string>;
    selected: Map<string, Choice>;
    comparison: Map<string, Choice>;
  },
) {
  const { search, source, effect, filter, active, changed, selected, comparison } = criteria;
  const words = search.toLowerCase().trim().split(/\s+/);
  return tools.filter((tool) => {
    const id = tool.bindingId;
    if (source !== "all" && source !== tool.source) return false;
    if (effect !== "all" && effect !== tool.effect) return false;
    const text = [tool.title, tool.name, tool.description].join(" ").toLowerCase();
    if (!words.every((word) => text.includes(word))) return false;
    switch (filter) {
      case "all":
        return true;
      case "on":
        return active.has(id);
      case "off":
        return !active.has(id);
      case "pendingChanges":
        return changed.has(id);
      case "differentRules":
        return selected.get(id) !== comparison.get(id);
      default:
        return (selected.get(id) ?? "none") === filter;
    }
  });
}
