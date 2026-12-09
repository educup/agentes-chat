import { describe, expect, test } from "bun:test";
import { editableFields } from "../../src/features/agents/edit";
import { personalProfileParts, profileReads, usageScreenOf } from "../../src/features/agents/logic";
import { personalFormState } from "../../src/features/agents/new-agent";
import { keyChecker, offersKeyNow } from "../../src/features/ai/logic";
import { mentionedAgentIn, mentionHitIn, mentionShownText } from "../../src/features/chat/logic";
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
    // The row shows the archived one by its name, with nothing to open, from every agent the reader knows of.
    const bia = { id: "gone-bia", name: "Bia", handle: "bia", former: "archived" };
    const hit = mentionHitIn(
      "bia",
      { mentionedAgentIds: ["gone-bia"], mentionedUserIds: [] },
      live as Map<string, typeof bianca | typeof bia>,
      (id) => (id === bia.id ? bia : live.get(id)),
      new Map<string, { userId: string }>(),
    );
    expect(hit?.agent?.name).toBe("Bia");
    expect(hit?.agent ? hit.live : null).toBe(false);
  });

  test("an archived agent's @ reads its name, never the token another agent may hold now", () => {
    const beatriz = { id: "gone-b", name: "Beatriz", handle: "bia", former: "archived" };
    const hit = mentionHitIn(
      "bia",
      { mentionedAgentIds: ["gone-b"], mentionedUserIds: [] },
      new Map<string, typeof beatriz>(),
      (id) => (id === beatriz.id ? beatriz : undefined),
      new Map<string, { userId: string }>(),
    );
    expect(mentionShownText(hit, "@bia", (a) => a.name)).toBe("@Beatriz");
    // A live agent as typed; someone else's personal agent with whose it is.
    const ada = { id: "a1", name: "Ada", handle: "ada" };
    expect(mentionShownText({ agent: ada, live: true }, "@ada", (a) => a.name)).toBe("@ada");
    expect(mentionShownText({ agent: ada, live: true }, "@ada", () => "Ada (de Ana)")).toBe("@Ada (de Ana)");
    expect(mentionShownText(null, "@x", () => "")).toBe("@x");
  });

  test("a person's @: the one it stored, else the holder now (outside the conversation, its author)", () => {
    const joao = { userId: "u-joao", name: "João", handle: "joao", joinedAt: "2026-06-01T00:00:00.000Z" };
    const people = new Map([["joao", joao]]);
    const none = new Map<string, { id: string; handle: string }>();
    const read = (stored?: string[], createdAt?: string) =>
      mentionHitIn(
        "joao",
        { mentionedAgentIds: [], ...(stored ? { mentionedUserIds: stored } : {}), ...(createdAt ? { createdAt } : {}) },
        none,
        () => undefined,
        people,
      );
    expect(read(["u-joao"])).toEqual({ person: joao });
    // Not stored (someone outside the conversation, or the author's own @): its chip stays.
    expect(read([])).toEqual({ person: joao });
    // João joined after it was written: plain.
    expect(read([], "2026-01-01T00:00:00.000Z")).toBeNull();
    // A message from an older server stored nobody: the words, as before.
    expect(read(undefined)).toEqual({ person: joao });
  });

  test("a handle a personal agent gave up names it in the chip and the fold of messages that stored it, its holder after", () => {
    // Ana's Dot had @dot; the workspace took @dot for its own Dot and Ana's is @dot-2 now.
    const anas = { id: "p1", name: "Dot", handle: "dot-2", scope: "personal" as const, cededHandles: ["dot"] };
    const teams = { id: "w9", name: "Dot do time", handle: "dot", scope: "workspace" as const };
    const live = new Map<string, typeof anas | typeof teams>([
      [anas.id, anas],
      [teams.id, teams],
    ]);
    const shared = new Map<string, typeof anas | typeof teams>([["dot", teams]]);
    const people = new Map<string, { userId: string }>();
    // An old message stored Ana's Dot: its chip and its fold are hers, by its history.
    const old = { mentionedAgentIds: ["p1"], mentionedUserIds: [] };
    expect(mentionHitIn("dot", old, live, (id) => live.get(id), people)?.agent?.id).toBe("p1");
    expect(mentionedAgentIn("dot", ["p1"], live, shared)?.id).toBe("p1");
    // A new one stored the team's Dot (or nothing): the team's.
    expect(mentionHitIn("dot", { mentionedAgentIds: ["w9"] }, live, (id) => live.get(id), people)?.agent?.id).toBe(
      "w9",
    );
    expect(mentionedAgentIn("dot", [], live, shared)?.id).toBe("w9");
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

  test("the restricted profile asks for nothing private and purges what was prefetched", () => {
    const others = profileReads(personalProfileParts({ scope: "personal", ownerUserId: "ana" }, "walter"), true, {
      decides: true,
    });
    expect(others).toEqual({
      access: false,
      othersAccess: false,
      browser: false,
      mailboxes: false,
      forYou: false,
      aboutMe: false,
      computer: false,
      performance: false,
      forget: true,
    });
    // Its owner, and a workspace agent to who sees its details: everything, nothing forgotten.
    const mine = profileReads(personalProfileParts({ scope: "personal", ownerUserId: "ana" }, "ana"), true, {
      decides: true,
    });
    expect(mine).toEqual({
      access: true,
      othersAccess: true,
      browser: true,
      mailboxes: true,
      forYou: true,
      aboutMe: true,
      computer: true,
      performance: true,
      forget: false,
    });
    // Others' personal connections on it only for who may take them off.
    expect(profileReads(personalProfileParts({ scope: "workspace" }, "walter"), true, {}).othersAccess).toBe(false);
    // Not known yet: nothing asked, nothing forgotten.
    expect(profileReads(personalProfileParts(undefined, "ana"), true)).toMatchObject({ forYou: false, forget: false });
  });
});

describe("someone else's personal agent's usage (ADR 0283 §9)", () => {
  test("its usage screen, reached by its address, asks nothing and says it is its owner's", () => {
    const dot = { scope: "personal", ownerUserId: "ana" };
    expect(usageScreenOf(personalProfileParts(dot, "walter"))).toBe("ownerOnly");
    expect(usageScreenOf(personalProfileParts(dot, "ana"))).toBe("usage");
    expect(usageScreenOf(personalProfileParts(undefined, "ana"))).toBe("waiting");
  });
});

describe("Connect an AI's key, for whom the flow is now (ADR 0283 §8)", () => {
  test("the phone checks the agent picked on a plan's page, an unknown address and an agent archived meanwhile", () => {
    const admin = { permissions: ["manage_credentials"] };
    const ada = { id: "ada", scope: "workspace" as const, ownerUserId: "walter" };
    const dot = { id: "dot", scope: "personal" as const, ownerUserId: "walter" };
    const live = new Map([ada, dot].map((a) => [a.id, a]));
    const keyFor = keyChecker(admin, (id) => live.get(id), "ada");
    expect(keyFor()).toBe(true);
    expect(keyFor("dot")).toBe(false);
    expect(keyChecker(admin, (id) => live.get(id), "gone")()).toBe(false);
    expect(keyChecker(admin, (id) => live.get(id), undefined)("dot")).toBe(false);
    // Archived while the flow is open: the next check (the save's too) reads the directory without it.
    live.delete("ada");
    expect(keyFor()).toBe(false);
  });
});

describe("Connect an AI's plan wait (ADR 0283 §8)", () => {
  test("offers using a key meanwhile only where a key may be added", () => {
    expect(offersKeyNow({ state: "offline" }, false)).toBe(true);
    expect(offersKeyNow({ state: "offline" }, false, false)).toBe(false);
    expect(offersKeyNow({ state: "missing" }, false, false)).toBe(false);
  });
});
