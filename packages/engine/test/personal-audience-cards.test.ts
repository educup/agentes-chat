import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { CARD_EVENTS } from "../src/personal-agents/activity";
import { CARD_STATE_KEYS } from "../src/personal-agents/card-state";

/*
 * ADR 0283 §13, thirty-fifth round (R16): an interactive card's held state has one writer (`setCardState`) and its live
 * events one projection (`CARD_EVENTS` in `channelActivityForViewers`). This inventory names every card kind of this
 * front and fails when a writer or a publisher goes around them.
 */

const SRC = join(import.meta.dir, "..", "src");
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
const files = sources(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, "utf8") }));

/** The card kinds: their meta key (state on the message) or none (state in their own table), and their live event. */
const CARDS = [
  { kind: "device wait", key: "deviceWait", event: "device_wait.updated" },
  { kind: "browser/desktop hand-over", key: "browserHandoff", event: "browser.handoff.updated" },
  { kind: "block (a draw, a form)", key: null, event: "block.state" },
  { kind: "poll", key: null, event: "poll.updated" },
  { kind: "choice card", key: null, event: "choices.updated" },
] as const;

describe("held cards: one state writer, one live projection (R16)", () => {
  test("every card kind's live event is projected by what it is the state of", () => {
    for (const card of CARDS) expect(Object.keys(CARD_EVENTS)).toContain(card.event);
  });

  test("every card kind with its state on its message is written only through `setCardState`", () => {
    const keyed = CARDS.flatMap((c) => (c.key ? [c.key] : []));
    expect([...CARD_STATE_KEYS].sort()).toEqual([...keyed].sort());
    for (const key of keyed) {
      // A direct write of the key on a message's meta (`jsonb_set(… '{key}' …)` or `{key,…}`), anywhere but the writer.
      const direct = new RegExp(`jsonb_set\\([^;]*'\\{${key}[,}]`);
      const writers = files.filter((f) => f.file !== "personal-agents/card-state.ts" && direct.test(f.text));
      expect(writers.map((f) => f.file)).toEqual([]);
    }
  });

  test("every publisher of a card event is a known card kind's", () => {
    const published = new Set<string>();
    for (const f of files)
      for (const match of f.text.matchAll(/type: "((?:[a-z_]+\.)+(?:updated|state))"/g))
        if (match[1] && /(block\.state|poll\.|choices\.|device_wait\.|browser\.handoff\.)/.test(match[1]))
          published.add(match[1]);
    expect([...published].filter((type) => !(type in CARD_EVENTS))).toEqual([]);
  });
});

/**
 * Every top-level key of a message's meta the engine writes after the message exists (thirty-fifth round, R16): an
 * update of a held message keeps the readers it was checked for (`personal_audience_gate`: no reader check for a
 * message updated where it is, its words held to its stored audience), so none of these gets stuck after someone joins;
 * and the live event that carries the change, scoped to those readers (`PRIVATE_CARD_EVENTS` or `CARD_EVENTS`), or none.
 */
const META_WRITES: Record<string, string> = {
  actionCard: "action_card.updated, agent.proposal.updated, card.delegate: the message's stored audience",
  actionNotes: "message.actions: a personal agent's notes to its owner alone",
  calendarProposal: "calendar.proposal.updated: the message's stored audience",
  canceled: "no live event of its own (run.continued names the run)",
  codeSession: "no live event (who was told)",
  codeSuggestion: "code.suggestion: the message's stored audience",
  feedbackOffer: "feedback_offer.updated: the message's stored audience",
  heldAsks: "no live event (bookkeeping)",
  missionSuggestion: "mission.updated: the mission's thread, never the suggestion's words",
  noInternet:
    "message.created again for the line it ends (`noInternetOver`), as any message: by its stored audience; ids and a time only (allowlisted)",
  notice: "no live event (a notice's refs)",
  question: "question.answered: the message's stored audience",
  reach: "agent.consulting: no words",
  replyChips: "no live event (the reply's chips, read with the message)",
  resolved: "no live event (bookkeeping)",
  secretRequest: "secret.updated: the message's stored audience",
  steeredRunIds: "no live event (bookkeeping)",
  stopOfRunIds: "no live event (bookkeeping)",
  stoppedRunIds: "no live event (bookkeeping)",
  surfaceOffer: "no live event (read with the message)",
  threadStart: "thread.updated: counts, never words (a known limit: a held reply's existence)",
  triage: "no live event (bookkeeping)",
  usageWait: "no live event (the pause's card, read with the message)",
  // Keys a statement merges whole (`meta || …`) or names at run time (a run's ending): bookkeeping and codes.
  "(merge)": "a body code or a run's ending: codes and ids",
};

test("every key the engine writes on an existing message's meta is listed with its live event", () => {
  const written = new Set<string>();
  for (const f of files) {
    for (const m of f.text.matchAll(/jsonb_set\(\$\{(?:schema\.)?messages\.meta\}, '\{([A-Za-z]+)/g))
      written.add(m[1] ?? "");
    for (const m of f.text.matchAll(/\$\{(?:schema\.)?messages\.meta\} - '([A-Za-z]+)'/g)) written.add(m[1] ?? "");
    if (/\$\{(?:schema\.)?messages\.meta\} \|\| |jsonb_set\(\$\{(?:schema\.)?messages\.meta\}, array\[/.test(f.text))
      written.add("(merge)");
  }
  const card = new Set<string>(CARD_STATE_KEYS);
  expect([...written].filter((k) => !(k in META_WRITES) && !card.has(k)).sort()).toEqual([]);
  expect(
    Object.keys(META_WRITES)
      .filter((k) => !written.has(k))
      .sort(),
  ).toEqual([]);
});
