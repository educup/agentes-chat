import type { Agent, FormerAgent } from "../api/types";

/** An agent no longer in the team as the directories hold it: its name, role and look; nobody talks to it. */
export const formerAgent = (a: FormerAgent): Agent => ({
  id: a.id,
  name: a.name,
  handle: a.handle ?? "",
  ...(a.previousHandles ? { previousHandles: a.previousHandles } : {}),
  ...(a.cededHandles ? { cededHandles: a.cededHandles } : {}),
  ...(a.cededAt ? { cededAt: a.cededAt } : {}),
  ...(a.scope ? { scope: a.scope } : {}),
  role: a.role,
  instructions: "",
  model: "",
  ownerUserId: a.ownerUserId ?? null,
  hasCredential: false,
  createdAt: "",
  canTalk: false,
  former: a.deleted ? "deleted" : "archived",
  ...(a.appearance ? { appearance: a.appearance } : {}),
});

/** Agents no longer in the team by id (ADR 0082), apart from the team's so no list or picker offers them. */
export const formerById = (former: FormerAgent[] = []) => new Map(former.map((a) => [a.id, formerAgent(a)] as const));

/**
 * Agents by each handle that names them, lower case: their own, and the ones they had before a rename (an agent's own
 * handle wins), so an old message's @ada still shows the agent now called Claudio.
 */
export function agentsByAnyHandle<A extends { handle: string; previousHandles?: string[]; scope?: string }>(
  agents: readonly A[],
) {
  // The shared namespace only (ADR 0283 §4): a personal agent is named by a message's stored ids (`mentionTarget`),
  // never by its handle alone, not even its owner's own.
  const shared = agents.filter((a) => a.scope !== "personal");
  const out = new Map<string, A>();
  for (const a of shared) for (const h of a.previousHandles ?? []) out.set(h.toLowerCase(), a);
  for (const a of shared) out.set(a.handle.toLowerCase(), a);
  return out;
}

/**
 * The agent a message's `@handle` names among the agents it stored when it was written (`mentionedAgentIds`, resolved
 * in its writer's namespaces, ADR 0283 §4): its current handle or one it had. Null: none of them, and the shared maps
 * (`agentsByAnyHandle`, then people) decide as before. So Ana's `@dot` is Ana's Dot on every screen, and a plain `@dot`
 * written before anyone had one never turns into someone's personal agent.
 */
export function mentionTarget<
  A extends { id: string; handle: string; previousHandles?: string[]; cededHandles?: string[] },
>(
  message: { mentionedAgentIds?: readonly string[] },
  handle: string,
  agentById: (id: string) => A | undefined,
): A | null {
  const h = handle.replace(/^@/, "").toLowerCase();
  const named = (message.mentionedAgentIds ?? []).flatMap((id) => {
    const a = agentById(id);
    return a ? [a] : [];
  });
  return (
    named.find((a) => a.handle.toLowerCase() === h) ??
    named.find((a) => (a.previousHandles ?? []).some((p) => p.toLowerCase() === h)) ??
    named.find((a) => (a.cededHandles ?? []).some((p) => p.toLowerCase() === h)) ??
    null
  );
}

/**
 * Whether a message's person mentions are read from what it stored (`mentionedUserIds`) rather than its words: when
 * it named a personal agent or one no longer in the team (`agentById` doesn't hold it live), a handle in its text may
 * belong to someone else now (a personal agent's handle ceded, then the agent archived, ADR 0283 §3). An older
 * server sends no `mentionedUserIds`: the words, as before.
 */
export function storedPersonMentions(
  message: { mentionedAgentIds?: readonly string[]; mentionedUserIds?: readonly string[] },
  agentById: (id: string) => { scope?: string; former?: unknown } | undefined,
): readonly string[] | null {
  if (!Array.isArray(message.mentionedUserIds)) return null;
  const strict = (message.mentionedAgentIds ?? []).some((id) => {
    const a = agentById(id);
    return !a || Boolean(a.former) || a.scope === "personal";
  });
  return strict ? message.mentionedUserIds : null;
}

/**
 * The person a message's `@handle` names, as `mentionAt` reads it: one it stored, or the handle's holder now unless
 * the handle changed hands.
 */
export function mentionedPerson<P extends { userId: string; joinedAt?: string }>(
  message: { mentionedAgentIds?: readonly string[]; mentionedUserIds?: readonly string[]; createdAt?: string },
  handle: string,
  personByHandle: (handle: string) => P | undefined,
  _agentById?: (id: string) => { scope?: string; former?: unknown } | undefined,
  reassigned?: (handle: string, createdAt?: string) => boolean,
): P | undefined {
  const hit = mentionAt(message, handle, {
    live: () => undefined,
    any: () => undefined,
    shared: () => undefined,
    person: personByHandle,
    ...(reassigned ? { reassigned } : {}),
  });
  return hit?.person;
}

/** What one `@handle` of a message names (`mentionAt`): an agent (`live` false: no longer in the team), or a person. */
export type MentionHit<A, P> =
  | { agent: A; live: boolean; person?: undefined }
  | { agent?: undefined; person: P }
  | null;

/**
 * What one `@handle` of a message names, token by token, by what the message stored first (ADR 0283 §3, §4):
 * 1. an agent it stored (`mentionedAgentIds`) by any handle it had, still in the team or not (`any`): an archived one
 *    shows by its name, with no actions (`live` false), and never as the agent that took its handle since;
 * 2. else the shared namespace's agent (`shared`), unless the message is historic (it stored an agent that is gone,
 *    unknown to the reader or personal) and didn't store that one: the handle was someone else's then;
 * 3. else a person by handle: one it stored (`mentionedUserIds`), or, when it didn't store them (someone outside the
 *    conversation, its own author), the person who holds the handle now, unless that handle changed hands since
 *    (`reassigned`: a personal agent gave it up after the message), the person joined after it, or the message is
 *    historic: that one reads as plain text.
 * Without a message, the shared agent, then the person.
 */
export function mentionAt<A extends MentionAgentLike, P extends { userId: string; joinedAt?: string }>(
  message:
    | { mentionedAgentIds?: readonly string[]; mentionedUserIds?: readonly string[]; createdAt?: string }
    | null
    | undefined,
  handle: string,
  find: {
    /** An agent still in the team. */
    live: (id: string) => A | undefined;
    /** Any agent the reader may know of, those no longer in the team too. */
    any: (id: string) => A | undefined;
    /** The shared namespace's live agent by a lower-case handle. */
    shared: (handle: string) => A | undefined;
    /** A member by a lower-case handle. */
    person: (handle: string) => P | undefined;
    /** Whether a lower-case handle reached its holder after a message written at `createdAt` (`handleChangedSince`). */
    reassigned?: (handle: string, createdAt?: string) => boolean;
  },
): MentionHit<A, P> {
  const h = handle.replace(/^@/, "").toLowerCase();
  if (message) {
    const stored = mentionTarget(message, h, find.any);
    if (stored) return { agent: stored, live: !stored.former && find.live(stored.id) !== undefined };
  }
  const ids = message?.mentionedAgentIds;
  const historic =
    Array.isArray(ids) &&
    ids.some((id) => {
      const a = find.live(id);
      return !a || a.scope === "personal";
    });
  const shared = find.shared(h);
  if (shared && !(historic && !ids?.includes(shared.id))) return { agent: shared, live: true };
  const p = find.person(h);
  if (!p) return null;
  const people = message?.mentionedUserIds;
  if (!Array.isArray(people) || people.includes(p.userId)) return { person: p };
  // Not one it stored: someone outside the conversation, or its author, as typed. Never when that can't be told: a
  // message that named a gone or personal agent (whose handle a person may hold now), a handle that changed hands, or a
  // person who joined after it was written.
  const joinedLater = !!message?.createdAt && !!p.joinedAt && p.joinedAt > message.createdAt;
  return historic || joinedLater || find.reassigned?.(h, message?.createdAt) ? null : { person: p };
}

/**
 * Every handle a personal agent gave up to the workspace (ADR 0283 §3), lower case, with when (null: not known). It is
 * the one way a person comes to hold an agent's handle: a workspace agent's, current or earlier, archived or not, is
 * never a person's. An @ written before that time named the agent's handle, not its holder now.
 */
export function heldHandles(
  agents: Iterable<{ cededHandles?: string[]; cededAt?: Record<string, string> }>,
): ReadonlyMap<string, string | null> {
  const out = new Map<string, string | null>();
  for (const a of agents)
    for (const handle of a.cededHandles ?? []) {
      const h = handle.toLowerCase();
      const at = a.cededAt?.[handle] ?? a.cededAt?.[h] ?? null;
      const was = out.get(h);
      out.set(h, was === undefined ? at : was === null || at === null ? null : was > at ? was : at);
    }
  return out;
}

/**
 * Whether a person's @`handle` in a message written at `createdAt` predates the handle reaching them (`heldHandles`):
 * a handle never ceded, never; one ceded at a known time, only for a message older than it; one ceded at an unknown
 * time, or a message whose time isn't known, always.
 */
export const handleChangedSince = (held: ReadonlyMap<string, string | null>, handle: string, createdAt?: string) => {
  const at = held.get(handle.toLowerCase());
  if (at === undefined) return false;
  return at === null || !createdAt || createdAt < at;
};

type MentionAgentLike = {
  id: string;
  handle: string;
  previousHandles?: string[];
  cededHandles?: string[];
  scope?: string;
  former?: unknown;
};

/**
 * Whether a resolved person @ is styled as the reader's own mention: only when the message stored the reader among the
 * people it named (whom the server told). A chip for the reader that it didn't store (their own @, or a handle another
 * held then) keeps its name, not the highlight. An older server stores nobody: the person it reads.
 */
export const mentionChipIsReader = (
  person: { userId: string } | null | undefined,
  message: { mentionedUserIds?: readonly string[] },
  readerId: string | null | undefined,
) =>
  !!person &&
  !!readerId &&
  person.userId === readerId &&
  (!Array.isArray(message.mentionedUserIds) || message.mentionedUserIds.includes(readerId));
