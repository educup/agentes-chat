import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * ADR 0283 §13: held words (a message stored with an audience, or what a run held to one produced) enter what an AI
 * reads only through `admitHeld` (a run that keeps their audience) or, for a reader that keeps none, its SQL forms
 * `heldMessageSql` / `heldItemSql` (they are left out). Every engine module that reads a message's text or a run's
 * transcript either goes through one of them, or is listed here with why its text never reaches an AI that way. A new
 * reader fails this test until it does one or the other.
 */

const SRC = join(import.meta.dir, "..", "src");

const READS = /messages\.body|getMessage\(|agentRuns\.transcript/;
const ADMITS = /\b(admitHeld|admitHeldMessages|admitHeldItems|heldMessageSql|heldItemSql|agentsDmReads)\(/;

/** Modules that read message text or transcripts but hand none of it to an AI as another's words, and why. */
const NOT_TO_AN_AI: Record<string, string> = {
  "agent-proposals.ts": "a proposal card's meta, for the person deciding it",
  "approvals.ts": "writes a note into the waiting run's own transcript",
  "apps/tools.ts": "an integration app's tools act as a person, with that person's reads",
  "authority.ts": "reads flags of a run's own transcript (who it works for)",
  "brains/select.ts": "the run's own prompt parts, for its cache keys",
  "brakes.ts": "whether the last word in the run's own conversation is still an ask (no text out)",
  "browser/handoff.ts": "the run's own waiting calls (ids only)",
  "budget-pause.ts": "the chain root a person wrote, for that person's budget card",
  "cancel.ts": "edits the run's own transcript",
  "channel-lead.ts": "a held work's report reaches no judge (`standingJudge` refuses held runs) and no lead",
  "code-sessions.ts": "a code session's origin cards, for people",
  "code-suggestions.ts": "the run's own trigger, and a suggestion card for the person deciding it",
  "computer-queue.ts": "writes flags into the run's own transcript",
  "confidential-prune.ts": "erases sealed text",
  "confidential.ts": "a comment",
  "context/asked.ts": "a person's own words (what they typed)",
  "context/backfill.ts": "a person's own words, for memory trust",
  "context/feedback.ts": "reactions and corrections a person makes on a message",
  "context/proposals.ts": "a person's own words",
  "continue-run.ts": "the stopped run's own transcript, carried on with its provenance (`absorbRun`)",
  "dashboards/pin.ts": "a person picks blocks to pin from messages they read",
  "device-waits.ts": "the run's own waiting calls",
  "dispatch.ts": "the message that starts runs; the runs keep its audience (`startOrJoinRun`, `personal_run_taint`)",
  "dms.ts": "a person's DM list previews",
  "follow-through.ts": "a person cancels a follow-up",
  "git/github-events.ts": "a person answers a GitHub notice",
  "hand-off.ts": "the run's own trigger, for a judge that refuses held runs (`standingJudge`)",
  "issues.ts": "a person makes a task from a message, or a task's card",
  "issue-tools.ts": "files of the run's own trigger",
  "key-line.ts": "writes the run's own transcript",
  "link-preview-scope.ts": "which links of a message a viewer may preview",
  "live/resolve.ts": "a person resolves a comment",
  "live-steer.ts": "messages already delivered to the run (its inbox): it keeps their audience (`personal_run_taint`)",
  "machine-outages.ts": "flags of waiting runs' transcripts",
  "machine-tasks.ts": "the run's own trigger and routine brief",
  "management.ts": "the runs list people read",
  "message-links.ts": "describes messages its callers admitted (`read_conversation`, `search_context`)",
  "messages.ts": "the message store and people's views (quotes a person makes)",
  "mission-context.ts": "the run's own trigger",
  "mission-sync.ts": "files a mission's messages attach",
  "mission-tools.ts": "the run's own trigger",
  "no-ai.ts": "the run's own trigger, for its no-AI card",
  "notification-producers.ts": "notifications for people, narrowed by `messages.audience`",
  "operator-content-reads.ts": "the operator console's audited reads (people, ADR 0273)",
  "operator-reveal.ts": "the operator console's audited reads (people)",
  "operator-review.ts": "the operator console's audited reads (people)",
  "operator-runs.ts": "lengths and flags for the operator console",
  "outside.ts": "a person's own words",
  "parked-asks.ts": "the judge reads the triage snapshot, which leaves held words out (`catch-up-triage.ts`)",
  "personal-agents/activity.ts": "live events for people, narrowed by `messages.audience`",
  "person-usage-report.ts": "a person's own usage report",
  "pins.ts": "a person pins a message",
  "proxy-card.ts": "a person's typed proxy address",
  "reach.ts": "settles a message's routing (no text out)",
  "recovery.ts": "the run's own trigger, resumed",
  "requester.ts": "the person who asked",
  "right-hand-approvals.ts": "the chain root a person wrote, for that person's right hand",
  "right-hand-proactive.ts": "a card on a message",
  "routines.ts": "a person makes a reminder from a message",
  "run-hold.ts": "flags of the run's own transcript",
  "run-inbox.ts": "hands messages on to runs, which keep each one's audience",
  "run-state.ts": "a column helper",
  "runs.ts": "the run's own transcript",
  "run-tools.ts": "the run's own transcript",
  "say-now.ts": "the run's own lines",
  "search.ts": "the search index and people's results; a run's hits pass `search_context`'s admission",
  "send-file-tools.ts": "an address a person typed",
  "skill-library.ts": "people's own typed asks, and the skill page people read",
  "steering.ts": "the run's own trigger",
  "stretch.ts": "a stretch card's meta",
  "surfaces/reactions.ts": "a person reacts from a surface",
  "talk-asks.ts": "a person asks to talk",
  "team-proposals.ts": "a person decides a card",
  "team-templates.ts": "a person decides a card",
  "team-week.ts": "a person acts on a card",
  "tools/connector-first.ts": "a person's own words",
  "usage-pause.ts": "flags of waiting runs' transcripts",
  "voice.ts": "a comment",
  "waits.ts": "the run's own waiting calls",
  "wiki-dm.ts": "writes a held wiki edit into a DM (the message gate checks it)",
  "wiki.ts": "backlinks shown to people; a person's source block",
  "workspace-actions.ts": "a person decides a card",
};

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });

describe("held words reach an AI only through admitHeld (ADR 0283 §13)", () => {
  const readers = sources(SRC)
    .map((path) => ({ file: relative(SRC, path), text: readFileSync(path, "utf8") }))
    .filter((f) => READS.test(f.text));

  test("every module that reads message text or a transcript admits held words or says why it needn't", () => {
    const unexplained = readers.filter((f) => !ADMITS.test(f.text) && !NOT_TO_AN_AI[f.file]).map((f) => f.file);
    expect(unexplained).toEqual([]);
  });

  test("the list names no module that doesn't read text, nor one that admits already", () => {
    const stale = Object.keys(NOT_TO_AN_AI).filter((file) => {
      const found = readers.find((f) => f.file === file);
      return !found || ADMITS.test(found.text);
    });
    expect(stale).toEqual([]);
  });

  test("the prompt and tool readers admit: history, recall, search, expand, agents' DMs, triage, external agents", () => {
    for (const file of [
      "context.ts",
      "context/tools.ts",
      "agents-dm-reads.ts",
      "catch-up-triage.ts",
      "catch-up.ts",
      "external-agents/traffic.ts",
      "external-agents/wakes.ts",
      "router.ts",
      "talker-snapshot.ts",
      "works.ts",
      "consultations.ts",
    ]) {
      expect([file, ADMITS.test(readFileSync(join(SRC, file), "utf8"))]).toEqual([file, true]);
    }
  });
});
