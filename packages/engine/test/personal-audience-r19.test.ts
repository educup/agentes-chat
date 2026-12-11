import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

/**
 * ADR 0283 §13, R19 (forty-third round): every message whose text or meta carries words a run produced links that run
 * through a key `run_provenance_of` reads (`agent_run_id`, `sayNow.runId`, `notice.refs.heldFrom`, `forRunId` through
 * `deliverNoticeToRun`, `choiceReply.id`/`blockReply.id`, a consultation's keys, `producerRunIds`), so the run that
 * reads it carries what that run reached. Every agent message the engine writes with no run as its author is listed
 * here, statically, per file: those that name their producer, and those that carry no words a reached run wrote, with
 * why. A new writer, or one that stops naming its producer, fails until it is classified.
 */
const LINK = /producerRunIds|heldFrom|forRunId|sayNow/;

/** Per file: how many such writers name their producer, and why each other one carries no reached run's words. */
const EXPECTED: Record<string, { linked: number; unlinked: string[] }> = {
  "brakes.ts": {
    linked: 1,
    unlinked: ["the autonomy digest: alert titles, from messages a held run's words never sit in (held out of band)"],
  },
  "browser/handoff.ts": { linked: 0, unlinked: ["fixed text and names"] },
  "budget-pause.ts": { linked: 0, unlinked: ["fixed text and the agent's name"] },
  "channel-joins.ts": { linked: 0, unlinked: ["names"] },
  "delivery.ts": { linked: 1, unlinked: [] },
  "device-waits.ts": { linked: 1, unlinked: [] },
  "external-agents/traffic.ts": { linked: 0, unlinked: ["an outside agent's words, none of our runs"] },
  "follow-through.ts": { linked: 1, unlinked: [] },
  "hand-off.ts": { linked: 1, unlinked: [] },
  "issues.ts": { linked: 1, unlinked: ["a reply mirrored to its task: a personal agent is never a task's assignee"] },
  "machine-access.ts": { linked: 2, unlinked: [] },
  "machine-tasks.ts": {
    linked: 2,
    unlinked: ["a task's start line: its title from `start_task`, refused to a reached run (`MISSION_REFUSED`)"],
  },
  "missions-engine.ts": { linked: 0, unlinked: ["a mission's inbox: mission tools are refused to a reached run"] },
  "missions.ts": { linked: 0, unlinked: ["a mission's post: mission tools are refused to a reached run"] },
  "parked-asks.ts": { linked: 0, unlinked: ["fixed text and a name"] },
  "right-hand-proactive.ts": { linked: 0, unlinked: ["the right hand's own posts: never a personal agent"] },
  "routines.ts": { linked: 0, unlinked: ["a reminder: `schedule_reminder` is refused to a reached run"] },
  "say-now.ts": { linked: 1, unlinked: [] },
  "talker.ts": { linked: 0, unlinked: ["the quick line: never for a personal agent's run"] },
  "team-map.ts": { linked: 0, unlinked: ["a person's reason for a move"] },
  "team-proposals.ts": { linked: 0, unlinked: ["a template's text (runs pass their own id)"] },
  "team-templates.ts": { linked: 0, unlinked: ["a template's greeting"] },
};

async function writers() {
  const out: Record<string, { linked: number; unlinked: number }> = {};
  for await (const file of new Glob("src/**/*.ts").scan(".")) {
    const text = await Bun.file(file).text();
    for (const m of text.matchAll(/type: "agent",[^\n]*?runId: null|^\s*runId: null,\s*$/gm)) {
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 400), at);
      const authored =
        m[0].includes('type: "agent"') ||
        /author: \{|author:\s*$|: \{ type: "agent"/.test(before.slice(-200)) ||
        /type: "agent",\s*$/.test(before.slice(-120));
      if (!authored) continue;
      const call = text.lastIndexOf("insertMessage", at);
      if (call < 0 || at - call > 1500) continue;
      const end = text.indexOf("\n  });", at);
      const call_ = text.slice(call, end < 0 ? at + 1500 : Math.min(end, at + 2500));
      const k = file.replace(/^src\//, "");
      out[k] ??= { linked: 0, unlinked: 0 };
      out[k][LINK.test(call_) ? "linked" : "unlinked"]++;
    }
  }
  return out;
}

describe("R19: a run's words name their run (forty-third round)", () => {
  test("every agent message written with no run as its author names its producer, or carries none of a reached run's words", async () => {
    const found = await writers();
    const expected = Object.fromEntries(
      Object.entries(EXPECTED).map(([file, e]) => [file, { linked: e.linked, unlinked: e.unlinked.length }]),
    );
    expect(Object.fromEntries(Object.entries(found).sort())).toEqual(
      Object.fromEntries(Object.entries(expected).sort()),
    );
  });
});
