import type { TFunction } from "i18next";
import type {
  PersonalAgentAdminRow,
  PersonalAgentsOverview,
  PersonalAgentsPerson,
  PersonalAgentsSettings,
} from "../api/types";
import { formatShortDate, formatTokensShort, formatUsd } from "./format";
import { brainName } from "./outages";
import { can } from "./permissions";

/*
 * Settings › Personal agents (ADR 0283 §9), web and phone: who opens it, how its list is grouped and searched (by
 * person), and the words of each row. What the server sends is already only what admins may know; these helpers add
 * nothing to it.
 */

/** Who opens the section: `administrator` or `manage_agents`, the server's rule (`watchesPersonalAgents`). */
export const opensPersonalAgentsAdmin = (org: { permissions?: readonly string[] } | null | undefined) =>
  can(org, "administrator") || can(org, "manage_agents");

/** One person's part of the list: their usage this month and their live personal agents, by name. */
export interface PersonalAdminGroup {
  person: PersonalAgentsPerson;
  agents: PersonalAgentAdminRow[];
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/**
 * The list by person (§9: "search by owner"): every person with live personal agents or the month's usage, by name,
 * their agents by name. A query keeps the people whose name has it with all their agents, and otherwise the agents
 * whose name or handle has it.
 */
export function personalAdminGroups(overview: PersonalAgentsOverview, query = ""): PersonalAdminGroup[] {
  const q = fold(query.replace(/^@/, ""));
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return overview.people
    .map((person) => ({
      person,
      agents: overview.agents.filter((a) => a.ownerUserId === person.userId).sort(byName),
    }))
    .map((g) => {
      if (!q || fold(g.person.name).includes(q)) return g;
      return { ...g, agents: g.agents.filter((a) => fold(a.name).includes(q) || fold(a.handle).includes(q)) };
    })
    .filter((g) => !q || fold(g.person.name).includes(q) || g.agents.length > 0)
    .sort((a, b) => byName(a.person, b.person));
}

/**
 * What thinks for it, in words admins may read: "External", a computer brain's product ("Claude Code"), or the API
 * brain with where its key comes from ("API, the workspace's key"; "API, their own key" once personal keys exist).
 */
export function personalBrainText(t: TFunction, a: Pick<PersonalAgentAdminRow, "brain" | "external" | "keySource">) {
  if (a.external) return t("personalAgents.admin.brain.external");
  if (a.brain !== "model") return brainName(a.brain);
  return a.keySource === "own" ? t("personalAgents.admin.brain.ownKey") : t("personalAgents.admin.brain.workspaceKey");
}

/** Its reach modes, never which conversations: "Reads where it's called in channels, all their DMs". */
export const personalReachText = (t: TFunction, reach: PersonalAgentAdminRow["reach"]) =>
  t("personalAgents.admin.reach", {
    channels: t(`personalAgents.admin.reachChannels.${reach.channels}`),
    dms: t(`personalAgents.admin.reachDms.${reach.dms}`),
  });

/** The line under its name: what thinks for it, what it reads, and the UTC day it last worked. */
export function personalAgentFacts(t: TFunction, locale: string, a: PersonalAgentAdminRow) {
  const last = a.lastActiveOn
    ? t("personalAgents.admin.lastActive", { date: utcDay(locale, a.lastActiveOn) })
    : t("personalAgents.admin.neverActive");
  return [personalBrainText(t, a), personalReachText(t, a.reach), last].join(" · ");
}

/** A UTC day ("2026-12-09") as the locale writes a short date, never moved by the reader's time zone. */
export const utcDay = (locale: string, day: string) =>
  formatShortDate(locale, `${day.slice(0, 10)}T12:00:00.000Z`, false, "UTC");

/**
 * Why it doesn't work, when it doesn't: paused by an admin (by name when known), or every one off by the switch.
 * Null while it works.
 */
export function personalStatusText(t: TFunction, a: PersonalAgentAdminRow, nameOf: (userId: string) => string | null) {
  if (a.status === "held") {
    const by = a.hold?.by ? nameOf(a.hold.by) : null;
    return by ? t("personalAgents.heldBy", { name: by }) : t("personalAgents.held");
  }
  return a.status === "off" ? t("personalAgents.admin.off") : null;
}

/**
 * A person's month, as the section says it: the tokens the workspace's keys spent for their personal agents, and with
 * `view_usage` the money, against the monthly budget when the workspace key is lent with one.
 */
export function personalUsageLine(
  t: TFunction,
  locale: string,
  person: Pick<PersonalAgentsPerson, "tokens" | "costUsd">,
  settings: Pick<PersonalAgentsSettings, "workspaceKey" | "monthlyBudgetUsd">,
) {
  const tokens = formatTokensShort(t, locale, person.tokens);
  if (person.costUsd === null) return t("personalAgents.admin.usage", { tokens });
  const cost = formatUsd(locale, person.costUsd);
  if (settings.workspaceKey && settings.monthlyBudgetUsd !== null) {
    return t("personalAgents.admin.usageBudget", {
      tokens,
      cost,
      budget: formatUsd(locale, settings.monthlyBudgetUsd),
    });
  }
  return t("personalAgents.admin.usageCost", { tokens, cost });
}

/** The monthly budgets the switch offers (USD), with the one saved when it isn't among them; null is "no cap". */
export function personalBudgetChoices(saved: number | null): (number | null)[] {
  const steps = [5, 10, 20, 50, 100, 200, 500];
  const all = saved === null || steps.includes(saved) ? steps : [...steps, saved].sort((a, b) => a - b);
  return [null, ...all];
}

/** How many personal agents one person may have, as the switch offers it: 1 to the server's most, the saved one kept. */
export function personalCapChoices(max: number, saved: number | null): number[] {
  const steps = [1, 2, 3, 5, 10, 15, 20, max].filter((n) => n <= max);
  const all = saved === null || steps.includes(saved) ? steps : [...steps, saved];
  return [...new Set(all)].sort((a, b) => a - b);
}
