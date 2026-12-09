import { describe, expect, test } from "bun:test";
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
    });
    expect(personalProfileParts(dot, "ana")).toEqual({
      memory: true,
      runCalendar: true,
      alwaysApproved: true,
      work: true,
    });
    expect(personalProfileParts({ scope: "workspace", ownerUserId: "ana" }, "walter").alwaysApproved).toBe(true);
  });
});

describe("Connect an AI's plan wait (ADR 0283 §8)", () => {
  test("offers using a key meanwhile only where a key may be added", () => {
    expect(offersKeyNow({ state: "offline" }, false)).toBe(true);
    expect(offersKeyNow({ state: "offline" }, false, false)).toBe(false);
    expect(offersKeyNow({ state: "missing" }, false, false)).toBe(false);
  });
});
