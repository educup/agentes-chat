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
// Forty-third round: a mail grant takes the audience lock too (`agent_scopes_audience_lock`).
const AUDIENCE_WRITE =
  /insertMessage(WithRuns)?\(|postPauseCards\(|\.insert\((schema\.)?(agentConsultations|channelMembers|confidentialThreads|artifactVersions|liveDocUpdates|liveAssets|agentScopes)\)|insert into (agent_consultations|channel_members|messages|agent_scopes)\b|\.update\((schema\.)?(agentConsultations|agentScopes)\)|unheldToWorkspace\(|takeConsultation\(|deliverNotice(ToRun)?\(/;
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

/**
 * A held message's update takes the audience lock shared (its gate trigger); a delivery to a run takes it exclusively
 * (`audienceFirst`). Shared first, then exclusive, in one transaction, is an upgrade two of them deadlock on
 * (thirty-third round): the exclusive one comes first.
 */
const HELD_UPDATE =
  /\.update\((schema\.)?messages\)|\bpatchPending\(|\bsettle\(tx|update messages\b|\b(setCard|setActionCardIf|setHeldCardMeta)\(tx/g;
const EXCLUSIVE = /audienceFirst\(|audienceIfPersonal\(|lockAudience\(|relayLock\(|deliverNotice(ToRun|IfHeard)?\(/g;

async function upgrades() {
  const out: string[] = [];
  for await (const file of new Glob("src/**/*.ts").scan({ cwd: `${import.meta.dir}/..` })) {
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    for (const m of text.matchAll(/\.transaction\(/g)) {
      const start = m.index ?? 0;
      const body = text.slice(start, transactionEnd(text, start));
      const update = body.search(HELD_UPDATE);
      if (update < 0) continue;
      const exclusive = [...body.matchAll(EXCLUSIVE)].map((x) => x.index ?? 0);
      if (exclusive.length > 0 && Math.min(...exclusive) > update)
        out.push(`${file}:${text.slice(0, start).split("\n").length}`);
    }
  }
  return out;
}

describe("the audience lock before a run's row (R9)", () => {
  test("a transaction that updates a message and then delivers to a run takes the exclusive lock first", async () => {
    expect(await upgrades()).toEqual([]);
  });

  test("an agent's grant is an audience write (forty-third round, R13)", () => {
    for (const write of [
      ".insert(schema.agentScopes)",
      ".insert(agentScopes)",
      ".update(agentScopes)",
      "insert into agent_scopes",
    ])
      expect(AUDIENCE_WRITE.test(write)).toBe(true);
  });

  test("every transaction that locks a run's row and then takes the audience lock takes it first", async () => {
    expect(await offenders()).toEqual([]);
  });
});
