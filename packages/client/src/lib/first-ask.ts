import type { TFunction } from "i18next";
import { APP_CLIENTS, type AppClient } from "./app-clients";

/*
 * Asking the person's own AI for their first agent (ADR 0119, ADR 0264): the assistants to ask, the request pasted into
 * a new conversation with one, and the answer pasted back when it has no connector. Shared by the web's and the
 * phone's onboarding.
 */

/** Who asks: a team's owner, a member who just joined, or a personal workspace. */
export type AskVariant = "team" | "member" | "personal";

/** How often an ask asks for the proposal: the onboarding has no socket to say it arrived. */
export const PROPOSALS_POLL_MS = 4000;
/** How often the person's apps are read while an ask shows, so "Connected" appears once the sign-in is done. */
export const APPS_POLL_MS = 5000;
/** After this long with nothing, what to check. */
export const STUCK_MS = 2 * 60_000;

/** The assistants first in the row, the most used first; every other app of the list after them, in its order. */
const FIRST = ["chatgpt", "gemini", "claude", "grok", "perplexity", "copilot_ides", "cursor", "le_chat", "vscode"];
const rank = (id: string) => {
  const i = FIRST.indexOf(id);
  return i < 0 ? FIRST.length : i;
};

/** The maker a mark stands for, so a connected app's verified brand matches the clients it covers. */
const MAKER: Record<string, string> = { claude_code: "claude", codex: "openai" };
export const makerOf = (mark: string | null) => (mark ? (MAKER[mark] ?? mark) : null);

/**
 * The row of assistants: "Other app" asks for a token, which the onboarding has no place for (other agent apps go
 * through the import); one assistant per maker, its chat app before its coding tools (a maker's second one asks the
 * same AI), the most used first.
 */
export const ASK_CLIENTS: readonly AppClient[] = APP_CLIENTS.filter((c) => c.id !== "other")
  .sort((a, b) => rank(a.id) - rank(b.id) || Number(a.group !== "chat") - Number(b.group !== "chat"))
  .filter((c, i, all) => all.findIndex((x) => makerOf(x.mark) === makerOf(c.mark)) === i);

/**
 * The request the person pastes into a new conversation with their AI: the opening and what to read first in the
 * variant's words, the same interview and job descriptions for all, then how to send it: `propose_first_agents`, or,
 * with no connector (`json`), an opening that says none and a JSON answer to paste here, its example under the line.
 * The JSON answer also gives each routine as a cron: the routines read one with no model, and a workspace still
 * waiting for its plan has none to read the schedule's words (ADR 0264).
 */
export function askPrompt(t: TFunction, variant: AskVariant, org: string, json = false): string {
  const open = json
    ? t(`onboarding.ask.prompt.json.${variant}`, { org })
    : t(`onboarding.ask.prompt.${variant}.open`, { org });
  const design = json
    ? t("common.joinSentences", { a: t("onboarding.ask.prompt.design"), b: t("onboarding.ask.prompt.json.cron") })
    : t("onboarding.ask.prompt.design");
  const send = json
    ? `${t("onboarding.ask.prompt.json.send")}\n${t("onboarding.ask.prompt.json.example")}`
    : t(`onboarding.ask.prompt.${variant}.send`, { org });
  return [
    open,
    t(`onboarding.ask.prompt.${variant}.know`, { org }),
    t("onboarding.ask.prompt.interview"),
    design,
    send,
  ].join("\n\n");
}

/**
 * The answer pasted: the JSON in it (the AI may wrap it in words or a code block), or null when there is none. The
 * server checks its shape.
 */
export function pastedProposal(text: string): unknown {
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to <= from) return null;
  try {
    return JSON.parse(text.slice(from, to + 1));
  } catch {
    return null;
  }
}
