import { expect, test } from "bun:test";
import { Glob } from "bun";

/*
 * ADR 0283 §5, thirty-third round, R14: a held message keeps in its row only the allowlisted part of its meta
 * (`held_meta_rule`, migration 0428): ids, enums, booleans, moments. Every server reader that decides by a key of a
 * notice's or a card's meta in SQL reads an allowlisted key, or is listed here with why it needs none (its messages are
 * never held, or it reads the words back through the held-text accessor). A new reader fails until it is classified.
 */

const MIGRATION = `${import.meta.dir}/../../db/migrations/0428_personal_audience_lock.sql`;
const BRANCHES =
  "notice|sayNow|actionCard|feedbackOffer|deviceWait|codeSuggestion|codeSession|calendarProposal|agentNote";
const READ = new RegExp(`'(${BRANCHES})'((?:->'[A-Za-z]+')*)->>'([A-Za-z]+)'`, "g");

/** Readers of keys outside the allowlist, each with why it needs none. */
const EXEMPT: Record<string, string> = {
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
