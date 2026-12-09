import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AiHub, AppNotification } from "../src/api/types";
import { aiChoiceRows } from "../src/lib/ai-choice";
import { agentDisplayName } from "../src/lib/audience";
import { agentsByAnyHandle, mentionTarget } from "../src/lib/directory";
import { agentGrammar } from "../src/lib/grammar";
import { takenHandles } from "../src/lib/new-agent";
import {
  othersPersonalAgent,
  ownPersonalAgent,
  ownPersonalAgents,
  personalAgentNoticeLine,
  servesPersonalAgents,
  showsAgentPart,
} from "../src/lib/personal-agents";

const t = ((key: string, o?: Record<string, unknown>) => `${key}${o ? JSON.stringify(o) : ""}`) as unknown as TFunction;

const team = { id: "w1", handle: "dot", name: "Dot do time", scope: "workspace" as const };
const anas = { id: "p1", handle: "dot", name: "Dot", scope: "personal" as const, previousHandles: ["dotty"] };
const brunos = { id: "p2", handle: "dot", name: "Dot", scope: "personal" as const };
const byId = (id: string) => [team, anas, brunos].find((a) => a.id === id);

describe("a message's @handle (ADR 0283 §4)", () => {
  test("names the agent the message stored, its current or previous handle", () => {
    expect(mentionTarget({ mentionedAgentIds: ["p1"] }, "@dot", byId)?.id).toBe("p1");
    expect(mentionTarget({ mentionedAgentIds: ["p2"] }, "dot", byId)?.id).toBe("p2");
    expect(mentionTarget({ mentionedAgentIds: ["p1"] }, "dotty", byId)?.id).toBe("p1");
  });

  test("a plain @dot with no stored agent is left to the shared maps, which never hold a personal agent", () => {
    expect(mentionTarget({ mentionedAgentIds: [] }, "dot", byId)).toBeNull();
    expect(mentionTarget({}, "dot", byId)).toBeNull();
    const shared = agentsByAnyHandle([anas, brunos, team]);
    expect(shared.get("dot")?.id).toBe("w1");
    expect(shared.get("dotty")).toBeUndefined();
    expect(agentsByAnyHandle([anas]).size).toBe(0);
  });
});

describe("a personal agent's label (ADR 0283 §7)", () => {
  const dot = { name: "Dot", scope: "personal" as const, ownerUserId: "ana", ownerName: "Ana Souza" };

  test("someone else reads whose it is; its owner just its name", () => {
    expect(agentDisplayName(t, dot, "bruno")).toBe('sidebarAgents.personalOf{"name":"Dot","owner":"Ana"}');
    expect(agentDisplayName(t, dot, "ana")).toBe("Dot");
  });

  test("a workspace agent, or one whose owner the reader doesn't know, is its name", () => {
    expect(agentDisplayName(t, { ...dot, scope: "workspace" }, "bruno")).toBe("Dot");
    expect(agentDisplayName(t, { ...dot, ownerName: null }, "bruno")).toBe("Dot");
  });
});

describe("a personal agent's notice", () => {
  const notice = (reason: string, extra: Record<string, string> = {}) =>
    ({
      kind: "personal_agent",
      source: { agentId: "p1", label: "Dot" },
      latest: { reason, ...extra },
    }) as unknown as AppNotification;

  test("says what happened to the person's own agent", () => {
    expect(personalAgentNoticeLine(t, notice("handle_ceded", { title: "dot-2", detail: "dot" }))).toBe(
      'notifications.personalAgent.handleCeded{"name":"Dot","handle":"dot-2","old":"dot"}',
    );
    expect(personalAgentNoticeLine(t, notice("held"))).toBe('notifications.personalAgent.held{"name":"Dot"}');
    expect(personalAgentNoticeLine(t, notice("released"))).toBe('notifications.personalAgent.released{"name":"Dot"}');
    expect(personalAgentNoticeLine(t, notice("deleted"))).toBe('notifications.personalAgent.deleted{"name":"Dot"}');
    expect(personalAgentNoticeLine(t, { ...notice("held"), kind: "mention" })).toBeNull();
  });
});

describe("the apps' personal agents (ADR 0283 phase 3)", () => {
  const people = [{ handle: "ana" }, { handle: "bruno" }];
  const agents = [
    { id: "w1", handle: "dot", scope: "workspace" as const, ownerUserId: null, previousHandles: ["dotty"] },
    { id: "p1", handle: "lia", scope: "personal" as const, ownerUserId: "ana", previousHandles: ["lili"] },
    { id: "p2", handle: "max", scope: "personal" as const, ownerUserId: "bruno" },
  ];

  test("a workspace agent's @ never counts a personal agent's, which cedes to it", () => {
    const shared = takenHandles(agents, people);
    expect([...shared].sort()).toEqual(["ana", "bruno", "dot", "dotty"]);
  });

  test("a personal agent's @ is its owner's namespace: shared ones, everyone words and their own others'", () => {
    const anas = takenHandles(agents, people, undefined, "ana");
    expect(anas.has("dot")).toBe(true);
    expect(anas.has("lia")).toBe(true);
    expect(anas.has("lili")).toBe(true);
    expect(anas.has("todos")).toBe(true);
    expect(anas.has("everyone")).toBe(true);
    expect(anas.has("max")).toBe(false);
    // Renaming its own keeps its handles free to it.
    expect(takenHandles(agents, people, "p1", "ana").has("lia")).toBe(false);
  });

  test("the reader's own personal agents, by name; someone else's are not theirs", () => {
    const list = [
      { name: "Zeta", scope: "personal" as const, ownerUserId: "ana" },
      { name: "Alfa", scope: "personal" as const, ownerUserId: "ana" },
      { name: "Beta", scope: "personal" as const, ownerUserId: "bruno" },
      { name: "Team", scope: "workspace" as const, ownerUserId: "ana" },
    ];
    expect(ownPersonalAgents(list, "ana").map((a) => a.name)).toEqual(["Alfa", "Zeta"]);
    expect(ownPersonalAgents(list, null)).toEqual([]);
    expect(ownPersonalAgent(list[2], "ana")).toBe(false);
    expect(othersPersonalAgent(list[2], "ana")).toBe(true);
    expect(othersPersonalAgent(list[3], "bruno")).toBe(false);
  });

  test("what a personal agent's page leaves out", () => {
    expect(showsAgentPart({ scope: "personal" }, "audience")).toBe(false);
    expect(showsAgentPart({ scope: "personal" }, "budget")).toBe(false);
    expect(showsAgentPart({ scope: "workspace" }, "audience")).toBe(true);
    expect(showsAgentPart({}, "editors")).toBe(true);
  });

  test("only a server with `api` 3 or later has them", () => {
    expect(servesPersonalAgents({ api: 3 })).toBe(true);
    expect(servesPersonalAgents({ api: 2 })).toBe(false);
    expect(servesPersonalAgents(undefined)).toBe(false);
  });

  test("its AI is its owner's plans or the workspace's key, never a named workspace key", () => {
    const key = (id: string, isDefault: boolean) =>
      ({ id, label: id, provider: "anthropic", isDefault }) as unknown as AiHub["keys"][number];
    const hub = { accounts: [], keys: [key("k1", true), key("k2", false)] } as unknown as AiHub;
    const ctx = { viewerId: "ana", current: null };
    const personal = aiChoiceRows(hub, { ...ctx, target: { kind: "newAgent", personal: true } });
    expect(personal.map((r) => [r.type, r.key])).toEqual([["workspace", "workspace"]]);
    expect(personal[0]?.apiKey?.id).toBe("k1");
    const team = aiChoiceRows(hub, { ...ctx, target: { kind: "newAgent" } });
    expect(team.map((r) => r.key)).toEqual(["key:k1", "key:k2"]);
  });
});

describe("phase 3 review", () => {
  test("its AI picker lists its owner's own plans and the workspace's key, never someone else's account", () => {
    const account = (id: string, mine: boolean) =>
      ({
        id,
        kind: "claude_code",
        mine,
        status: "active",
        machineId: "m1",
        usedBy: [],
        rights: { canUse: true },
        permissions: { use: { mode: "everyone" } },
      }) as unknown as AiHub["accounts"][number];
    const key = { id: "k1", label: "k1", provider: "anthropic", isDefault: true } as unknown as AiHub["keys"][number];
    const hub = { accounts: [account("theirs", false), account("mine", true)], keys: [key] } as unknown as AiHub;
    const rows = aiChoiceRows(hub, { viewerId: "ana", current: null, target: { kind: "newAgent", personal: true } });
    expect(rows.map((r) => r.key)).toEqual(["mine", "workspace"]);
  });

  test("a labeled name keeps the agent's own gender, not its owner's", () => {
    expect(agentGrammar("Lia (de Bruno)").context).toBe("female");
    expect(agentGrammar("Max (de Ana)").context).toBeUndefined();
    expect(agentGrammar("Lia", "Lia (de Bruno)")).toEqual({ name: "Lia (de Bruno)", context: "female" });
  });
});
