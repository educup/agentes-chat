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
