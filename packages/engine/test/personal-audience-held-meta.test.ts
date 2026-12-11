import { expect, test } from "bun:test";
import { Glob } from "bun";

/*
 * ADR 0283 §5, thirty-third round, R14: a held message keeps in its row only the allowlisted part of its meta
 * (`held_meta_rule`, migration 0442): ids, enums, booleans, moments. Every server reader that decides by a key of a
 * notice's or a card's meta in SQL reads an allowlisted key, or is listed here with why it needs none (its messages are
 * never held, or it reads the words back through the held-text accessor). A new reader fails until it is classified.
 */

const MIGRATION = `${import.meta.dir}/../../db/migrations/0442_personal_audience_lock.sql`;
const BRANCHES =
  "notice|noInternet|sayNow|actionCard|feedbackOffer|deviceWait|codeSuggestion|codeSession|calendarProposal|agentNote|usageWait|question|secretRequest|missionSuggestion|browserHandoff|canceled|workEnd|threadStart";
const READ = new RegExp(`'(${BRANCHES})'((?:->'[A-Za-z]+')*)->>'([A-Za-z]+)'`, "g");

/** Readers of keys outside the allowlist, each with why it needs none. */
const EXEMPT: Record<string, string> = {
  "usageWait.since": "the run's transcript (`runState`), not a message",
  "usageWait.parkedAt": "the run's transcript (`runState`), not a message",
  "notice.text":
    "a run's own returns (`runReturns`): a held line's words are read back through the held-text accessor (`heldMetaOf`)",
  "notice.from": "work analytics only: a held agent note counts as a person's line there, nothing else reads it",
  "notice.refs.check": "GitHub notices carry no run nor audience: never held",
  "actionCard.params.why": "the right hand's approvals digest: a workspace agent's card, never held",
  "actionCard.slot": "the right hand's week card: a workspace agent's card, never held",
  "actionCard.period": "the right hand's week card: a workspace agent's card, never held",
  "actionCard.from": "the right hand's week card: a workspace agent's card, never held",
};

async function allowlist() {
  const sql = await Bun.file(MIGRATION).text();
  const start = sql.indexOf("'{", sql.indexOf("FUNCTION held_meta_rule"));
  const end = sql.indexOf("}'::jsonb", start);
  return JSON.parse(sql.slice(start + 1, end + 1)) as Record<string, string>;
}

const allowed = (rules: Record<string, string>, path: string) =>
  path in rules ||
  (/^notice\.refs\.[A-Za-z]+Id$/.test(path) && "notice.refs.*Id" in rules) ||
  (/^notice\.refs\.[A-Za-z]+Ids$/.test(path) && "notice.refs.*Ids[]" in rules);

test("every server reader of a held notice's or card's meta reads an allowlisted key, or says why not", async () => {
  const rules = await allowlist();
  const open: string[] = [];
  const read = new Set<string>();
  for await (const file of new Glob("src/**/*.ts").scan({ cwd: `${import.meta.dir}/..` })) {
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    for (const m of text.matchAll(READ)) {
      const middle = (m[2] ?? "").match(/'([A-Za-z]+)'/g)?.map((x) => x.slice(1, -1)) ?? [];
      const path = [m[1], ...middle, m[3]].join(".");
      read.add(path);
      if (!allowed(rules, path) && !(path in EXEMPT)) open.push(`${file}: ${path}`);
    }
  }
  expect(open).toEqual([]);
  // Nothing exempt that no reader reads any more.
  expect(Object.keys(EXEMPT).filter((k) => !read.has(k))).toEqual([]);
});

test("the allowlist's notice kinds are exactly `NoticeKind`, so a new kind keeps its kind on a held row", async () => {
  const rules = await allowlist();
  const source = await Bun.file(`${import.meta.dir}/../src/notices.ts`).text();
  const start = source.indexOf("export type NoticeKind =");
  const kinds = [...source.slice(start, source.indexOf(";", start)).matchAll(/"([a-z_]+)"/g)].map((m) => String(m[1]));
  expect(kinds.length).toBeGreaterThan(0);
  expect(
    (rules["notice.kind"] ?? "")
      .replace(/^enum:/, "")
      .split("|")
      .sort(),
  ).toEqual([...kinds].sort());
});

test("a follow-up's and a say_now line's keys the server decides by are allowlisted", async () => {
  const rules = await allowlist();
  for (const key of [
    "notice.refs.state",
    "notice.refs.held",
    "notice.refs.wake",
    "notice.refs.at",
    "notice.refs.canceledAt",
    "notice.refs.canceledBy",
    "sayNow.runId",
    "sayNow.took[]",
    "sayNow.progress",
  ])
    expect(rules[key]).toBeDefined();
});

/** How each file that reads a notice's or card's meta in JS is safe for a held message (thirty-fifth round, R14). */
const KIND = "decides by the kind, state, ids or presence it reads: allowlisted keys";
const CARD =
  "a card's parser: on a held card its row carries the allowlisted part, and a state-only write merges into the held words (gate, R16; the card API is the computers front's)";
const OWN =
  "reads the held words through the accessor (`ownWordsForRun`, `heldWordsFor*`, `ownCardMeta`, `getMessageFor`)";
const NEVER = "the right hand's or the system's card: never held";
const WRITE = "writes the card (its words are the writer's), or names it in a comment";
const JS_READERS: Record<string, string> = {
  "admin-asks.ts": KIND,
  "agent-proposals.ts": CARD,
  "authority.ts": KIND,
  "brakes.ts": CARD,
  "browser/handoff.ts": OWN,
  "card-via.ts": KIND,
  "channel-lead.ts": WRITE,
  "chat-tools.ts": KIND,
  "code-sessions.ts": CARD,
  "code-suggestions.ts": WRITE,
  "consultations.ts": KIND,
  "context.ts": KIND,
  "context/proposals.ts": NEVER,
  "context/tools.ts": WRITE,
  "delivery.ts": WRITE,
  "device-waits.ts": OWN,
  "events.ts": WRITE,
  "executor.ts": KIND,
  "feedback-offers.ts": WRITE,
  "follow-through.ts": OWN,
  "git/github-events.ts": KIND,
  "jobs.ts": KIND,
  "message-preview.ts": KIND,
  "messages.ts": OWN,
  "notices.ts": KIND,
  "notification-producers.ts": KIND,
  "parked-asks.ts": KIND,
  "person-usage.ts": WRITE,
  "personal-agents/admit.ts": KIND,
  "personal-agents/held-text.ts": OWN,
  "personal-agents/plan-quotas.ts": CARD,
  "proxy-card.ts": CARD,
  "reply-policy.ts": KIND,
  "right-hand-approvals.ts": NEVER,
  "right-hand-proactive.ts": NEVER,
  "right-hand-rules.ts": NEVER,
  "run-inbox.ts": KIND,
  "run-stopped.ts": KIND,
  "run-tools.ts": KIND,
  "say-now.ts": OWN,
  "setup-tools.ts": WRITE,
  "stretch.ts": CARD,
  "surfaces/deliveries.ts": KIND,
  "talker.ts": WRITE,
  "team-proposals.ts": CARD,
  "team-week.ts": NEVER,
  "tools/gateway.ts": KIND,
  "usage-pause.ts": CARD,
  "workspace-actions.ts": CARD,
  "works.ts": WRITE,
};

test("every file that reads a notice's or card's meta in JS is listed with how it is safe for a held message", async () => {
  const read =
    /meta\??\.(actionCard|notice|sayNow|deviceWait|feedbackOffer|codeSuggestion|codeSession|calendarProposal|browserHandoff)\b/;
  const found: string[] = [];
  for await (const file of new Glob("src/**/*.ts").scan({ cwd: `${import.meta.dir}/..` }))
    if (read.test(await Bun.file(`${import.meta.dir}/../${file}`).text())) found.push(file.replace(/^src\//, ""));
  expect(found.sort()).toEqual(Object.keys(JS_READERS).sort());
});
