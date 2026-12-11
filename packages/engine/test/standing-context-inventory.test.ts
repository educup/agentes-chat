import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/*
 * ADR 0283 §13, twenty-ninth and thirty-first rounds, R10 (c), R12: every writer and reader of standing context — the team's items (no
 * agent), the team's context, an agent's instructions and role, every proposal — named here, and each one either goes
 * through the one write gate (`standingWriteGate`) or the one read predicate (`standingReadableSql`), or says why it
 * needs neither. A new writer or reader fails this test until it is classified.
 */

const root = resolve(import.meta.dir, "..");

const SINKS: Record<string, RegExp> = {
  proposal: /\.insert\((schema\.)?contextProposals\)/,
  orgContext: /\.set\(\{\s*context:|update\(organizations\)\.set\(input\)/,
  agentText: /\.set\(\{\s*(instructions|role):|updateAgent\([^)]*\{\s*role:/,
  item: /\b(consolidateItem|insertContextItem|supersede)\(/,
  reader:
    /isNull\((schema\.)?contextItems\.agentId\)|teamMemorySql\(\)|teamWideSql\(\)|registerDocumentBuilder\("context_item"/,
  // Thirty-first round: skills others' runs load, agents a card sets up, memory read by id, duplicates merged, pending
  // proposals rebased, the search index queried or cleaned (R12: the predicate at every read).
  skill: /\.insert\(skills\)|\bwriteSkill(Change|Body)\(/,
  agentCreate: /\bcreateAgent\(/,
  itemById: /\bgetContextItems\(/,
  merge: /\bduplicatePairs\(/,
  rebase: /\bcarryOpenRows\(/,
  searchQuery: /\bindex\.query\(/,
  indexCleanup: /\bindex\.delete\(held/,
};
const DECL = /^(?:export )?(?:async )?function\*? (\w+)|^(?:export )?const (\w+)|^registerDocumentBuilder\("(\w+)"/;

/**
 * How a site is guarded. `gate`: every sink line of the declaration has the gate before it in its own branch (an
 * enclosing block, never a sibling one); `callback`: the gate lives in a callback the sink calls (`beforeWrite`), so it
 * is looked for anywhere in the declaration; `predicate`: every sink line has the predicate in its enclosing statement
 * scope; `card`: the card's words checked (`requireCardWords`) before it; `mixed`: some of its sink lines are gated in
 * their branch and the rest say why not; `exempt`: why it needs neither.
 */
type Entry =
  | { gate: true }
  | { callback: true }
  | { predicate: true }
  | { card: true }
  | { mixed: string }
  | { gate: true; predicate: true }
  | { exempt: string };
const GATE = { gate: true } as const;
const CALLBACK = { callback: true } as const;
const PREDICATE = { predicate: true } as const;
const CARD = { card: true } as const;
const UNDO = "puts back what a decided change replaced";
const HITS = "reads search hits, which the read predicate filtered at query time (`itemExcluded`)";
const ENGINE = "writes for its callers, through their `beforeWrite` (the gate where the destination is shared)";
const AGENT = "an agent's own memory, never a shared item";
const PERSON = "a person's own words in the app (no run): who reviews memory or configures the workspace";
const DECISION = "applies or puts back a proposal that passed the gate when it was written";

/** The inventory: `sink\tfile#declaration` → how it is guarded. */
const INVENTORY: Record<string, Entry> = {
  "agentText\tsrc/connectors/custom.ts#keepInstructions": { exempt: "a connector's instructions, not an agent's" },
  "agentText\tsrc/context/learned-sections.ts#moveLearnedSections": {
    exempt: "moves an agent's own Learned section into its own memory",
  },
  "agentText\tsrc/context/proposals.ts#applied": { exempt: DECISION },
  "agentText\tsrc/context/proposals.ts#undoProposal": { exempt: DECISION },
  "agentText\tsrc/settings-proposals.ts#setValue": { exempt: DECISION },
  "item\tsrc/context/feedback.ts#correctAgentMessage": { exempt: AGENT },
  "item\tsrc/context/feedback.ts#learnFromRefusal": { exempt: AGENT },
  "item\tsrc/context/items.ts#addContextItemByPerson": { exempt: PERSON },
  "item\tsrc/context/items.ts#applyPlan": { exempt: ENGINE },
  "item\tsrc/context/items.ts#consolidateItem": { exempt: ENGINE },
  "item\tsrc/context/items.ts#editContextItem": { exempt: PERSON },
  "item\tsrc/context/items.ts#keepBeside": { exempt: ENGINE },
  "item\tsrc/context/items.ts#makeTeamMemory": GATE,
  "item\tsrc/context/items.ts#supersede": { exempt: ENGINE },
  "item\tsrc/context/learn.ts#learnRun": CALLBACK,
  "item\tsrc/context/learned-sections.ts#moveLearnedSections": { exempt: AGENT },
  "item\tsrc/context/learned-skills.ts#shareAcrossAgents": GATE,
  "item\tsrc/context/proposals.ts#recordRefusal": {
    exempt: "a person's refusal of a proposal that passed the gate; a personal proposer's stays its own",
  },
  "item\tsrc/context/reflect.ts#reflectThread": CALLBACK,
  "item\tsrc/context/reflect.ts#refreshEntityProfile": {
    exempt: "an entity's profile, held to its channels and read through the read predicate's readers",
  },
  "item\tsrc/context/summaries.ts#ensurePeriodSummary": {
    exempt: "a conversation's summary, sealed for personal runs",
  },
  "item\tsrc/context/summaries.ts#summarizeThread": { exempt: "a conversation's summary, sealed for personal runs" },
  "item\tsrc/context/tools.ts#createContextToolSource": {
    mixed: "update_memory gates a team item in its branch; remember and save_how_to write the agent's own memory",
  },
  "item\tsrc/context/tools.ts#saveForTeam": CALLBACK,
  "orgContext\tsrc/context/proposals.ts#decideProposal": { exempt: DECISION },
  "orgContext\tsrc/context/proposals.ts#undoProposal": { exempt: DECISION },
  "orgContext\tsrc/organizations.ts#updateOrganization": { exempt: PERSON },
  "proposal\tsrc/context/proposals.ts#offerTextChange": GATE,
  "proposal\tsrc/context/proposals.ts#proposeChange": GATE,
  "proposal\tsrc/context/proposals.ts#proposeFromItem": GATE,
  "proposal\tsrc/context/proposals.ts#proposeSettings": {
    mixed: "rows with a name, a group or a look gated in their branch; other settings carry no words",
  },
  "proposal\tsrc/context/proposals.ts#proposeSkillChange": GATE,
  "reader\tsrc/context/items.ts#consolidateItem": PREDICATE,
  "reader\tsrc/context/items.ts#listContextItems": PREDICATE,
  "reader\tsrc/context/items.ts#listTeamMemories": PREDICATE,
  "reader\tsrc/context/items.ts#memoryReadRule": PREDICATE,
  "reader\tsrc/context/items.ts#teamWideSql": { exempt: "a filter its readers combine with the read predicate" },
  "reader\tsrc/context/judgments.ts#findCandidates": PREDICATE,
  "reader\tsrc/context/learn.ts#learnRun": PREDICATE,
  "reader\tsrc/context/tools.ts#retrieveForRun": PREDICATE,
  "reader\tsrc/context/tools.ts#teamMemoryForPrompt": PREDICATE,
  "reader\tsrc/exports.ts#exportBundle": { exempt: "a workspace export, an administrator's copy of its records" },
  "reader\tsrc/search.ts#builder:context_item": PREDICATE,
  "agentCreate\tsrc/agent-proposals.ts#createProposedAgent": CARD,
  "agentCreate\tsrc/apps/agent-tools.ts#registerAgentTools": { exempt: "a person's own action through their AI app" },
  "agentCreate\tsrc/external-agents/manage.ts#createExternalAgent": { exempt: PERSON },
  "agentCreate\tsrc/imports.ts#applyImport": { exempt: "a person's import of a workspace's export" },
  "agentCreate\tsrc/team-proposals.ts#createTeam": CARD,
  "indexCleanup\tsrc/context/consolidate.ts#purgeHeldMemoryIndex": PREDICATE,
  "itemById\tsrc/context/proposal-review.ts#settleProposals": {
    exempt: "a proposal's own items, checked again with it (`proposalStands`)",
  },
  "itemById\tsrc/context/proposals.ts#offerTextChange": { exempt: "reads the items the gate then checks" },
  "itemById\tsrc/context/proposals.ts#proposalStands": { exempt: "the resolver's own read of a proposal's items" },
  "itemById\tsrc/context/proposals.ts#proposalsVisible": { exempt: "only whether a proposal's items are visible" },
  "itemById\tsrc/context/tools.ts#changeableItem": { exempt: "an item to change, which the change's own gate checks" },
  "itemById\tsrc/context/tools.ts#createContextToolSource": {
    mixed:
      "expand reads a shared item by the predicate; search_context reads hits the predicate filtered at query time",
  },
  "itemById\tsrc/context/tools.ts#retrieveForRun": { exempt: HITS },
  "itemById\tsrc/mission-mcp.ts#run": { exempt: HITS },
  // Each pair merged in its own transaction, the gate first in it.
  "merge\tsrc/context/consolidate.ts#consolidateOrg": CALLBACK,
  "rebase\tsrc/context/proposals.ts#decideProposal": {
    exempt:
      "rebases pending rows onto the accepted text; each keeps its provenance and is checked again (`proposalStands`)",
  },
  "searchQuery\tsrc/search.ts#searchVisible": PREDICATE,
  "skill\tsrc/agent-undo.ts#handlers": { exempt: UNDO },
  "skill\tsrc/context/learned-skills.ts#changeSkillAsAgent": {
    mixed: "a team skill's change gated in its branch; a person's own skill is theirs alone",
  },
  "skill\tsrc/context/learned-skills.ts#createSkillAsAgent": {
    mixed: "a team skill gated in its branch; a person's own skill is theirs alone",
  },
  "skill\tsrc/context/learned-skills.ts#promoteCluster": GATE,
  "skill\tsrc/context/learned-skills.ts#revertSkillChange": { exempt: UNDO },
  "skill\tsrc/context/proposals.ts#appliedToSkill": { exempt: DECISION },
  "skill\tsrc/context/proposals.ts#revertedSkill": { exempt: UNDO },
  "skill\tsrc/skills.ts#saveSkill": { exempt: PERSON },
  "skill\tsrc/team-proposals.ts#insertSkill": {
    exempt: "part of applying a team card, whose words `createTeam` checks first (`requireCardWords`)",
  },
};

function scan() {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(join(root, "src"));
  const found = new Map<string, string>();
  const sinkLines = new Map<string, { lines: string[]; at: number[]; start: number; end: number }>();
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    const chunks: { name: string; start: number }[] = [];
    lines.forEach((l, i) => {
      const m = DECL.exec(l);
      if (m) chunks.push({ name: m[1] ?? m[2] ?? `builder:${m[3]}`, start: i });
    });
    const chunkOf = (i: number) => {
      const at = chunks.filter((c) => c.start <= i).at(-1);
      const next = chunks.find((c) => c.start > i);
      const start = at?.start ?? 0;
      const end = next?.start ?? lines.length;
      return { name: at?.name ?? "(top)", text: lines.slice(start, end).join("\n"), start, end };
    };
    lines.forEach((l, i) => {
      if (/^\s*(\*|\/\/)/.test(l) || /^(export )?(async )?function/.test(l)) return;
      if (/export const (teamMemorySql|teamWideSql)/.test(l)) return;
      for (const [sink, re] of Object.entries(SINKS))
        if (re.test(l)) {
          const chunk = chunkOf(i);
          const key = `${sink}\t${relative(root, file)}#${chunk.name}`;
          found.set(key, chunk.text);
          const seen = sinkLines.get(key) ?? { lines, at: [], start: chunk.start, end: chunk.end };
          seen.at.push(i);
          sinkLines.set(key, seen);
        }
    });
  }
  found.forEach((_, key) => {
    branches.set(key, sinkLines.get(key) as { lines: string[]; at: number[]; start: number; end: number });
  });
  return found;
}

const branches = new Map<string, { lines: string[]; at: number[]; start: number; end: number }>();

/**
 * Whether `token` is on a line of an enclosing scope of line `at` (R10 c, per branch): scanning back (and, for a
 * predicate, forward) through the declaration, a sibling block that closed before (or opens after) is skipped.
 */
function inBranch(lines: string[], start: number, end: number, at: number, token: RegExp, forward: boolean) {
  if (token.test(lines[at] ?? "")) return true;
  let depth = 0;
  for (let i = at - 1; i >= start; i--) {
    const line = lines[i] ?? "";
    for (let c = line.length - 1; c >= 0; c--) {
      if (line[c] === "}") depth++;
      else if (line[c] === "{") depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && token.test(line)) return true;
  }
  if (!forward) return false;
  depth = 0;
  for (let i = at + 1; i < end; i++) {
    const line = lines[i] ?? "";
    let left = false;
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth < 0) left = true;
      }
    }
    if (depth <= 0 && token.test(line)) return true;
    if (left) return false;
  }
  return false;
}

test("every writer and reader of standing context is in the inventory, and none is left out", () => {
  const found = scan();
  expect([...found.keys()].sort()).toEqual(Object.keys(INVENTORY).sort());
});

test("each listed writer goes through the one gate, each reader through the one predicate, or says why not", () => {
  const found = scan();
  const bypass: string[] = [];
  for (const [key, entry] of Object.entries(INVENTORY)) {
    const text = found.get(key) ?? "";
    if ("exempt" in entry) {
      if (!entry.exempt.trim()) bypass.push(`${key}: no reason`);
      continue;
    }
    const b = branches.get(key);
    const every = (token: RegExp, forward: boolean) =>
      !!b && b.at.every((at) => inBranch(b.lines, b.start, b.end, at, token, forward));
    const some = (token: RegExp) => !!b && b.at.some((at) => inBranch(b.lines, b.start, b.end, at, token, true));
    if ("gate" in entry && !every(/standingWriteGate\(/, false))
      bypass.push(`${key}: a branch without standingWriteGate`);
    if ("callback" in entry && !/standingWriteGate\(/.test(text)) bypass.push(`${key}: no standingWriteGate`);
    if ("predicate" in entry && !every(/standingReadableSql\(|itemExcluded/, true))
      bypass.push(`${key}: a branch without standingReadableSql`);
    if ("card" in entry && !every(/requireCardWords\(/, false)) bypass.push(`${key}: no requireCardWords before it`);
    if ("mixed" in entry && (!entry.mixed.trim() || !some(/standingWriteGate\(|standingReadableSql\(/)))
      bypass.push(`${key}: no gated branch`);
  }
  expect(bypass).toEqual([]);
});

test("a proposal written from a run keeps it, and a pending one is checked again where it is listed and read (M3)", () => {
  const found = scan();
  const missing: string[] = [];
  // Every proposal writer whose gate names a run stores it (`source_run_id`), to be checked again later.
  for (const [key, text] of found)
    if (key.startsWith("proposal\t") && /standingWriteGate\([^;]*\{\s*runId/.test(text) && !/sourceRunId/.test(text))
      missing.push(`${key}: no sourceRunId`);
  // Where a pending proposal is listed, heard of and decided (`mayReadProposal` is what `deciders` and `mayDecide`
  // read by): the gate checked again (`proposalStands`).
  const source = readFileSync(join(root, "src/context/proposals.ts"), "utf8");
  for (const name of ["listProposals", "mayReadProposal"]) {
    const start = source.search(new RegExp(`function ${name}\\(`));
    const rest = source.slice(start + 1);
    const end = rest.search(/\n(export )?(async )?function /);
    const body = source.slice(start, end < 0 ? undefined : start + 1 + end);
    if (start < 0 || !/proposalStands\(/.test(body)) missing.push(`${name}: no proposalStands`);
  }
  expect(missing).toEqual([]);
});

test("R13: in memory's transactions the audience lock comes before any run row lock", () => {
  const RUN_ROW =
    /\b(stillUnreached|unreachedNow|startOrJoinRun|queueOnRun|transitionRun|claimStale|absorbMessages)\(|\.update\((schema\.)?agentRuns\)/;
  const LOCK = /\b(lockAudience|standingWriteGate)\(/;
  const late: string[] = [];
  for (const file of readdirSync(join(root, "src/context")).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(root, "src/context", file), "utf8");
    for (let at = text.indexOf("transaction(async"); at >= 0; at = text.indexOf("transaction(async", at + 1)) {
      const open = text.indexOf("{", at);
      let depth = 0;
      let end = open;
      for (; end < text.length; end++) {
        if (text[end] === "{") depth++;
        else if (text[end] === "}" && --depth === 0) break;
      }
      const body = text.slice(open, end);
      const lock = body.search(LOCK);
      const row = body.search(RUN_ROW);
      if (lock >= 0 && row >= 0 && row < lock) late.push(`${file}:${text.slice(0, at).split("\n").length}`);
    }
  }
  expect(late).toEqual([]);
});

/**
 * Thirty-third round (H1): every free-text field a proposal kind stores (its text, its diff, its reason, a setting's
 * words) is gated where it is written. Each proposal writer names its free-text fields and what gates each one: the
 * gate itself (`standingWriteGate`), or, for a reason checked on its own, `standingAllowed` with a neutral fallback.
 */
const FREE_TEXT: Record<string, Record<string, RegExp>> = {
  "src/context/proposals.ts#proposeChange": {
    proposedText: /standingWriteGate\(/,
    rationale: /standingWriteGate\(/,
  },
  "src/context/proposals.ts#proposeSettings": {
    "settings (name, group, look)": /if \(texts\)\s*await standingWriteGate\(/,
    rationale: /standingAllowed\([\s\S]*rationale: said \? r\.rationale : ASKED_IN_CONVERSATION/,
  },
  "src/context/proposals.ts#offerTextChange": { proposedText: /standingWriteGate\(/, rationale: /standingWriteGate\(/ },
  "src/context/proposals.ts#proposeFromItem": { proposedText: /standingWriteGate\(/ },
  "src/context/proposals.ts#proposeSkillChange": { proposedText: /standingWriteGate\(/ },
};

test("H1: every proposal kind's free-text fields are gated where they are written", () => {
  const found = scan();
  const writers = [...found.keys()].filter((k) => k.startsWith("proposal\t")).map((k) => k.slice("proposal\t".length));
  expect(writers.sort()).toEqual(Object.keys(FREE_TEXT).sort());
  const ungated: string[] = [];
  for (const [writer, fields] of Object.entries(FREE_TEXT)) {
    const text = found.get(`proposal\t${writer}`) ?? "";
    for (const [field, gate] of Object.entries(fields)) if (!gate.test(text)) ungated.push(`${writer}: ${field}`);
  }
  expect(ungated).toEqual([]);
});
