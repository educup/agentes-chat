import {
  type AgentSection,
  type AgentTab as BaseTab,
  isAgentTab as known,
  agentSearch as parse,
  shownAgentTab as shown,
} from "@agenteschat/client/lib/agent-edit";
import { type RoleTab as BaseRoleTab, isRoleTab as knownRole } from "@agenteschat/client/lib/roles";

export type AgentTab = BaseTab | "tools";
export type RoleTab = BaseRoleTab | "tools";
export const isRoleTab = (value: unknown): value is RoleTab => value === "tools" || knownRole(value);
export const isAgentTab = (value: unknown): value is AgentTab => value === "tools" || known(value);
export function agentSearch(
  search: Record<string, unknown>,
): Omit<ReturnType<typeof parse>, "tab"> & { tab?: AgentTab } {
  const parsed = parse(search);
  return { ...parsed, tab: search.tab === "tools" ? ("tools" as const) : parsed.tab };
}
export const shownAgentTab = (tab: AgentTab, section: AgentSection | undefined, personal: boolean) =>
  tab === "tools" ? tab : shown(tab, section, personal);
