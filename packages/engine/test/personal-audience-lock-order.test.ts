import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

/**
 * ADR 0283 §13, R9 (twenty-ninth round): a transaction that locks a run's row and then writes something that takes the
 * workspace's audience lock (a message the gate holds, a pause card, a consultation's row) takes the audience lock
 * first. Every such transaction in the engine is enumerated here, statically: one that locks a run's row (`for update`
 * or `for share` on `agent_runs`) and then, before its transaction ends, makes one of those writes, must take the audience
 * lock earlier in that transaction (`audienceFirst`, `audienceShared`, `lockAudience`, `asEditingRun`, `relayLock`).
 */
const ROW_LOCK = /\.for\("(update|share)"\)|for (update|share)\b/gi;
/**
 * Calls that lock a run's row without saying so (R13, thirty-first round): they start, join, queue on, move or claim a
 * run, or update its row.
 */
const IMPLICIT_ROW_LOCK = /\b(startOrJoinRun|queueOnRun|transitionRun|claimStale)\(|\.update\((schema\.)?agentRuns\)/g;
const AUDIENCE_WRITE =
  /insertMessage(WithRuns)?\(|postPauseCards\(|\.insert\((schema\.)?(agentConsultations|channelMembers|confidentialThreads|artifactVersions|liveDocUpdates|liveAssets)\)|insert into (agent_consultations|channel_members|messages)\b|\.update\((schema\.)?agentConsultations\)|unheldToWorkspace\(|takeConsultation\(|deliverNotice(ToRun)?\(/;
const AUDIENCE_FIRST = /audienceFirst\(|audienceShared\(|lockAudience\(|asEditingRun\(|relayLock\(/;

/** Where the `.transaction(` call opened at `opened` ends: its parentheses balanced, strings and comments skipped. */
function transactionEnd(text: string, opened: number) {
  let depth = 0;
  let quote: string | null = null;
  for (let i = text.indexOf("(", opened); i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && text[i + 1] === "/") i = text.indexOf("\n", i);
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** The transaction `at` is inside, as [start, end), or null. */
function transactionAround(text: string, at: number): [number, number] | null {
  let opened = text.lastIndexOf(".transaction(", at);
  while (opened >= 0) {
    const end = transactionEnd(text, opened);
    if (end > at) return [opened, end];
    opened = text.lastIndexOf(".transaction(", opened - 1);
  }
  return null;
}

async function offenders() {
  const out: string[] = [];
  for await (const file of new Glob("src/**/*.ts").scan({ cwd: `${import.meta.dir}/..` })) {
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    for (const m of text.matchAll(ROW_LOCK)) {
      const at = m.index ?? 0;
      const before = text.slice(0, at);
      const statement = before.slice(Math.max(before.lastIndexOf("select"), at - 700));
      if (!/agentRuns|agent_runs/.test(statement)) continue;
      const opened = before.lastIndexOf(".transaction(");
      if (opened < 0) continue;
      const next = text.indexOf(".transaction(", at);
      const rest = text.slice(at, Math.min(next < 0 ? text.length : next, at + 4000));
      if (AUDIENCE_WRITE.test(rest) && !AUDIENCE_FIRST.test(text.slice(opened, at)))
        out.push(`${file}:${before.split("\n").length}`);
    }
    for (const m of text.matchAll(IMPLICIT_ROW_LOCK)) {
      const at = m.index ?? 0;
      const around = transactionAround(text, at);
      if (!around) continue;
      const [opened, end] = around;
      // Anywhere in its transaction: a write defined before the lock (a closure) may run after it.
      const whole = text.slice(opened, end);
      if (AUDIENCE_WRITE.test(whole) && !AUDIENCE_FIRST.test(text.slice(opened, at)))
        out.push(`${file}:${text.slice(0, at).split("\n").length}`);
    }
    // A helper that locks the asking run's row (`unheldToWorkspace`): every transaction calling it takes the lock first.
    for (const m of text.matchAll(/await unheldToWorkspace\(/g)) {
      const at = m.index ?? 0;
      const opened = text.lastIndexOf(".transaction(", at);
      if (!/audienceShared\(/.test(text.slice(opened, at))) out.push(`${file}:${text.slice(0, at).split("\n").length}`);
    }
  }
  return out;
}

describe("the audience lock before a run's row (R9)", () => {
  test("every transaction that locks a run's row and then takes the audience lock takes it first", async () => {
    expect(await offenders()).toEqual([]);
  });
});
