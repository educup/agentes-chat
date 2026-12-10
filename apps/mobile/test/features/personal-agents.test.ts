import { describe, expect, test } from "bun:test";
import type { MentionFind } from "@agenteschat/client/lib/directory";
import { mentionsReader } from "@agenteschat/client/lib/everyone";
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

describe("a mention in a message: one resolver, one directory (chip, fold, row, unread)", () => {
  type A = {
    id: string;
    name: string;
    handle: string;
    scope?: "workspace" | "personal";
    previousHandles?: string[];
    cededHandles?: string[];
    former?: string;
    listed?: boolean;
  };
  type P = { userId: string; name?: string; handle?: string; joinedAt?: string };
  /** The directory as the phone builds it (`Directory.mentionFind`): live and former agents, people, ceded handles. */
  const directory = (live: A[], former: A[] = [], people: P[] = []): MentionFind<A, P> => {
    const byId = new Map(live.map((a) => [a.id, a]));
    const gone = new Map(former.map((a) => [a.id, a]));
    const byHandle = new Map(live.filter((a) => a.scope !== "personal").map((a) => [a.handle, a]));
    return {
      live: (id) => byId.get(id),
      any: (id) => byId.get(id) ?? gone.get(id),
      shared: (h) => byHandle.get(h),
      person: (h) => people.find((p) => p.handle === h),
      ceded: new Set([...live, ...former].flatMap((a) => a.cededHandles ?? [])),
    };
  };

  test("two stored agents swap a handle: the one that had it when written keeps it (chip and fold)", () => {
    // `@dot @helper` stored Ana's Dot and Helper; since, Dot gave @dot up and Helper took it.
    const dot = { id: "p1", name: "Dot", handle: "dot-2", scope: "personal" as const, cededHandles: ["dot"] };
    const helper = {
      id: "w2",
      name: "Helper",
      handle: "dot",
      scope: "workspace" as const,
      previousHandles: ["helper"],
    };
    const find = directory([dot, helper]);
    const message = { mentionedAgentIds: ["p1", "w2"], mentionedUserIds: [] };
    expect(mentionHitIn("dot", message, find)?.agent?.id).toBe("p1");
    expect(mentionHitIn("helper", message, find)?.agent?.id).toBe("w2");
    expect(mentionedAgentIn("dot", { mentionedAgentIds: ["p1", "w2"] }, find)?.id).toBe("p1");
    // A later @dot stored Helper alone: Helper.
    expect(mentionedAgentIn("dot", { mentionedAgentIds: ["w2"] }, find)?.id).toBe("w2");
  });

  test("someone else's archived personal agent, as a member saw it: by its name, with nothing to open", () => {
    const stub = { id: "p9", name: "Lia", handle: "lia", listed: false, former: "archived" };
    const find = directory([], [stub]);
    const hit = mentionHitIn("lia", { mentionedAgentIds: ["p9"], mentionedUserIds: [] }, find);
    expect(hit?.agent?.name).toBe("Lia");
    expect(hit?.agent ? hit.live : null).toBe(false);
    expect(mentionShownText(hit, "@lia", (a) => a.name)).toBe("@Lia");
    // Nothing to fold toward either.
    expect(mentionedAgentIn("lia", { mentionedAgentIds: ["p9"] }, find)).toBeUndefined();
  });

  test("per token: a personal agent it stored and someone outside the conversation in one message keep their chips", () => {
    const dot = { id: "p1", name: "Dot", handle: "dot", scope: "personal" as const };
    const joao = { userId: "u-joao", name: "João", handle: "joao", joinedAt: "2026-01-01T00:00:00.000Z" };
    const find = directory([dot], [], [joao]);
    const message = { mentionedAgentIds: ["p1"], mentionedUserIds: [], createdAt: "2026-06-01T00:00:00.000Z" };
    expect(mentionHitIn("dot", message, find)?.agent?.id).toBe("p1");
    expect(mentionHitIn("joao", message, find)).toEqual({ person: joao });
    // João joined after it was written: plain.
    expect(mentionHitIn("joao", { ...message, createdAt: "2025-12-01T00:00:00.000Z" }, find)).toBeNull();
  });

  test("a legacy ceded handle: the chip is plain and the row isn't a mention of me, alike", () => {
    // João's Dot gave @walter up to Walter (me); an older server's message stored nothing.
    const dot = { id: "p1", name: "Dot", handle: "dot", scope: "personal" as const, cededHandles: ["walter"] };
    const walter = { userId: "u-walter", name: "Walter", handle: "walter" };
    const find = directory([dot], [], [walter]);
    const legacy = { body: "@walter oi" };
    expect(mentionHitIn("walter", legacy, find)).toBeNull();
    expect(mentionsReader(legacy, "walter", find, "u-walter")).toBe(false);
    // Not ceded: my chip and my row, alike.
    const plain = directory([], [], [walter]);
    expect(mentionHitIn("walter", legacy, plain)).toEqual({ person: walter });
    expect(mentionsReader(legacy, "walter", plain, "u-walter")).toBe(true);
  });

  test("a person's @: the one it stored, else the holder now (outside the conversation, its author)", () => {
    const joao = { userId: "u-joao", name: "João", handle: "joao", joinedAt: "2026-06-01T00:00:00.000Z" };
    const find = directory([], [], [joao]);
    const read = (stored?: string[], createdAt?: string) =>
      mentionHitIn(
        "joao",
        { mentionedAgentIds: [], ...(stored ? { mentionedUserIds: stored } : {}), ...(createdAt ? { createdAt } : {}) },
        find,
      );
    expect(read(["u-joao"])).toEqual({ person: joao });
    expect(read([])).toEqual({ person: joao });
    expect(read([], "2026-01-01T00:00:00.000Z")).toBeNull();
    expect(read(undefined)).toEqual({ person: joao });
  });

  test("a legacy @ whose holder joined later: no chip, no row and no unread mention, alike", () => {
    // An older server's message (no stored people), written before Walter (me) joined: @walter named someone else.
    const walter = { userId: "u-walter", name: "Walter", handle: "walter", joinedAt: "2026-06-01T00:00:00.000Z" };
    const find = directory([], [], [walter]);
    const legacy = { body: "@walter oi", createdAt: "2026-01-01T00:00:00.000Z" };
    expect(mentionHitIn("walter", legacy, find)).toBeNull();
    expect(mentionsReader(legacy, "walter", find, "u-walter")).toBe(false);
    // Written after he joined: chip, row and unread agree it's his.
    const later = { ...legacy, createdAt: "2026-07-01T00:00:00.000Z" };
    expect(mentionHitIn("walter", later, find)).toEqual({ person: walter });
    expect(mentionsReader(later, "walter", find, "u-walter")).toBe(true);
  });

  test("the fold reads the whole message as the chip does, and only a live agent folds", () => {
    const ada = { id: "w1", name: "Ada", handle: "ada", scope: "workspace" as const };
    const lia = { id: "p9", name: "Lia", handle: "lia", listed: false, former: "archived" };
    const find = directory([ada], [lia]);
    for (const [handle, message] of [
      ["ada", { mentionedAgentIds: ["w1"], mentionedUserIds: [], createdAt: "2026-07-01T00:00:00.000Z" }],
      ["ada", { mentionedAgentIds: [], mentionedUserIds: [] }],
      ["lia", { mentionedAgentIds: ["p9"], mentionedUserIds: [] }],
    ] as const) {
      const chip = mentionHitIn(handle, message, find);
      const fold = mentionedAgentIn(handle, message, find);
      expect(fold?.id).toBe(chip?.agent && "live" in chip && chip.live ? chip.agent.id : undefined);
    }
    expect(mentionedAgentIn("lia", { mentionedAgentIds: ["p9"] }, find)).toBeUndefined();
  });

  test("names the agent the message stored, else the shared one", () => {
    const find = directory([team, anas, brunos]);
    expect(mentionedAgentIn("dot", { mentionedAgentIds: ["p1"] }, find)?.id).toBe("p1");
    expect(mentionedAgentIn("@dot", { mentionedAgentIds: [] }, find)?.id).toBe("w1");
    expect(mentionedAgentIn("lia", null, find)).toBeUndefined();
  });

  test("an archived agent's @ reads its name, never the token another agent may hold now", () => {
    const beatriz = { id: "gone-b", name: "Beatriz", handle: "bia", former: "archived" };
    const bianca = { id: "w2", name: "Bianca", handle: "bia", scope: "workspace" as const };
    const find = directory([bianca], [beatriz]);
    const hit = mentionHitIn("bia", { mentionedAgentIds: ["gone-b"], mentionedUserIds: [] }, find);
    expect(mentionShownText(hit, "@bia", (a) => a.name)).toBe("@Beatriz");
    expect(mentionedAgentIn("bia", { mentionedAgentIds: ["gone-b"] }, find)).toBeUndefined();
    expect(mentionedAgentIn("bia", { mentionedAgentIds: [] }, find)?.id).toBe("w2");
    const ada = { id: "a1", name: "Ada", handle: "ada" };
    expect(mentionShownText({ agent: ada, live: true }, "@ada", (a) => a.name)).toBe("@ada");
    expect(mentionShownText({ agent: ada, live: true }, "@ada", () => "Ada (de Ana)")).toBe("@Ada (de Ana)");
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
