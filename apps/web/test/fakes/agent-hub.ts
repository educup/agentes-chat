import type { AgentHubApi, HubDetail } from "@agenteschat/client";

export function fakeHub(): AgentHubApi {
  const state = new Map<string, HubDetail>();
  const get = async (org: string, id: string) => {
    const key = JSON.stringify([org, id]);
    let data = state.get(key);
    if (!data) {
      data = {
        enabled: false,
        revision: 0,
        policyVersion: 0,
        delivery: "poll",
        proposedUrl: null,
        roles: [],
        tools: [],
        rules: [],
        activity: [],
      };
      state.set(key, data);
    }
    return structuredClone(data);
  };
  const put = async (org: string, id: string, patch: Partial<HubDetail>) => {
    const data = await get(org, id);
    const next = { ...data, ...patch, policyVersion: data.policyVersion + 1 };
    state.set(JSON.stringify([org, id]), next);
    return structuredClone(next);
  };
  return {
    get,
    enroll: (org, id, enabled) => put(org, id, { enabled }),
    discover: get,
    verify: get,
    sync: get,
    save: async (org, id, input) => {
      const data = await get(org, id);
      if (input.policyVersion !== data.policyVersion) throw new Error("revision_conflict");
      return put(org, id, {
        rules: input.rules,
        tools: data.tools.map((x) => ({ ...x, active: input.activeBindingIds.includes(x.bindingId) })),
      });
    },
    simulate: async () => ({ decision: "deny", reason: "no_rule", roleIds: [] }),
  };
}
