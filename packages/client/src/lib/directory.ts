import type { Agent, FormerAgent } from "../api/types";

/** An agent no longer in the team as the directories hold it: its name, role and look; nobody talks to it. */
export const formerAgent = (a: FormerAgent): Agent => ({
  id: a.id,
  name: a.name,
  handle: a.handle ?? "",
  ...(a.previousHandles ? { previousHandles: a.previousHandles } : {}),
  ...(a.cededHandles ? { cededHandles: a.cededHandles } : {}),
  ...(a.scope ? { scope: a.scope } : {}),
  ...(a.listed === false ? { listed: false } : {}),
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
 * in its writer's namespaces, ADR 0283 §4): one it had (given up or before a rename) first, then its current one. Null:
 * none of them, and the shared maps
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
  // A handle one of them had before (renamed, or given up to the workspace) beats another's current one: a workspace
  // agent never takes another's earlier handle, so that other took it after this message was written (ADR 0283 §3).
  return (
    named.find((a) => (a.cededHandles ?? []).some((p) => p.toLowerCase() === h)) ??
    named.find((a) => (a.previousHandles ?? []).some((p) => p.toLowerCase() === h)) ??
    named.find((a) => a.handle.toLowerCase() === h) ??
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

/** A message as `mentionAt` reads it: the ids it stored and when it was written. */
type MentionMessage = {
  mentionedAgentIds?: readonly string[];
  mentionedUserIds?: readonly string[];
  createdAt?: string;
};

/**
 * The person a message's `@handle` names, as `mentionAt` reads it: one it stored, or the handle's holder now when no
 * agent it stored ever had that handle, the handle never changed hands and the person joined before it.
 */
export function mentionedPerson<P extends { userId: string; joinedAt?: string }>(
  message: MentionMessage,
  handle: string,
  personByHandle: (handle: string) => P | undefined,
  ceded: ReadonlySet<string> = new Set(),
): P | undefined {
  return mentionAt(message, handle, {
    live: () => undefined,
    any: () => undefined,
    shared: () => undefined,
    person: personByHandle,
    ceded,
  })?.person;
}

/** What one `@handle` of a message names (`mentionAt`): an agent (`live` false: no longer in the team), or a person. */
export type MentionHit<A, P> =
  | { agent: A; live: boolean; person?: undefined }
  | { agent?: undefined; person: P }
  | null;

/** What resolves a message's @s (`mentionAt`): one input for its chip, its row's highlight, the phone's fold and unread. */
export interface MentionFind<A, P> {
  /** An agent still in the team. */
  live: (id: string) => A | undefined;
  /** Any agent the reader may know of: the team's, and those no longer in it (archived ones, someone's personal too). */
  any: (id: string) => A | undefined;
  /** The shared namespace's live agent by a lower-case handle. */
  shared: (handle: string) => A | undefined;
  /** A member by a lower-case handle. */
  person: (handle: string) => P | undefined;
  /** Handles personal agents gave up (`cededHandles`), lower case: they changed hands. */
  ceded: ReadonlySet<string>;
}

/**
 * What one `@handle` of a message names, token by token (ADR 0283 §3, §4):
 * 1. an agent the message stored (`mentionedAgentIds`) whose handle history has the token, a handle it had before
 *    (given up or renamed) ahead of another stored agent's current one; still in the team or not (`any`). An archived
 *    or unlisted one shows by its name, with no actions (`live` false);
 * 2. a person it stored (`mentionedUserIds`) who holds the handle;
 * 3. else, for this token alone, the handle's holder now: the shared namespace's agent, or a person the message didn't
 *    store (someone outside the conversation, its own author); never a handle a personal agent gave up (it changed
 *    hands: whom it named can't be told) nor a person who joined after the message. Plain text otherwise.
 * An older server's message stores nothing: the holder now, ceded handles left out the same way.
 */
export function mentionAt<A extends MentionAgentLike, P extends { userId: string; joinedAt?: string }>(
  message: MentionMessage | null | undefined,
  handle: string,
  find: MentionFind<A, P>,
): MentionHit<A, P> {
  const h = handle.replace(/^@/, "").toLowerCase();
  if (message) {
    const stored = mentionTarget(message, h, find.any);
    if (stored)
      return {
        agent: stored,
        live: !stored.former && (stored as { listed?: boolean }).listed !== false && find.live(stored.id) !== undefined,
      };
  }
  const p = find.person(h);
  const people = message?.mentionedUserIds;
  if (p && Array.isArray(people) && people.includes(p.userId)) return { person: p };
  // Not stored: this token alone falls back to the handle's holder now, unless the handle changed hands.
  if (find.ceded.has(h)) return null;
  const shared = find.shared(h);
  if (shared) return { agent: shared, live: true };
  if (!p) return null;
  const joinedLater = !!message?.createdAt && !!p.joinedAt && p.joinedAt > message.createdAt;
  return joinedLater ? null : { person: p };
}

/**
 * Every handle a personal agent gave up to the workspace (ADR 0283 §3), lower case: the one way a person comes to hold
 * an agent's handle (a workspace agent's, current or earlier, archived or not, is never a person's).
 */
export function cededHandles(agents: Iterable<{ cededHandles?: string[] }>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const a of agents) for (const h of a.cededHandles ?? []) out.add(h.toLowerCase());
  return out;
}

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
 * people it named (whom the server told). A chip for the reader it didn't store (their own @, someone else's message
 * that didn't reach them) keeps its name, not the highlight. An older server stores nobody: the person the resolver
 * found (`mentionAt` already leaves ceded handles out).
 */
export const mentionChipIsReader = (
  person: { userId: string } | null | undefined,
  message: { mentionedUserIds?: readonly string[] },
  readerId: string | null | undefined,
) => {
  if (!person || !readerId || person.userId !== readerId) return false;
  return !Array.isArray(message.mentionedUserIds) || message.mentionedUserIds.includes(readerId);
};
