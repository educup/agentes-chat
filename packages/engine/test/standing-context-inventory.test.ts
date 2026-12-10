import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/*
 * ADR 0283 §13, twenty-ninth round, R10 (c): every writer and reader of standing context — the team's items (no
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
};
const DECL = /^(?:export )?(?:async )?function\*? (\w+)|^(?:export )?const (\w+)|^registerDocumentBuilder\("(\w+)"/;

type Entry = { gate: true } | { predicate: true } | { gate: true; predicate: true } | { exempt: string };
const GATE = { gate: true } as const;
const PREDICATE = { predicate: true } as const;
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
  "item\tsrc/context/learn.ts#learnRun": GATE,
  "item\tsrc/context/learned-sections.ts#moveLearnedSections": { exempt: AGENT },
  "item\tsrc/context/learned-skills.ts#shareAcrossAgents": GATE,
  "item\tsrc/context/proposals.ts#recordRefusal": {
    exempt: "a person's refusal of a proposal that passed the gate; a personal proposer's stays its own",
  },
  "item\tsrc/context/reflect.ts#reflectThread": GATE,
  "item\tsrc/context/reflect.ts#refreshEntityProfile": {
    exempt: "an entity's profile, held to its channels and read through the read predicate's readers",
  },
  "item\tsrc/context/summaries.ts#ensurePeriodSummary": {
    exempt: "a conversation's summary, sealed for personal runs",
  },
  "item\tsrc/context/summaries.ts#summarizeThread": { exempt: "a conversation's summary, sealed for personal runs" },
  "item\tsrc/context/tools.ts#createContextToolSource": GATE,
  "item\tsrc/context/tools.ts#saveForTeam": GATE,
  "orgContext\tsrc/context/proposals.ts#decideProposal": { exempt: DECISION },
  "orgContext\tsrc/context/proposals.ts#undoProposal": { exempt: DECISION },
  "orgContext\tsrc/organizations.ts#updateOrganization": { exempt: PERSON },
  "proposal\tsrc/context/proposals.ts#offerTextChange": GATE,
  "proposal\tsrc/context/proposals.ts#proposeChange": GATE,
  "proposal\tsrc/context/proposals.ts#proposeFromItem": GATE,
  "proposal\tsrc/context/proposals.ts#proposeSettings": GATE,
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
      return { name: at?.name ?? "(top)", text: lines.slice(at?.start ?? 0, next?.start ?? lines.length).join("\n") };
    };
    lines.forEach((l, i) => {
      if (/^\s*(\*|\/\/)/.test(l) || /^(export )?(async )?function/.test(l)) return;
      if (/export const (teamMemorySql|teamWideSql)/.test(l)) return;
      for (const [sink, re] of Object.entries(SINKS))
        if (re.test(l)) {
          const chunk = chunkOf(i);
          found.set(`${sink}\t${relative(root, file)}#${chunk.name}`, chunk.text);
        }
    });
  }
  return found;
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
    if ("gate" in entry && !/standingWriteGate\(/.test(text)) bypass.push(`${key}: no standingWriteGate`);
    if ("predicate" in entry && !/standingReadableSql\(/.test(text)) bypass.push(`${key}: no standingReadableSql`);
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
