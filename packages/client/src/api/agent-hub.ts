export type HubDecision = "allow" | "approve" | "deny";
export type HubRule = {
  bindingId: string;
  roleId: string;
  decision: HubDecision;
  context: "any" | "dm" | "channel" | "case";
  channelId?: string | null;
};
export type HubTool = {
  bindingId: string;
  source: "agent" | "workspace";
  name: string;
  title: string;
  description: string;
  effect: "read" | "write" | "destructive";
  inputSchema: Record<string, unknown>;
  revision: number;
  active: boolean;
  syncedAt: string;
};
export type HubDetail = {
  enabled: boolean;
  revision: number;
  policyVersion: number;
  delivery: "poll" | "mcp_events" | "pending_verification" | "verified";
  proposedUrl: string | null;
  roles: { id: string; name: string }[];
  tools: HubTool[];
  rules: HubRule[];
  activity: { at: string; action: string; actorId: string | null; bindingId: string | null; decision: string | null }[];
};
export interface AgentHubApi {
  sync(orgId: string, agentId: string): Promise<HubDetail>;
  get(orgId: string, agentId: string): Promise<HubDetail>;
  enroll(orgId: string, agentId: string, enabled: boolean): Promise<HubDetail>;
  discover(orgId: string, agentId: string, url: string): Promise<HubDetail>;
  verify(orgId: string, agentId: string, revision: number): Promise<HubDetail & { webhookSecret?: string }>;
  save(
    orgId: string,
    agentId: string,
    input: { policyVersion: number; rules: HubRule[]; activeBindingIds: string[] },
  ): Promise<HubDetail>; // replace all
  simulate(
    orgId: string,
    agentId: string,
    input: { bindingId: string; userId: string; channelId: string; messageId?: string },
  ): Promise<{ decision: HubDecision; reason: string; roleIds: string[] }>;
}
