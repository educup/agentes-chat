import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

/**
 * ADR 0283 §13, R19 (forty-third and forty-fifth rounds): every message whose text or meta carries words a run produced
 * links that run through a key `run_provenance_of` reads (`agent_run_id`, `sayNow.runId`, `notice.refs.heldFrom`,
 * `choiceReply.id`/`blockReply.id`, a consultation's keys, `producerRunIds`), so the run that reads it carries what that
 * run reached. Every writer of an agent's message is listed here, statically, per file, by what the call itself says
 * (its balanced parentheses, nothing around it, comments taken out):
 * - `run`: written as its run (`runId` set: `agent_run_id`);
 * - `linked`: no run as author, and the call names its producer (`producerRunIds`, `heldFrom`, `sayNow`, a
 *   consultation's id);
 * - `stamped`: `deliverNoticeToRun`/`deliverNoticeIfHeard`, which stamp `heldFrom` on every notice (a consultation's
 *   keep their own keys);
 * - `edit`: an edit made as a run (`asEditingRun`), which must name that run too;
 * - a mission's line (`tellMainSession`) and a message written directly (`.insert(messages)`), each by its callers or
 *   its values (forty-seventh round);
 * - every other one, with why it carries no reached run's words.
 * A new writer, or one that stops naming its producer, fails until it is classified.
 */
const LINK = /producerRunIds|heldFrom|sayNow|consultationId/;
const WRITER =
  /(?<![\w.])(insertMessage|insertMessageWithRuns|deliverNotice|deliverNoticeToRun|deliverNoticeIfHeard|asEditingRun|tellMainSession)\(|(\.insert)\(/g;

type Counts = { run?: number; linked?: number; stamped?: number; edit?: number; unlinked?: string[] };

const EXPECTED: Record<string, Counts> = {
  // A clip's post and its notice (ADR 0293): the run's caption, prompt and follow-up, named by `row.runId`.
  "videos.ts": { linked: 2 },
  "agent-hub/operations.ts": { unlinked: ["fixed approval prompt for a person's request, with private card metadata"] },
  "agent-media.ts": { run: 1 },
  "agent-proposals.ts": { stamped: 1 },
  "blocks.ts": { stamped: 1, linked: 1 },
  "brakes.ts": {
    run: 1,
    stamped: 2,
    linked: 1,
    unlinked: ["the autonomy digest: alert titles, from messages a held run's words never sit in (held out of band)"],
  },
  "browser/handoff.ts": { run: 1, unlinked: ["fixed text and names"] },
  "budget-pause.ts": { unlinked: ["fixed text and the agent's name"] },
  "calendar.ts": { run: 1 },
  "cancel.ts": { run: 1 },
  "channel-joins.ts": { unlinked: ["a join line: names", "a welcome's notice: names and the channel's own words"] },
  "channel-lead.ts": { unlinked: ["a work's report to the lead: an unheld result's body (a held one's is empty)"] },
  "chat-tools.ts": { run: 2 },
  "code-sessions.ts": {
    unlinked: ["a code session's milestone: its title and PR, from `suggest_code_session`, refused to a reached run"],
  },
  "code-suggestions.ts": { stamped: 1 },
  "connectors/connect-cards.ts": { stamped: 1 },
  "consultations.ts": {
    run: 2,
    stamped: 5,
    unlinked: [
      "an answer written for its asker: a consultation notice, by its consultation's keys",
      "a hand-off's trace: by its consultation's keys",
    ],
  },
  "context/asked.ts": { run: 1, stamped: 1 },
  "context/proposals.ts": { stamped: 1 },
  "continuation.ts": { stamped: 2 },
  "delivery.ts": { unlinked: ["`deliverNotice` itself: its callers are listed"] },
  "device-waits.ts": { linked: 1 },
  "executor.ts": { stamped: 1, run: 1 },
  // An outside agent's words: an answer to a question names the run here that handed it over (`producerRunIds`, phase
  // 4); a post that answers nothing was handed nothing by a run of ours.
  "external-agents/traffic.ts": { linked: 1 },
  "first-delivery.ts": { unlinked: ["a first delivery's brief: the person's own task and routine"] },
  "follow-through.ts": { linked: 1, stamped: 1 },
  "git/github-events.ts": {
    stamped: 1, // GitHub activity delivered to the active run that opened the item.
    unlinked: ["GitHub's words and names", "GitHub's words and names", "GitHub's words and names"],
  },
  "hand-off.ts": { edit: 1, linked: 2 },
  "issues.ts": {
    run: 1,
    linked: 1,
    unlinked: ["a reply mirrored to its task: a personal agent is never a task's assignee"],
  },
  "live/comment-tools.ts": { run: 1 },
  "live/conversation.ts": {
    unlinked: ["a file conversation's root: its title, the file's, read only through the file's own gate"],
  },
  "machine-access.ts": { stamped: 1, linked: 2 },
  "machine-tasks.ts": {
    linked: 2,
    unlinked: [
      "a task's resumed or offline line (`postTaskNotice`): its title from `start_task`, refused to a reached run",
    ],
  },
  "media-tools.ts": { run: 1 },
  "missions-engine.ts": {
    linked: 1,
    unlinked: ["a mission's queued texts: people's and the mission's own", "the keep-going prompt: fixed text"],
  },
  "missions.ts": {
    unlinked: [
      "a mission's post: mission tools are refused to a reached run",
      "the plan prompt: the mission's goal, a person's",
      "a text to the main session: a person's or the mission's",
      "the plan prompt again, for a new brain",
    ],
  },
  "mission-sync.ts": { linked: 1 },
  "no-ai.ts": { run: 2 },
  "parked-asks.ts": { unlinked: ["fixed text and a name"] },
  "proxy-card.ts": { run: 1, stamped: 1 },
  "recovery.ts": { run: 1 },
  "right-hand-follow.ts": { unlinked: ["the right hand's notice: by its consultation's keys; never a personal agent"] },
  "right-hand-proactive.ts": { unlinked: ["the right hand's own posts: never a personal agent"] },
  "routines.ts": { unlinked: ["a reminder: `schedule_reminder` is refused to a reached run"] },
  "run-resume.ts": {
    stamped: 2,
    unlinked: ["`deliverNoticeToRun` itself, its notice stamped", "`deliverNoticeToRun` itself, its notice stamped"],
  },
  "run-stopped.ts": { unlinked: ["who stopped a run, and the reason they gave"] },
  "run-tools.ts": { run: 1 },
  "say-now.ts": { linked: 1 },
  "setup-tools.ts": { run: 5 },
  "skill-tools.ts": { run: 1 },
  "stretch.ts": { unlinked: ["a pause card: names and limits"] },
  "task-conversation.ts": {
    unlinked: [
      "a task conversation's root: its title; a held run makes no task, one made from a held message carries none of it",
      "a task's comments moved to its conversation: `comment_issue` is refused to a reached run",
    ],
  },
  "talker.ts": { unlinked: ["the quick line: never for a personal agent's run"] },
  "team-map.ts": { unlinked: ["a person's reason for a move"] },
  "team-proposals.ts": { run: 1, stamped: 1, unlinked: ["a template's text (runs pass their own id)"] },
  "team-templates.ts": { unlinked: ["a template's greeting"] },
  "wiki-dm.ts": { linked: 1 },
  "workspace-actions.ts": { run: 1 },
  "works.ts": { run: 6, stamped: 1, unlinked: ["people's asks passed to ended work"] },
};

/** Where the call opened at `open` (its name's start) ends: parentheses balanced, strings and comments skipped. */
function callEnd(text: string, open: number) {
  let depth = 0;
  let quote: string | null = null;
  for (let i = text.indexOf("(", open); i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && text[i + 1] === "/") i = text.indexOf("\n", i);
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

/** Whether the row a direct insert writes spreads anything at its top level (fifty-first round): it may set the author. */
function rowSpreads(call: string) {
  const open = call.search(/\.values\(\s*\{/);
  if (open < 0) return false;
  let depth = 0;
  let quote: string | null = null;
  for (let i = call.indexOf("{", open); i < call.length; i++) {
    const c = call[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") {
      if (--depth === 0) return false;
    } else if (depth === 1 && call.startsWith("...", i)) return true;
  }
  return false;
}

/** What one writer call is, by its own text; null when it writes no agent's message. */
export function classify(kind: string, raw: string): keyof Omit<Counts, "unlinked"> | "unlinked" | null {
  // A link in a comment is no link.
  const call = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  if (kind === ".insert") {
    if (!/^\.insert\((schema\.)?messages\)/.test(call)) return null;
    // Its rows built elsewhere count as an agent's until classified.
    const literal = /\.values\(\s*\{/.test(call);
    // A literal row is a person's only when it says so outright (forty-ninth round): an author from a variable or a
    // spread counts as an agent's until classified.
    const person = /authorType: "person"/.test(call) && !/"agent"/.test(call) && !rowSpreads(call);
    if (literal ? person : !/\.values\(/.test(call)) return null;
    if (/agentRunId: (?!null)/.test(call)) return "run";
    return LINK.test(call) ? "linked" : "unlinked";
  }
  if (kind === "tellMainSession") return LINK.test(call) ? "linked" : "unlinked";
  if (kind === "deliverNoticeToRun" || kind === "deliverNoticeIfHeard") return "stamped";
  if (kind === "asEditingRun") return LINK.test(call) ? "edit" : "unlinked";
  if (kind === "deliverNotice") return LINK.test(call) ? "linked" : "unlinked";
  // An agent's message: its author an agent, or built elsewhere (a variable, a spread, a choice of two).
  const agent = /type: "agent"/.test(call) || /\bauthor(,|: [\w.]+[,\n])/.test(call) || /\.\.\.\w*[Aa]uthor/.test(call);
  if (!agent) return null;
  if (/\brunId(,|: (?!null)[\w.?]+)/.test(call) && !/runId: null/.test(call)) return "run";
  return LINK.test(call) ? "linked" : "unlinked";
}

async function writers() {
  const out: Record<string, Record<string, number>> = {};
  // From this package, wherever the tests run from (CI runs them from the repository's root).
  for await (const file of new Glob("src/**/*.ts").scan({ cwd: `${import.meta.dir}/..` })) {
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    for (const m of text.matchAll(WRITER)) {
      const at = m.index ?? 0;
      const line = text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at));
      if (/function |import |^\s*\*|^\s*\/\//.test(line)) continue;
      // A direct insert is read with the values it writes.
      const name = m[1] ?? m[2] ?? "";
      const values = name === ".insert" ? text.indexOf(".values(", at) : -1;
      const end = values > at && values - at < 300 ? callEnd(text, values) : callEnd(text, at);
      const kind = classify(name, text.slice(at, end));
      if (!kind) continue;
      const key = file.replace(/^src\//, "");
      const counts = out[key] ?? {};
      counts[kind] = (counts[kind] ?? 0) + 1;
      out[key] = counts;
    }
  }
  return out;
}

describe("R19: a run's words name their run (forty-third and forty-fifth rounds)", () => {
  test("every agent message a writer makes names its run, or carries none of a reached run's words", async () => {
    const found = await writers();
    const expected = Object.fromEntries(
      Object.entries(EXPECTED).map(([file, { unlinked, ...rest }]) => [
        file,
        { ...rest, ...(unlinked?.length ? { unlinked: unlinked.length } : {}) },
      ]),
    );
    const sorted = (o: Record<string, Record<string, number>>) =>
      Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
    expect(sorted(found)).toEqual(sorted(expected));
  });

  test("what `stamped` counts on: `deliverNoticeToRun` names its run on every notice but a consultation's", async () => {
    const text = await Bun.file(`${import.meta.dir}/../src/run-resume.ts`).text();
    expect(text).toContain(
      "notice: notice.refs?.consultationId ? notice : { ...notice, refs: { ...notice.refs, heldFrom: run.id } },",
    );
  });

  test("a call is read by itself: a link around it never counts", () => {
    expect(classify("insertMessage", `insertMessage(tx, { author: { type: "agent", runId: null }, body })`)).toBe(
      "unlinked",
    );
    expect(
      classify(
        "insertMessage",
        `insertMessage(tx, { author: { type: "agent", runId: null }, meta: { producerRunIds } })`,
      ),
    ).toBe("linked");
    expect(classify("deliverNotice", "deliverNotice(tx, { forRunId: run.id, notice })")).toBe("unlinked");
    expect(classify("insertMessage", "insertMessage(tx, { author, body })")).toBe("unlinked");
    expect(classify("insertMessage", `insertMessage(tx, { author: { type: "person", userId } })`)).toBeNull();
    // A link only in a comment, or a writer whose callers must pass it.
    expect(
      classify("insertMessage", `insertMessage(tx, { author: { type: "agent", runId: null }, // producerRunIds\n })`),
    ).toBe("unlinked");
    expect(classify("tellMainSession", "tellMainSession(deps, m, text, { kind })")).toBe("unlinked");
    expect(classify(".insert", `.insert(messages).values({ authorType: "agent", body })`)).toBe("unlinked");
    expect(classify(".insert", ".insert(messages).values({ authorType: kind, body })")).toBe("unlinked");
    expect(classify(".insert", ".insert(messages).values({ ...row, body })")).toBe("unlinked");
    expect(classify(".insert", `.insert(messages).values({ authorType: "person", body })`)).toBeNull();
    expect(classify(".insert", `.insert(messages).values({ authorType: "person", ...row, body })`)).toBe("unlinked");
    expect(classify(".insert", `.insert(messages).values({ authorType: "person", meta: { ...m } })`)).toBeNull();
  });
});
