import type { Agent, AgentBrain, Member } from "@agenteschat/client";
import type { AgentOwnerLike } from "@agenteschat/client/lib/agent-owner";
import { PLAN_CHOICES, type PlanChoice } from "@agenteschat/client/lib/no-ai";
import { isRightHand } from "@agenteschat/client/lib/right-hand";
import { stillHref } from "../links/landing";
import { changesAgentAi } from "../shared/owner";

/*
 * An agent's own brain screens, as the web's "Who thinks" holds everything in one dialog (ADR 0032 §5): "Thinks with"
 * (its accounts, picked in place), its "Add account", then that AI's own sign-in or the API key for this agent alone
 * (no step count, no agent to pick, no last page: done goes back to "Thinks with"), each a pushed screen, so the
 * system's back walks back through them. A notice about one agent opens them at the step it asked for. Pure: the
 * addresses, the step a notice lands on and who it opens for; `openAgentBrain` (`NoAiCard.tsx`) pushes them.
 */

/**
 * Where the brain screens open: the account list ("Thinks with"); "Add account" over it; the workspace's API key past
 * that, the maker a notice named picked; a plan's sign-in past it; or the agent's own account signed in again right
 * over the list, as its "Sign in again" does.
 */
export type BrainStep =
  | { at: "list" }
  | { at: "add" }
  | { at: "key"; provider?: string }
  | { at: "plan"; plan: PlanChoice }
  | { at: "again"; plan: PlanChoice };

export const BRAIN_LIST: BrainStep = { at: "list" };

/**
 * The step a notice's ask lands on, as the web's `brainLinkFor`: a key on the key's page with its maker picked (for who
 * adds the workspace's keys; anyone else on "Add account"), Claude or ChatGPT, or the plan the notice names
 * (`plan`), on its sign-in, anything else on the account list. On a billing hold nothing is added: the list.
 */
export function brainStepOf(
  ask: { intent?: string | null; provider?: string | null; plan?: string | null },
  may: { keys: boolean; hold: boolean },
): BrainStep {
  if (may.hold) return BRAIN_LIST;
  if (ask.intent === "api_key")
    return may.keys ? { at: "key", ...(ask.provider ? { provider: ask.provider } : {}) } : { at: "add" };
  const plan =
    PLAN_CHOICES.find((c) => c === ask.plan) ??
    (ask.intent === "claude" || ask.intent === "chatgpt" ? ask.intent : undefined);
  return plan ? { at: "plan", plan } : BRAIN_LIST;
}

/**
 * Whom a notice about `agent` opens its brain screens for: whoever may change its AI (`changesAgentAi`), never on the
 * team's right hand, which has its own settings. Anyone else keeps Connect an AI, which says who connects it.
 */
export const opensAgentBrain = (
  agent: (AgentOwnerLike & Pick<Agent, "builtin" | "owns" | "canManage">) | null | undefined,
  meId: string | null | undefined,
  memberById: ReadonlyMap<string, Pick<Member, "roleIds">>,
) => Boolean(agent) && !isRightHand(agent) && changesAgentAi(memberById, meId, agent);

/**
 * What an agent's "Add account" offers, as the web's: the plans to whoever may change its AI (`change`), the
 * workspace's API key to who also adds the workspace's keys (`keys`), nothing on a billing hold. On someone else's
 * computer only whoever connected it adds a sign-in: the plans stay listed, dimmed (`lockedHere`), under who that is.
 */
export function addAccountOffers(
  may: { change: boolean; keys: boolean; hold: boolean },
  view: Pick<AgentBrain, "canManageAccounts" | "computer" | "accountsSupported"> | undefined,
) {
  const plans = may.change && !may.hold;
  return {
    plans,
    keys: plans && may.keys,
    lockedHere:
      plans && view !== undefined && !view.canManageAccounts && view.computer !== null && view.accountsSupported,
  };
}

const withQuery = (path: string, query: Record<string, string | undefined>) => {
  const q = Object.entries(query)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join("&");
  return q ? `${path}?${q}` : path;
};

/**
 * An agent's "Thinks with" (`/agent-ai/<id>`). `from`: the message a notice came from, answered once the agent can
 * think; `adding`: an account is being added over it, said under its list once it is there, as after "Add account".
 */
export const agentAiHref = (agentId: string, opts: { from?: string | undefined; adding?: boolean } = {}) =>
  withQuery(`/agent-ai/${agentId}`, { from: opts.from, adding: opts.adding ? "1" : undefined });

/** An agent's "Add account" (`/agent-add-account/<id>`), `from` handed on to the step it opens. */
export const agentAddAccountHref = (agentId: string, from?: string) =>
  withQuery(`/agent-add-account/${agentId}`, { from });

/**
 * A plan's sign-in for one agent (`/agent-sign-in/<id>`): `again`, that login signed in again; `email`, one more login
 * of the account with that email (other agents think with it); `back`, how many screens its end takes away, down to
 * "Thinks with" (itself, and "Add account" under it).
 */
export const agentSignInHref = (
  agentId: string,
  o: { plan: PlanChoice; again?: string; email?: string; from?: string | undefined; back?: number },
) =>
  withQuery(`/agent-sign-in/${agentId}`, {
    plan: o.plan,
    again: o.again,
    email: o.email,
    from: o.from,
    back: o.back && o.back > 1 ? String(o.back) : undefined,
  });

/** The API key for one agent (`/agent-key/<id>`), the maker a notice named picked; `back` as a sign-in's. */
export const agentKeyHref = (
  agentId: string,
  o: { provider?: string | undefined; from?: string | undefined; back?: number } = {},
) =>
  withQuery(`/agent-key/${agentId}`, {
    provider: o.provider,
    from: o.from,
    back: o.back && o.back > 1 ? String(o.back) : undefined,
  });

/** A step past "Add account": that plan's sign-in or the key, whose end goes back to "Thinks with" past both. */
export const brainStepHref = (
  agentId: string,
  step: Extract<BrainStep, { at: "key" | "plan" }>,
  from?: string,
): string =>
  step.at === "key"
    ? agentKeyHref(agentId, { provider: step.provider, from, back: 2 })
    : agentSignInHref(agentId, { plan: step.plan, from, back: 2 });

/**
 * The screens a notice pushes, in order: the ones under the step it asked for in place (`stillHref`, no slide), the
 * step itself sliding in. The list alone is one push.
 */
export function brainFlowHrefs(agentId: string, step: BrainStep, from?: string): string[] {
  if (step.at === "list") return [agentAiHref(agentId, { from })];
  if (step.at === "again")
    return [stillHref(agentAiHref(agentId, { from })), agentSignInHref(agentId, { plan: step.plan, from })];
  const ai = stillHref(agentAiHref(agentId, { from, adding: true }));
  if (step.at === "add") return [ai, agentAddAccountHref(agentId, from)];
  return [ai, stillHref(agentAddAccountHref(agentId, from)), brainStepHref(agentId, step, from)];
}
