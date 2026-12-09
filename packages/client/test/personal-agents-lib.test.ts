import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AppNotification } from "../src/api/types";
import { agentDisplayName } from "../src/lib/audience";
import { agentsByAnyHandle, mentionTarget } from "../src/lib/directory";
import { personalAgentNoticeLine } from "../src/lib/personal-agents";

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
