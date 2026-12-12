import { describe, expect, test } from "bun:test";
import type { Agent, HubTool } from "@agenteschat/client";
import {
  allTools,
  changeRules,
  type Draft,
  differences,
  filterCatalog,
  filterDirectory,
  ruleKey,
  setActivity,
} from "../../src/features/agents/hub/logic";
import { mayCreate } from "../../src/features/new/logic";

describe("agent directory", () => {
  const agents = [
    { name: "Assistant", handle: "north", role: "Research", scope: "personal", ownerUserId: "me" },
    { name: "Assistant", handle: "other", role: "Research", scope: "personal", ownerUserId: "other" },
    { name: "Helpdesk", handle: "help", role: "Customer Support", scope: "workspace", ownerUserId: "me" },
  ] as Agent[];
  test("scope is independent of owning a shared agent", () => {
    expect(filterDirectory(agents, "mine", "me", " assistant ")).toEqual([agents[0]]);
    expect(filterDirectory(agents, "mine", null, "")).toEqual([]);
    expect(filterDirectory(agents, "shared", "me", "support")).toEqual([agents[2]]);
    expect(filterDirectory(agents, "all", "me", "@NORTH")).toEqual([agents[0]]);
    expect(filterDirectory(agents.slice(1), "all", "me", "@north")).toEqual([]);
  });
  test("a member can create a personal agent from the empty directory only when supported", () => {
    const member = { permissions: ["read"] };
    expect(mayCreate(member, "agent", { personalAgents: true })).toBe(true);
    expect(mayCreate(member, "agent", { personalAgents: false })).toBe(false);
    expect(mayCreate({ ...member, deletion: {} }, "agent", { personalAgents: true })).toBe(false);
  });
});

describe("large tool catalogs", () => {
  const tools = Array.from(
    { length: 2000 },
    (_, n): HubTool => ({
      bindingId: String(n),
      name: `case_${n}`,
      title: `Ticket ${n}`,
      description: "Customer support",
      source: n % 2 ? "workspace" : "agent",
      effect: n % 4 ? "read" : "write",
      active: false,
      inputSchema: {},
      revision: 1,
      syncedAt: "",
    }),
  );
  const before: Draft = { rules: [], activeBindingIds: ["0"] };
  test("compound filters cover the full catalog and changes stay scoped", () => {
    const visible = filterCatalog(
      tools,
      {
        ...allTools,
        search: "CUSTOMER  case_",
        source: "agent",
        effect: "write",
        status: "inactive",
        decision: "none",
      },
      new Set(["0"]),
      new Set(),
      (id) => (id === "4" ? "deny" : "none"),
    );
    expect(visible).toHaveLength(498);
    expect(visible.at(-1)?.name).toBe("case_1996");
    const targets = visible.map(({ bindingId }) => ({
      bindingId,
      roleId: "r",
      context: "case" as const,
      channelId: "alpha",
    }));
    const first = changeRules(before, targets, "approve");
    const second = changeRules(
      first,
      targets.map((t) => ({ ...t, channelId: "beta" })),
      "deny",
    );
    const after = changeRules(second, targets, "none");
    expect(after.rules.map(ruleKey)).toEqual(targets.map((t) => ruleKey({ ...t, channelId: "beta" })));
    expect(after.activeBindingIds).toEqual(["0"]);
    expect(differences(second, after).rules).toHaveLength(498);
  });
  test("global activation deduplicates, preserves role rules and highlights changed tools only", () => {
    const draft = changeRules(before, [{ bindingId: "3", roleId: "reader", context: "dm" }], "allow");
    const enabled = setActivity(draft, ["0", "1", "1", "2"], true);
    expect(enabled.activeBindingIds).toEqual(["0", "1", "2"]);
    const disabled = setActivity(enabled, ["1"], false);
    expect(disabled.rules).toEqual(draft.rules);
    const diff = differences(before, disabled);
    const changed = new Set([...diff.bindings, ...diff.rules.map((x) => x.rule.bindingId)]);
    const visible = filterCatalog(
      tools,
      { ...allTools, status: "changed" },
      new Set(disabled.activeBindingIds),
      changed,
      () => "none",
    );
    expect(visible.map((x) => x.bindingId)).toEqual(["2", "3"]);
  });
});
