import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { editableFields } from "../../src/features/agents/edit";
import { personalProfileParts } from "../../src/features/agents/logic";
import { personalFormState } from "../../src/features/agents/new-agent";
import { offersKeyNow } from "../../src/features/ai/logic";
import { mentionedAgentIn } from "../../src/features/chat/logic";
import { mentionOptions } from "../../src/features/chat/mentions";
import { mayCreate } from "../../src/features/new/logic";

/* Personal agents on the phone (ADR 0283 §4, §12): the picker's own group, mentions by the ids a message stored, what
 * its owner edits and who makes one. */

const team = { id: "w1", name: "Dot do time", handle: "dot", scope: "workspace" as const };
const anas = { id: "p1", name: "Dot", handle: "dot", scope: "personal" as const };
const brunos = { id: "p2", name: "Lia", handle: "lia", scope: "personal" as const };
const people = [{ userId: "ana", name: "Ana", handle: "ana" }];

describe("the @ picker", () => {
  test("the writer's own personal agents come in their group after the shared rows, never someone else's", () => {
    const options = mentionOptions({
      query: "",
      agents: [team, anas, brunos],
      people,
      meId: "bruno",
      members: null,
      own: [brunos],
    });
    expect(options.map((o) => [o.id, o.own === true])).toEqual([
      ["ana", false],
      ["w1", false],
      ["p2", true],
    ]);
  });

  test("an own agent is reached anywhere: no 'outside the channel'", () => {
    const [own] = mentionOptions({
      query: "li",
      agents: [],
      people: [],
      meId: "bruno",
      members: new Set(),
      own: [brunos],
    });
    expect(own?.inChannel).toBe(true);
    expect(own?.own).toBe(true);
  });
});

describe("a mention in a message", () => {
  const byId = new Map([team, anas, brunos].map((a) => [a.id, a]));
  const shared = new Map([["dot", team]]);

  test("after the workspace took @dot, an old @dot names the personal agent it stored by its kept handle", () => {
    const ceded = { ...anas, handle: "dot-2", cededHandles: ["dot"] };
    const ids = new Map([team, ceded, brunos].map((a) => [a.id, a]));
    expect(mentionedAgentIn("dot", ["p1"], ids, shared)?.id).toBe("p1");
    expect(mentionedAgentIn("dot", [], ids, shared)?.id).toBe("w1");
  });

  test("an @ another agent took since an archived one had it is never the new one's (ADR 0283 §3)", () => {
    const bianca = { id: "w2", name: "Bianca", handle: "bia", scope: "workspace" as const };
    const live = new Map([[bianca.id, bianca]]);
    // The message stored Bia (archived since, gone from the live map): Bianca's @bia isn't that mention.
    expect(mentionedAgentIn("bia", ["gone-bia"], live, new Map([["bia", bianca]]))).toBeUndefined();
    // A message that stored nothing gone still reads the shared one.
    expect(mentionedAgentIn("bia", [], live, new Map([["bia", bianca]]))?.id).toBe("w2");
    // The row shows the archived one by its name, from every agent the reader knows of.
    const spans = readFileSync(join(import.meta.dir, "../../src/features/chat/MessageSpans.tsx"), "utf8");
    expect(spans).toContain("any: anyAgent,");
    expect(spans).toContain("mentionAt({ mentionedAgentIds: ids, mentionedUserIds: people }, handle, {");
  });

  test("names the agent the message stored, else the shared one", () => {
    expect(mentionedAgentIn("dot", ["p1"], byId, shared)?.id).toBe("p1");
    expect(mentionedAgentIn("@dot", [], byId, shared)?.id).toBe("w1");
    expect(mentionedAgentIn("lia", undefined, byId, shared)).toBeUndefined();
  });
});

describe("a personal agent's edit screen", () => {
  test("its owner edits its name, role, instructions and look; nobody else anything", () => {
    expect([...editableFields({ admin: false, owner: true, personal: true })]).toEqual([
      "name",
      "role",
      "instructions",
      "look",
    ]);
    expect(editableFields({ admin: true, owner: false, personal: true }).size).toBe(0);
  });
});

describe("who makes an agent", () => {
  const member = { permissions: ["post"] };
  test("any member of a team, on a server with personal agents", () => {
    expect(mayCreate(member, "agent")).toBe(false);
    expect(mayCreate(member, "agent", { personalAgents: true })).toBe(true);
    expect(mayCreate({ ...member, mode: "personal" }, "agent", { personalAgents: true })).toBe(false);
    expect(mayCreate({ ...member, deletion: {} }, "agent", { personalAgents: true })).toBe(false);
  });
});

describe("'Para mim' reached by its address (a deep link)", () => {
  test("shows its form only once the server said it has personal agents", () => {
    expect(personalFormState({ served: false, known: false, failed: false })).toBe("loading");
    expect(personalFormState({ served: false, known: true, failed: false })).toBe("unsupported");
    expect(personalFormState({ served: false, known: false, failed: true })).toBe("unsupported");
    expect(personalFormState({ served: true, known: true, failed: false })).toBe("form");
  });
});

describe("someone else's personal agent's profile", () => {
  test("shows no memory, run calendar or approvals for good to anyone but its owner, admins included", () => {
    const dot = { scope: "personal", ownerUserId: "ana" };
    expect(personalProfileParts(dot, "walter")).toEqual({
      memory: false,
      runCalendar: false,
      alwaysApproved: false,
      work: false,
      forget: true,
      responsible: false,
      budget: false,
    });
    expect(personalProfileParts(dot, "ana")).toEqual({
      memory: true,
      runCalendar: true,
      alwaysApproved: true,
      work: true,
      forget: false,
      responsible: false,
      budget: false,
    });
    expect(personalProfileParts({ scope: "workspace", ownerUserId: "ana" }, "walter")).toMatchObject({
      alwaysApproved: true,
      responsible: true,
      budget: true,
    });
  });

  test("asks nothing private until the agent and the reader are known, and forgets nothing meanwhile", () => {
    for (const [agent, reader] of [
      [undefined, "ana"],
      [null, "ana"],
      [{ scope: "personal", ownerUserId: "ana" }, undefined],
      [{ scope: "personal", ownerUserId: "ana" }, null],
    ] as const) {
      const parts = personalProfileParts(agent, reader);
      expect(parts.work).toBe(false);
      expect(parts.memory).toBe(false);
      expect(parts.forget).toBe(false);
    }
  });

  test("the restricted profile gates every private query on its parts and purges what was prefetched", () => {
    const screen = readFileSync(join(import.meta.dir, "../../src/features/agents/AgentProfileScreen.tsx"), "utf8");
    // Each private read takes its gate, so none is asked for on someone else's personal agent.
    for (const read of [
      "useAgentAccess(orgId, id, details && parts.work)",
      "useAgentBrowserSettings(orgId, id, details && parts.work)",
      "useAgentForYou(orgId, id, parts.work)",
      "useMemoryAboutMe(orgId, id, parts.memory)",
      "useAgentMailboxes(id, details && parts.work)",
    ])
      expect(screen).toContain(read);
    expect(screen).toContain("useForgetAgentWork(orgId, id, parts.forget)");
    // Its computer card and its kept-running list ask for its computer: only under `parts.work`.
    expect(screen).toMatch(/\{parts\.work \? \(\s*<>\s*<AgentComputerCard/);
    // The owner's view: no "Responsável" and no budget % on a personal agent.
    expect(screen).toContain("{owner && parts.responsible ? (");
    expect(screen).toContain("if (!spend || !shown.budget || !parts.budget) return null;");
    const warm = readFileSync(join(import.meta.dir, "../../src/features/links/warm.ts"), "utf8");
    expect(warm).toContain("personalProfileParts(listed, meId).work");
  });
});

describe("someone else's personal agent's usage (ADR 0283 §9)", () => {
  test("its usage screen, reached by its address, asks nothing and says it is its owner's", () => {
    const screen = readFileSync(join(import.meta.dir, "../../src/features/usage/AgentUsageScreen.tsx"), "utf8");
    expect(screen).toContain("const parts = personalProfileParts(agent, useMeId());");
    expect(screen).toContain("useAgentPlanUsage(orgId, agentId, parts.work)");
    expect(screen).toContain('<EmptyState icon="lock" title={t("errors.personalAgent.ownerOnly")} />');
  });
});

describe("Connect an AI's key, for whom the flow is now (ADR 0283 §8)", () => {
  test("the phone checks the agent picked on a plan's page, an unknown address and the save", () => {
    const flow = readFileSync(join(import.meta.dir, "../../src/features/ai/ConnectAi.tsx"), "utf8");
    expect(flow).toContain(
      "mayAddKeyNow(org, (id) => dir.agentById.get(id), { asked: [ask.agentId], target: target ?? null })",
    );
    expect(flow).toContain("const mayAddKey = keyFor(flow.pickedAgent);");
    expect(flow).toMatch(/onSaveKey=\{\(\) =>\s*\/\/[^\n]*\n\s*keyFor\(flow\.pickedAgent\) &&/);
    expect(flow).not.toContain("mayAddKeyFor(");
    const steps = readFileSync(join(import.meta.dir, "../../src/features/ai/ConnectAiSteps.tsx"), "utf8");
    expect(steps).toContain("const keyHere = props.keyFor ? props.keyFor(agentId) : props.mayAddKey;");
    expect(steps).toMatch(/<PlanPage\s+\{\.\.\.props\}\s+mayAddKey=\{keyHere\}/);
    expect(steps).toContain("<KeyPage {...props} mayAddKey={keyHere}");
  });
});

describe("Connect an AI's plan wait (ADR 0283 §8)", () => {
  test("offers using a key meanwhile only where a key may be added", () => {
    expect(offersKeyNow({ state: "offline" }, false)).toBe(true);
    expect(offersKeyNow({ state: "offline" }, false, false)).toBe(false);
    expect(offersKeyNow({ state: "missing" }, false, false)).toBe(false);
  });
});
