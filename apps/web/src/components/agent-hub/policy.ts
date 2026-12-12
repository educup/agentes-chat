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
