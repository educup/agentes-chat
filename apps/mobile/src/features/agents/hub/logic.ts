import type { Agent, HubDetail, HubRule } from "@agenteschat/client";
import { ownPersonalAgent } from "@agenteschat/client/lib/personal-agents";

export function matchesScope(agent: Agent, scope: string, me: string | null) {
  if (scope === "mine") return ownPersonalAgent(agent, me);
  if (scope === "shared") return agent.scope !== "personal";
  return true;
}

export function managesConnection(agent: Agent, me: string | null, manages: boolean) {
  return (
    !agent.factsOnly &&
    agent.seesDetails !== false &&
    (agent.scope === "personal" ? ownPersonalAgent(agent, me) : manages)
  );
}

export function httpsAddress(value: string) {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export type Draft = Pick<HubDetail, "rules"> & { activeBindingIds: string[] };
export const policy = (data: HubDetail): Draft => ({
  rules: data.rules,
  activeBindingIds: data.tools.filter((tool) => tool.active).map((tool) => tool.bindingId),
});

export type Target = Omit<HubRule, "decision">;
export const ruleKey = (r: Target) => JSON.stringify([r.bindingId, r.roleId, r.context, r.channelId || null]);
export function changeRules(draft: Draft, targets: Target[], decision: HubRule["decision"] | "none"): Draft {
  const selected = new Set(targets.map(ruleKey));
  const rules = draft.rules.filter((r) => !selected.has(ruleKey(r)));
  if (decision !== "none") for (const target of targets) rules.push({ ...target, decision });
  return { ...draft, rules };
}

export function copyRole(draft: Draft, from: string, to: string): Draft {
  const copies = draft.rules.filter((r) => r.roleId === from).map((r) => ({ ...r, roleId: to }));
  return { ...draft, rules: [...draft.rules.filter((r) => r.roleId !== to), ...copies] };
}

export function differences(before: Draft, after: Draft) {
  const old = new Map(before.rules.map((r) => [ruleKey(r), r]));
  const next = new Map(after.rules.map((r) => [ruleKey(r), r]));
  const rules = [...new Set([...old.keys(), ...next.keys()])].flatMap((key) => {
    const a = old.get(key),
      b = next.get(key);
    const rule = b ?? a;
    return rule && a?.decision !== b?.decision
      ? [{ key, rule, from: a?.decision ?? "none", to: b?.decision ?? "none" }]
      : [];
  });
  const active = new Set(after.activeBindingIds);
  const saved = new Set(before.activeBindingIds);
  const bindings = [...new Set([...active, ...saved])].filter((id) => active.has(id) !== saved.has(id));
  return { rules, bindings, dirty: rules.length + bindings.length > 0 };
}
