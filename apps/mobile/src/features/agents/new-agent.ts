import { FIELD_LIMITS } from "@agenteschat/client/lib/field-limits";
import { tooLongToSend } from "@agenteschat/client/lib/message-length";
import {
  freeHandle,
  handleForName,
  PERSONAL_STARTERS,
  type PersonalStarter,
  ROLE_DEFAULTS,
  type RoleId,
} from "@agenteschat/client/lib/new-agent";

/**
 * "Criar agente" on the phone, the pure part: the web's one card (ADR 0164) on two pushed screens, where it starts (the
 * list) and the card itself, and what the card derives from what was typed (the @, the name ideas, whether Create is
 * ready).
 */

export type TeamRole = Exclude<RoleId, "custom">;

/** Where a card starts: from scratch, a personal starter, a team's ready-made role or an agent's proposal (ADR 0081). */
export type NewAgentPick = "zero" | "proposal" | PersonalStarter["id"] | TeamRole;

export const isStarter = (pick: NewAgentPick): pick is PersonalStarter["id"] =>
  PERSONAL_STARTERS.some((s) => s.id === pick);
export const starterOf = (pick: NewAgentPick) => PERSONAL_STARTERS.find((s) => s.id === pick) ?? null;
/** The ready-made role a pick is, for its setup checklist (ADR 0155 §2): none for scratch, a starter or a proposal. */
export const roleOf = (pick: NewAgentPick): TeamRole | null =>
  pick === "zero" || pick === "proposal" || isStarter(pick) || !(pick in ROLE_DEFAULTS) ? null : pick;

/** The card, pushed over the list (`/new-agent`); opened by its address (`?what=`, `?proposal=`), it comes first. */
export const NEW_AGENT_CARD_HREF = "/new-agent/card";
/** "Para mim" (ADR 0283 §12): a personal agent's form, over the list. */
export const NEW_PERSONAL_AGENT_HREF = "/new-agent/personal";

/**
 * What "Para mim" shows (ADR 0283 §11): its form only on a server that said it has personal agents (`api` 3), which
 * an older one, dropping `scope`, would turn into a workspace agent; its rows' shape while the server hasn't answered;
 * the words that it can't here once it has (or failed to).
 */
export const personalFormState = (s: { served: boolean; known: boolean; failed: boolean }) =>
  s.served ? "form" : s.known || s.failed ? "unsupported" : "loading";

/**
 * Its @ in the chat: from the name, the next free one when that is taken (the card says so). A proposal keeps the @
 * it named while its name stays.
 */
export function cardHandle(name: string, taken: ReadonlySet<string>, kept?: { name: string; handle: string } | null) {
  const trimmed = name.trim();
  const base = kept && trimmed === kept.name.trim() ? kept.handle : handleForName(trimmed);
  const isTaken = base !== "" && taken.has(base);
  return { handle: isTaken ? freeHandle(base, new Set(taken)) : base, isTaken };
}

/** The instructions' limit, the server's. */
export const INSTRUCTIONS_LIMIT = { max: FIELD_LIMITS.instructions };

/**
 * Create waits for a name (so an @) and, from scratch, for what it will do (its bubble's sentence); instructions past
 * the limit hold it too, said under the field.
 */
export function cardReady(card: {
  pick: NewAgentPick;
  name: string;
  handle: string;
  what: string;
  instructions: string;
}): boolean {
  return (
    card.name.trim() !== "" &&
    card.handle !== "" &&
    (card.pick !== "zero" || card.what.trim() !== "") &&
    !tooLongToSend(card.instructions, INSTRUCTIONS_LIMIT.max)
  );
}

/** Name ideas for an agent from scratch, by what it will do (`newAgentCard.names.{theme}` and its `…Words`). */
export const NAME_THEMES = ["agenda", "money", "travel", "training", "study", "clients"] as const;

/**
 * Three names for an agent from scratch that has none yet: from the pool that fits what it will do (a word of it
 * starts like one of a theme's), else the usual one, never a name already taken here. `roll` turns the pool.
 */
export function nameIdeas(
  words: (key: string) => string,
  what: string,
  takenNames: ReadonlySet<string>,
  roll = 0,
): string[] {
  const list = (key: string) =>
    words(key)
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
  const said = what.toLocaleLowerCase().split(/[^\p{L}0-9]+/u);
  const theme = NAME_THEMES.find((th) =>
    list(`newAgentCard.names.${th}Words`).some((k) => said.some((w) => w.startsWith(k.toLocaleLowerCase()))),
  );
  const pool = list(theme ? `newAgentCard.names.${theme}` : "newAgentCard.names.any").filter(
    (n) => !takenNames.has(n.toLocaleLowerCase()),
  );
  if (pool.length === 0) return [];
  const at = (roll * 3) % pool.length;
  return [0, 1, 2].map((i) => pool[(at + i) % pool.length] ?? "").filter((n, i, all) => n && all.indexOf(n) === i);
}

/** The stack's names of the flow's screens (expo-router's: the folder, then the file). */
const FLOW_ROUTE = "new-agent/";
const FLOW_FIRST = "new-agent/index";

/**
 * How many of the flow's screens are on top of the stack, so finishing leaves all of them at once: from the top down
 * to its first screen (or the first screen that isn't the flow's, for an import opened on its own). A flow under it
 * stays.
 */
export function flowDepth(routeNames: readonly string[]): number {
  let depth = 0;
  for (let i = routeNames.length - 1; i >= 0; i--) {
    const name = routeNames[i] ?? "";
    if (!name.startsWith(FLOW_ROUTE)) break;
    depth++;
    if (name === FLOW_FIRST) break;
  }
  return depth;
}

/**
 * What "Criar agente"'s first screen lists: "Para mim" for a team's member on a server with personal agents (ADR 0283
 * §12); from scratch and the team's roles for who makes the workspace's agents (and as before where "Para mim" isn't
 * offered); a personal workspace's own starters instead of a company's roles (ADR 0159 §3).
 */
export function startListParts(s: { personalWorkspace: boolean; served: boolean; createsAgents: boolean }) {
  const forMe = s.served && !s.personalWorkspace;
  const team = s.createsAgents || !forMe;
  return {
    forMe,
    team,
    teamHeading: forMe && s.createsAgents,
    starters: s.personalWorkspace,
    roles: !s.personalWorkspace && team,
  };
}
