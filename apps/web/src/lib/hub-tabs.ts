import {agentSearch as parse, isAgentTab as known, shownAgentTab as shown,type AgentSection,type AgentTab as BaseTab} from "@agenteschat/client/lib/agent-edit";
import {isRoleTab as knownRole,type RoleTab as BaseRoleTab} from "@agenteschat/client/lib/roles";

export type AgentTab=BaseTab|"tools";
export type RoleTab=BaseRoleTab|"tools";
export const isRoleTab=(value:unknown):value is RoleTab=>value==="tools"||knownRole(value);
export const isAgentTab=(value:unknown):value is AgentTab=>value==="tools"||known(value);
export function agentSearch(search:Record<string,unknown>){
 const parsed=parse(search);
 return {...parsed,tab:search.tab==="tools"?"tools" as const:parsed.tab};
}
export const shownAgentTab=(tab:AgentTab,section:AgentSection|undefined,personal:boolean)=>tab==="tools"?tab:shown(tab,section,personal);
