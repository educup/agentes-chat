import type { TFunction } from "i18next";
import type { Agent, AgentDetail } from "../api/types";
import { answersOthers, audienceOf, seesDetails } from "./audience";
import { formatMonth, formatPercent, formatShortDate, formatTokensShort, relativeTime } from "./format";
import { agentGrammar } from "./grammar";

/**
 * A teammate's private agent I see by its facts alone (the server's `factsOnly`, through "Editar agentes"): listed on
 * Equipe with a lock, its page its facts and this month's usage, never how it works, nothing to change.
 */
export const seesFactsOnly = (agent: { factsOnly?: boolean } | undefined) => agent?.factsOnly === true;

/**
 * A private agent whose page doesn't open for me: neither its details nor its facts. The server answers its link with
 * a 404; its messages in shared channels still say who wrote them.
 */
export const hidesAgentPage = (agent: Agent | undefined) =>
  !!agent && !seesDetails(agent) && !seesFactsOnly(agent) && !answersOthers(audienceOf(agent), agent.ownerUserId);

export interface AgentFact {
  key: "thinks" | "runs" | "tokens" | "budget" | "last";
  label: string;
  value: string;
}

/** A UTC day alone ("2026-12-09"), as the server sends someone else's personal agent's last activity. */
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** This month's usage on a facts page, web and phone alike: what thinks for it, runs, tokens, budget as a % (never money), last activity. */
export function agentUsageFacts(
  t: TFunction,
  locale: string,
  d: Pick<AgentDetail, "runsThisMonth" | "tokensThisMonth" | "budgetUsedPercent" | "lastActivityAt">,
  thinks: string | null,
  now = new Date(),
): AgentFact[] {
  // Someone else's personal agent comes without its activity (ADR 0283 §9): those rows are left out, never shown as 0.
  return [
    ...(thinks ? [{ key: "thinks" as const, label: t("agentSide.thinksWith"), value: thinks }] : []),
    ...(d.runsThisMonth === undefined
      ? []
      : [{ key: "runs" as const, label: t("agentPage.activity.runs"), value: String(d.runsThisMonth) }]),
    ...(d.tokensThisMonth === undefined
      ? []
      : [
          {
            key: "tokens" as const,
            label: t("agentPage.activity.tokens"),
            value: formatTokensShort(t, locale, d.tokensThisMonth),
          },
        ]),
    ...(d.budgetUsedPercent === undefined
      ? []
      : [
          {
            key: "budget" as const,
            label: t("agentPage.facts.budget"),
            value: t("agentPage.facts.budgetUsed", { percent: formatPercent(locale, d.budgetUsedPercent) }),
          },
        ]),
    {
      key: "last",
      label: t("agentPage.facts.last"),
      // Someone else's personal agent comes with its day alone (ADR 0283 §9): the day, never a time it doesn't have.
      value: !d.lastActivityAt
        ? t("agentPage.facts.never")
        : DAY_ONLY.test(d.lastActivityAt)
          ? formatShortDate(locale, `${d.lastActivityAt}T12:00:00.000Z`, false, "UTC")
          : relativeTime(t, locale, d.lastActivityAt, now),
    },
  ];
}

/** "Usage in November": the facts page's usage card title. */
export const usageTitle = (t: TFunction, locale: string, now = new Date()) =>
  t("agentPage.facts.usage", { month: formatMonth(locale, now) });

/** Who made it and when ("João, Nov 13"), or only when when its maker is gone. */
export const createdText = (
  t: TFunction,
  locale: string,
  d: Pick<AgentDetail, "createdAt" | "createdByUserId">,
  nameOf: (id: string) => string | undefined,
) => {
  const date = formatShortDate(locale, d.createdAt);
  const name = d.createdByUserId ? nameOf(d.createdByUserId) : undefined;
  return name ? t("agentPage.facts.createdBy", { name, date }) : date;
};

/**
 * What the locked block says: its workings stay with its owner (by name), whoever they ask to edit it and the admins;
 * with no one person answering for it, with whoever edits it and the admins.
 */
export const lockedText = (t: TFunction, agent: Pick<Agent, "name">, ownerName: string | undefined) =>
  ownerName
    ? t("agentPage.facts.locked", { ...agentGrammar(agent.name), owner: ownerName })
    : t("agentPage.facts.lockedNoOwner", agentGrammar(agent.name));
