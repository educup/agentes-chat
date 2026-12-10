import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { keys } from "../src/api/keys";
import { forgetAgentWork } from "../src/api/queries";
import type { AiHub, AppNotification } from "../src/api/types";
import { aiChoiceRows } from "../src/lib/ai-choice";
import { agentDisplayName } from "../src/lib/audience";
import {
  agentsByAnyHandle,
  cededHandles,
  formerAgent,
  mentionAt,
  mentionChipIsReader,
  mentionedPerson,
  mentionTarget,
  storedPersonMentions,
} from "../src/lib/directory";
import { mentionsReader } from "../src/lib/everyone";
import { agentGrammar } from "../src/lib/grammar";
import { takenHandles } from "../src/lib/new-agent";
import {
  mayAddKeyFor,
  mayAddKeyNow,
  othersPersonalAgent,
  ownPersonalAgent,
  ownPersonalAgents,
  personalAgentNoticeLine,
  personalLastActiveText,
  servesPersonalAgents,
  showsAgentPart,
} from "../src/lib/personal-agents";
import { searchAuthorName } from "../src/lib/search-filters";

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

describe("a handle ceded to the shared namespace (ADR 0283 §3)", () => {
  test("an old message's @dot still names the personal agent it stored; a new one, the shared one", () => {
    const team = { id: "w1", handle: "dot", scope: "workspace" as const };
    const anas = { id: "p1", handle: "dot-2", scope: "personal" as const, cededHandles: ["dot"] };
    const byId = (id: string) => [team, anas].find((a) => a.id === id);
    expect(mentionTarget({ mentionedAgentIds: ["p1"] }, "dot", byId)?.id).toBe("p1");
    expect(mentionTarget({ mentionedAgentIds: [] }, "dot", byId)).toBeNull();
    expect(agentsByAnyHandle([team, anas]).get("dot")?.id).toBe("w1");
  });
});

describe("phase 3, second review", () => {
  test("Connect an AI adds no workspace key for a personal agent, being made or opened for", () => {
    const admin = { permissions: ["manage_credentials"] };
    expect(mayAddKeyFor(admin, [])).toBe(true);
    expect(mayAddKeyFor(admin, [], true)).toBe(false);
    expect(mayAddKeyFor(admin, [{ scope: "personal", ownerUserId: "ana" }])).toBe(false);
    expect(mayAddKeyFor(admin, [{ scope: "workspace" }, undefined])).toBe(true);
    expect(mayAddKeyFor({ permissions: [] }, [])).toBe(false);
  });

  test("an @ the message stored as an agent's is never a mention of the reader", () => {
    const dot = { id: "p1", handle: "dot-2", cededHandles: ["walter"] };
    const byId = (id: string) => (id === "p1" ? dot : undefined);
    const walter = { userId: "u-walter", handle: "walter" };
    const find = {
      live: byId,
      any: byId,
      shared: () => undefined,
      person: (h: string) => (h === "walter" ? walter : undefined),
      ceded: new Set(["walter"]),
    };
    const message = { body: "@walter resume", mentionedAgentIds: ["p1"] };
    expect(mentionsReader(message, "walter")).toBe(true);
    expect(mentionsReader(message, "walter", find, "u-walter")).toBe(false);
    // An older server's message that stored no agent: a handle a personal agent gave up is never the reader's either.
    expect(mentionsReader({ body: "@walter oi", mentionedAgentIds: [] }, "walter", find, "u-walter")).toBe(false);
    expect(
      mentionsReader(
        { body: "@walter oi", mentionedAgentIds: [] },
        "walter",
        { ...find, ceded: new Set() },
        "u-walter",
      ),
    ).toBe(true);
  });

  test("a search hit's agent author reads as the directory names it", () => {
    const names = (id: string) => (id === "p1" ? "Dot (de Ana)" : undefined);
    expect(searchAuthorName({ type: "agent", id: "p1", name: "Dot" }, names)).toBe("Dot (de Ana)");
    expect(searchAuthorName({ type: "agent", id: "x", name: "Ada" }, names)).toBe("Ada");
    expect(searchAuthorName({ type: "person", id: "p1", name: "Ana" }, names)).toBe("Ana");
    expect(searchAuthorName(null, names)).toBeUndefined();
  });
});

describe("an old message whose personal agent ceded its handle and was archived (ADR 0283 §3)", () => {
  // Ana wrote "@dot" to her Dot; the workspace took @dot for a person, and Ana archived her Dot since.
  const message = { body: "@dot resume", mentionedAgentIds: ["p1"], mentionedUserIds: [] as string[] };
  const gone = (_id: string) => undefined;
  const person = { userId: "u-dot", handle: "dot" };
  const byHandle = (h: string) => (h === "dot" ? person : undefined);
  // The directory knows @dot was given up (its archived agent's history, ADR 0283 §4).
  const ceded = new Set(["dot"]);
  const find = { live: gone, any: gone, shared: () => undefined, person: byHandle, ceded };

  test("its @dot never turns into the person who has @dot now", () => {
    expect(storedPersonMentions(message, gone)).toEqual([]);
    expect(mentionedPerson(message, "@dot", byHandle, ceded)).toBeUndefined();
    expect(mentionsReader(message, "dot", find, "u-dot")).toBe(false);
  });

  test("a person it did name still reads as them; one it didn't store reads as typed unless the server marked it plain", () => {
    const named = { ...message, mentionedUserIds: ["u-dot"] };
    expect(mentionedPerson(named, "dot", byHandle)).toBe(person);
    expect(mentionsReader(named, "dot", find, "u-dot")).toBe(true);
    const plain = { body: "@dot oi", mentionedAgentIds: [], mentionedUserIds: [] };
    expect(storedPersonMentions(plain, gone)).toBeNull();
    // Not stored (outside the conversation, or its author): the holder now, as typed.
    expect(mentionedPerson(plain, "dot", byHandle)).toBe(person);
    // Unless its holder joined after the message.
    const joined = { ...person, joinedAt: "2026-12-01T00:00:00.000Z" };
    expect(mentionedPerson({ ...plain, createdAt: "2026-11-01T00:00:00.000Z" }, "dot", () => joined)).toBeUndefined();
    // An older server sends no mentionedUserIds: the words, as before.
    expect(mentionedPerson({ mentionedAgentIds: ["p1"] }, "dot", byHandle)).toBe(person);
  });
});

describe("forgetting someone else's personal agent's work (ADR 0283 §9)", () => {
  test("drops every prefetched private entry of that agent, its browser, computer and mailboxes included", () => {
    const qc = new QueryClient();
    const mine = [
      keys.agentAccess("o", "dot"),
      keys.memoryAboutMe("o", "dot"),
      keys.agentForYou("o", "dot"),
      keys.runningRuns("o", "dot"),
      keys.computer("o", "dot"),
      keys.agentBrowser("o", "dot"),
      keys.agentBrowserHandoff("o", "dot"),
      keys.agentMail("o", "dot"),
      keys.agentDesktopPicture("o", "dot"),
      keys.agentPlanUsage("o", "dot"),
    ];
    const kept = [keys.agentDetail("o", "dot"), keys.agentAccess("o", "lia"), keys.agentMail("o", "lia")];
    for (const key of [...mine, ...kept]) qc.setQueryData(key, { seeded: true });
    forgetAgentWork(qc, "o", "dot");
    for (const key of mine) expect(qc.getQueryData(key)).toBeUndefined();
    for (const key of kept) expect(qc.getQueryData(key)).toEqual({ seeded: true });
  });
});

describe("Connect an AI's key, for whom the flow is now (ADR 0283 §8)", () => {
  const admin = { permissions: ["manage_credentials"] };
  const live = new Map<string, { id: string; scope: "workspace" | "personal"; ownerUserId: string }>([
    ["ada", { id: "ada", scope: "workspace", ownerUserId: "walter" }],
    ["dot", { id: "dot", scope: "personal", ownerUserId: "walter" }],
  ]);
  const byId = (id: string) => live.get(id);

  test("opened for nobody, a personal agent picked in a plan's steps takes the key away; All agents keeps it", () => {
    expect(mayAddKeyNow(admin, byId, { asked: [] })).toBe(true);
    expect(mayAddKeyNow(admin, byId, { asked: [], target: "ada" })).toBe(true);
    expect(mayAddKeyNow(admin, byId, { asked: [], target: "dot" })).toBe(false);
    expect(mayAddKeyNow(admin, byId, { asked: [], target: "all" })).toBe(true);
  });

  test("a link with an id that names no agent offers no key, never the general permission", () => {
    expect(mayAddKeyNow(admin, byId, { asked: ["gone"] })).toBe(false);
    expect(mayAddKeyNow(admin, byId, { asked: [undefined, null] })).toBe(true);
    expect(mayAddKeyNow(admin, byId, { asked: ["ada"], target: "gone" })).toBe(false);
  });

  test("an agent archived while the flow is open: the next check, on save too, offers no key", () => {
    const before = mayAddKeyNow(admin, byId, { asked: ["ada"] });
    const archived = (id: string) => (id === "ada" ? undefined : byId(id));
    expect(before).toBe(true);
    expect(mayAddKeyNow(admin, archived, { asked: ["ada"] })).toBe(false);
  });

  test("the web dialog checks the picked agent at every step and again when it saves", () => {
    const source = readFileSync(join(import.meta.dir, "../../../apps/web/src/components/ConnectAi.tsx"), "utf8");
    expect(source).toContain('target: pickedTarget ?? (choice === "key" ? undefined : target)');
    expect(source).toContain("if (draft.provider === CUSTOM_PROVIDER || !keyHere) return;");
    expect(source).toContain('const choice = wanted === "key" && !keyForPick ?');
    expect(source).not.toContain("mayAddKeyFor(");
  });
});

describe("each @ of a message by what it stored (ADR 0283 §3, §4)", () => {
  const bianca = { id: "w2", name: "Bianca", handle: "bia", scope: "workspace" as const };
  const bia = formerAgent({ id: "a1", name: "Bia", role: "", appearance: null, deleted: false, handle: "bia" });
  const walter = { userId: "u-walter", name: "Walter", handle: "walter" };
  const find = {
    live: (id: string) => (id === bianca.id ? bianca : undefined),
    any: (id: string) => (id === bianca.id ? bianca : id === bia.id ? bia : undefined),
    shared: (h: string) => (h === "bia" ? bianca : undefined),
    person: (h: string) => (h === "walter" ? walter : undefined),
    ceded: new Set<string>(),
  };

  test("an archived agent's @ stays its own after another agent took the handle: by name, not live", () => {
    const hit = mentionAt({ mentionedAgentIds: ["a1"], mentionedUserIds: [] }, "@bia", find);
    expect(hit?.agent?.name).toBe("Bia");
    expect(hit?.agent ? hit.live : null).toBe(false);
  });

  test("a ceded handle the message didn't store an agent for never falls to the agent that has the @ now", () => {
    // Someone's personal agent gave @bia up (its history is in the directory): an @bia that stored no agent with it
    // can't tell whom it named.
    const ceded = { ...find, ceded: new Set(["bia"]) };
    expect(mentionAt({ mentionedAgentIds: ["deleted"], mentionedUserIds: [] }, "bia", ceded)).toBeNull();
    // Not ceded (a deleted agent's handle the reader can't know): per token, the holder now.
    expect(mentionAt({ mentionedAgentIds: ["deleted"], mentionedUserIds: [] }, "bia", find)?.agent?.id).toBe("w2");
    // Nothing gone stored: the shared agent, live.
    expect(mentionAt({ mentionedAgentIds: [], mentionedUserIds: [] }, "bia", find)).toEqual({
      agent: bianca,
      live: true,
    });
  });

  test("a person the message stored is mentioned after their handle changed; one it didn't store isn't", () => {
    const renamed = { body: "@walter_antigo revisa", mentionedAgentIds: [], mentionedUserIds: ["u-walter"] };
    expect(mentionsReader(renamed, "walter", find, "u-walter")).toBe(true);
    expect(mentionsReader({ ...renamed, mentionedUserIds: [] }, "walter", find, "u-walter")).toBe(false);
    // An older server's message (no stored people) reads its words.
    expect(mentionsReader({ body: "@walter revisa", mentionedAgentIds: [] }, "walter", find, "u-walter")).toBe(true);
    const historic = { mentionedAgentIds: ["hidden"], mentionedUserIds: [] };
    // Per token: a stored agent the reader can't resolve never takes an unrelated person's chip away.
    expect(mentionAt(historic, "walter", find)).toEqual({ person: walter });
    // An ordinary one that didn't store them (outside the conversation, its author): the holder now.
    expect(mentionAt({ mentionedAgentIds: [], mentionedUserIds: [] }, "walter", find)).toEqual({ person: walter });
    // A message that stored the workspace agent that holds @bia: that agent.
    expect(mentionAt({ mentionedAgentIds: ["w2"], mentionedUserIds: [] }, "bia", find)).toEqual({
      agent: bianca,
      live: true,
    });
    expect(mentionAt({ ...historic, mentionedUserIds: ["u-walter"] }, "walter", find)).toEqual({ person: walter });
  });
});

describe("when someone else's personal agent last worked (ADR 0283 §9)", () => {
  test("its UTC day, as a day: never a time, never shifted by the reader's zone", () => {
    const words = ((key: string, o?: Record<string, unknown>) =>
      key === "members.when.on" ? `on ${o?.date}` : `Active ${o?.when}`) as unknown as TFunction;
    expect(personalLastActiveText(words, "en", "2026-12-09")).toBe("Active on Dec 9");
    // An instant still reads as its UTC day.
    expect(personalLastActiveText(words, "en", "2026-12-09T23:59:00.000Z")).toBe("Active on Dec 9");
  });
});

describe("handles that changed hands (ADR 0283 §3)", () => {
  test("the handles personal agents gave up, lower case", () => {
    expect([...cededHandles([{ cededHandles: ["Dot"] }, { cededHandles: ["dot", "ana"] }, {}])]).toEqual([
      "dot",
      "ana",
    ]);
  });

  test("a handle a personal agent gave up names it in the messages that stored it, and its holder now in later ones", () => {
    // Ana's Dot had @dot; the workspace took it for Dora, a person, and Dot is @dot-2 now.
    const dot = { id: "p1", name: "Dot", handle: "dot-2", scope: "personal" as const, cededHandles: ["dot"] };
    const dora = { userId: "u-dora", name: "Dora", handle: "dot" };
    const find = {
      live: (id: string) => (id === dot.id ? dot : undefined),
      any: (id: string) => (id === dot.id ? dot : undefined),
      shared: () => undefined,
      person: (h: string) => (h === "dot" ? dora : undefined),
      ceded: new Set(["dot"]),
    };
    // Written to Ana's Dot (its id stored): Dot, by its history, with no time needed.
    expect(mentionAt({ mentionedAgentIds: ["p1"], mentionedUserIds: [] }, "dot", find)).toEqual({
      agent: dot,
      live: true,
    });
    // Written after: it stored Dora: Dora.
    expect(mentionAt({ mentionedAgentIds: [], mentionedUserIds: ["u-dora"] }, "dot", find)).toEqual({ person: dora });
    // It stored nobody for @dot (Dora outside the conversation), or an older server stored nothing: @dot changed hands,
    // so whom it named can't be told: plain, on the chip and the row alike.
    expect(mentionAt({ mentionedAgentIds: [], mentionedUserIds: [] }, "dot", find)).toBeNull();
    expect(mentionAt({}, "dot", find)).toBeNull();
  });

  test("a chip is styled as the reader's own only when the message stored them", () => {
    const walter = { userId: "u-walter" };
    expect(mentionChipIsReader(walter, { mentionedUserIds: ["u-walter"] }, "u-walter")).toBe(true);
    expect(mentionChipIsReader(walter, { mentionedUserIds: [] }, "u-walter")).toBe(false);
    expect(mentionChipIsReader({ userId: "u-joao" }, { mentionedUserIds: ["u-walter"] }, "u-walter")).toBe(false);
    // An older server stores nobody: the reader's chip, unless its token is a handle a personal agent gave up.
    expect(mentionChipIsReader(walter, {}, "u-walter")).toBe(true);
    expect(mentionChipIsReader(null, { mentionedUserIds: ["u-walter"] }, "u-walter")).toBe(false);
  });
});
