import type { TFunction } from "i18next";
import type { Agent, AppNotification } from "../api/types";
import { formatShortDate } from "./format";

/*
 * Personal agents in the apps (ADR 0283): which are the reader's own, what its owner changes, its hold, and the words
 * of its notices. Their label is `agentDisplayName` (`audience.ts`), and how a message names one is `mentionTarget`
 * (`directory.ts`).
 */

type Scoped = Pick<Agent, "scope" | "ownerUserId">;

/** The server's `api` from which it has personal agents (ADR 0283 §11, `GET /api/instance`). */
export const PERSONAL_AGENTS_API = 3;

/** Whether this server has personal agents: an older one gets no "Para mim" (`api` below 3, or not known yet). */
export const servesPersonalAgents = (instance: { api?: number } | null | undefined) =>
  (instance?.api ?? 0) >= PERSONAL_AGENTS_API;

/** One person's own agent (ADR 0283 §1): `scope` `personal`. Older servers send no scope: a workspace agent. */
export const isPersonalAgent = (a: Partial<Scoped> | null | undefined) => a?.scope === "personal";

/** The reader's own personal agent: its owner reads just its name, and edits it. */
export const ownPersonalAgent = (a: Partial<Scoped> | null | undefined, readerId: string | null | undefined) =>
  isPersonalAgent(a) && !!readerId && a?.ownerUserId === readerId;

/** Someone else's personal agent: named "Dot (de Ana)", never offered in a picker, never edited. */
export const othersPersonalAgent = (a: Partial<Scoped> | null | undefined, readerId: string | null | undefined) =>
  isPersonalAgent(a) && !ownPersonalAgent(a, readerId);

/**
 * Whether the reader reads (and changes) this agent's memory: a personal agent's is its owner's alone, admins included
 * (ADR 0283 §2, the server's `readsAgentMemory`); any other agent's as its page allows.
 */
export const readsMemoryOf = (a: Partial<Scoped> | null | undefined, readerId: string | null | undefined) =>
  !othersPersonalAgent(a, readerId);

/**
 * Whether the reader sees an agent's work (its runs, queue, usage and budget, its computer and secrets, its approvals
 * and audit rows): a personal agent's are its owner's alone (ADR 0283 §2, §9); an admin reads its configuration and
 * when it was last active.
 */
export const seesWorkOf = readsMemoryOf;

/**
 * The reader's own personal agents, by name: the picker's "Seus agentes" group and the sidebar's section (ADR 0283
 * §12). Archived ones are not in the agent list.
 */
export function ownPersonalAgents<A extends Scoped & { name: string }>(
  agents: readonly A[],
  readerId: string | null | undefined,
): A[] {
  return agents.filter((a) => ownPersonalAgent(a, readerId)).sort((x, y) => x.name.localeCompare(y.name));
}

/**
 * What a personal agent's owner changes on its page (ADR 0283 §2, the server's `PERSONAL_OWNER_FIELDS`): its name,
 * handle, role, instructions, look, model and stickers. Who talks to it, its editors, budget, brakes, how much it asks,
 * its owner and its channels are fixed, so its page leaves them out.
 */
export const PERSONAL_FIXED_PARTS = [
  "audience",
  "editors",
  "owner",
  "budget",
  "brakes",
  "approvalsLevel",
  "channels",
  "consultable",
] as const;
export type PersonalFixedPart = (typeof PERSONAL_FIXED_PARTS)[number];

/** Whether a part of an agent's page shows for it: a workspace agent's always, a personal agent's when its owner sets it. */
export const showsAgentPart = (a: Partial<Scoped> | null | undefined, part: PersonalFixedPart) =>
  !isPersonalAgent(a) || !(PERSONAL_FIXED_PARTS as readonly string[]).includes(part);

/** A personal agent an administrator paused (ADR 0283 §9): its owner reads who and can't lift it. */
export const adminHoldOf = (a: Pick<Agent, "adminHold"> | null | undefined) => a?.adminHold ?? null;

/**
 * The line of a `personal_agent` row (ADR 0283): what happened to the person's own personal agent ("Your Dot is now
 * @dot-2: the workspace has an @dot", "An admin paused your Dot"). Null for any other row.
 */
export function personalAgentNoticeLine(t: TFunction, n: Pick<AppNotification, "kind" | "latest" | "source">) {
  if (n.kind !== "personal_agent") return null;
  const name = n.source.label ?? "";
  switch (n.latest.reason) {
    case "handle_ceded":
      return t("notifications.personalAgent.handleCeded", {
        name,
        handle: n.latest.title ?? "",
        old: n.latest.detail ?? "",
      });
    case "held":
      return t("notifications.personalAgent.held", { name });
    case "released":
      return t("notifications.personalAgent.released", { name });
    case "workspace_key_off":
      return t("notifications.personalAgent.workspaceKeyOff", { name });
    default:
      return t("notifications.personalAgent.deleted", { name });
  }
}

/**
 * Whether Connect an AI offers adding an API key (web and phone): who manages keys (a key is the workspace's), and
 * never for a personal agent (ADR 0283 §8), being made (`personal`) or one it is opened for (`agents`): it never
 * thinks on a named workspace key, so one saved there would be refused for it.
 */
export const mayAddKeyFor = (
  org: { permissions?: readonly string[] } | null | undefined,
  agents: readonly (Partial<Scoped> | null | undefined)[],
  personal = false,
) => (org?.permissions?.includes("manage_credentials") ?? false) && !personal && !agents.some(isPersonalAgent);

/** "All agents" in a plan's panel (`no-ai.ts`'s `ALL_AGENTS`): no one agent, so the key would be the workspace's. */
const EVERY_AGENT = "all";

/**
 * Whether Connect an AI offers an API key for whom it is for right now (ADR 0283 §8), at every step: the agents it
 * was opened for (`asked`, by id), the one picked in a plan's steps (`target`; "All agents" names none) and whether an
 * agent being made is personal. An id that names no agent the reader knows (a link to an unknown or deleted agent, an
 * agent archived while the flow is open) offers no key: it can't be told it isn't someone's personal agent. Checked
 * again when the key is saved.
 */
export function mayAddKeyNow(
  org: { permissions?: readonly string[] } | null | undefined,
  agentById: (id: string) => (Partial<Scoped> & { id: string }) | undefined,
  {
    asked,
    target,
    personal = false,
  }: { asked: readonly (string | null | undefined)[]; target?: string | null; personal?: boolean },
): boolean {
  const ids = [...asked, target === EVERY_AGENT ? undefined : target].filter((id): id is string => !!id);
  const agents = ids.map(agentById);
  if (agents.some((a) => a === undefined)) return false;
  return mayAddKeyFor(org, agents, personal);
}

/**
 * When someone else's personal agent last worked, as its admins see it (ADR 0283 §9): the server sends only its UTC
 * day, so a day it says, never a time or "2 h ago": "Ativo em 9 dez".
 */
export const personalLastActiveText = (t: TFunction, locale: string, day: string) =>
  t("members.seen", {
    when: t("members.when.on", { date: formatShortDate(locale, `${day.slice(0, 10)}T12:00:00.000Z`, false, "UTC") }),
  });
