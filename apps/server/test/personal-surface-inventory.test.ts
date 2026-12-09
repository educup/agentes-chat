import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type InventoryEntry, personalSurfaceInventory, repo } from "./personal-surface-inventory";

const table = "docs/adr/0283-personal-surface-inventory.tsv";
const header = "surface\tentry\tclassification\tevidence\tguard or reason";
const keyOf = ({ surface, entry }: Pick<InventoryEntry, "surface" | "entry">) => `${surface}\t${entry}`;

interface Behavior {
  file: string;
  title: string;
  covers: (row: InventoryEntry) => boolean;
}

/** Each test names the actual entry points it exercises. A test elsewhere cannot vouch for an arbitrary row. */
const behaviors: Record<string, Behavior> = {
  "integration-messages": {
    file: "apps/server/test/integration-apps.test.ts",
    title: "integration polling, posting and webhooks exclude personal cards",
    covers: ({ surface, entry }) =>
      (surface === "route" && /^(GET|POST) \/api\/v1\/messages$/.test(entry)) ||
      (surface === "mcp" && /^integration\.(read_messages|post_message)$/.test(entry)) ||
      (surface === "background-delivery" &&
        (entry === "integration_app.deliver" ||
          entry.startsWith("packages/engine/src/integrations/webhook.ts#deliverToApp/"))),
  },
  "approval-activity": {
    file: "apps/server/test/personal-agents.test.ts",
    title: "personal activity counts and approval rules are owner-only",
    covers: ({ surface, entry }) =>
      surface === "route" &&
      /^(GET|DELETE) \/api\/app\/organizations\/\{orgId\}\/agents\/\{agentId\}(?:\/approval-rules(?:\/\{ruleId\})?)?$/.test(
        entry,
      ),
  },
  "owner-approvals": {
    file: "packages/engine/test/personal-agents.test.ts",
    title: "personal approvals stay on the owner's access and notification paths",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" && entry.startsWith("packages/engine/src/approvals.ts#publishApproval/"),
  },
  "partial-usage": {
    file: "packages/engine/test/personal-agents.test.ts",
    title: "partial usage counts locally when a personal thread is sealed during the provider call",
    covers: ({ surface, entry }) =>
      surface === "model" && entry === "packages/engine/src/gateway.ts#partialUsage/countTokens:1",
  },
  "operator-activity": {
    file: "apps/server/test/operator-content-reads.test.ts",
    title: "operator lists, review and reveal keep personal run details and DMs private",
    covers: ({ surface, entry }) =>
      surface === "route" &&
      (/^operator GET \/api\/operator\/v1\/(?:runs\/\{runId\}\/trace|review\/\{kind\}\/\{id\}|messages\/\{messageId\}\/explain|orgs\/\{orgId\}\/runs)$/.test(
        entry,
      ) ||
        /^operator POST \/api\/operator\/v1\/reveal\/orgs\/\{orgId\}(?:\/(?:conversations\/\{channelId\}\/messages|runs\/\{runId\}\/transcript|agents\/\{agentId\}\/(?:settings|approval-rules)))?$/.test(
          entry,
        )),
  },
  "stable-git-identity": {
    file: "packages/engine/test/git.test.ts",
    title: "a personal Git identity owns only its stable namespace",
    covers: ({ surface, entry }) => surface === "route" && entry.startsWith("POST /api/git/"),
  },
  "directory-history": {
    file: "apps/server/test/personal-agents.test.ts",
    title: "the capable directory includes ceded handles for stored mentions",
    covers: ({ surface, entry }) => surface === "route" && entry === "GET /api/app/organizations/{orgId}/agents",
  },
};

function checkEvidence(row: InventoryEntry, classification: string, evidence: string): string | null {
  const [kind, reference, extra] = evidence.split(":");
  if (!reference || extra !== undefined) return "Supply a guard, behavior test or source fingerprint";
  if (classification === "not-personal-reachable")
    return kind === "source" && reference === row.fingerprint ? null : "Review the changed source";
  if (classification !== "personal-safe") return "Invalid privacy classification";
  if (kind === "guard") return row.calls.includes(reference) ? null : `Guard is not called on this path: ${reference}`;
  if (kind !== "test") return "A personal-safe entry requires a named guard or behavior test";
  const behavior = behaviors[reference];
  if (!behavior?.covers(row)) return `Behavior test does not cover this entry: ${reference}`;
  const definition = `test(${JSON.stringify(behavior.title)},`;
  return readFileSync(resolve(repo, behavior.file), "utf8").includes(definition)
    ? null
    : `Missing behavior test: ${reference}`;
}

function inventoryProblems(inventory: InventoryEntry[], rows: string[]) {
  const found = new Map(inventory.map((row) => [keyOf(row), row]));
  const problems: string[] = [];
  for (const line of rows) {
    const [surface, entry, classification, evidence, reason, extra] = line.split("\t");
    if (!surface || !entry || !classification || !evidence || !reason?.trim() || extra !== undefined) {
      problems.push(`Invalid classification: ${line}`);
      continue;
    }
    const key = `${surface}\t${entry}`;
    const row = found.get(key);
    if (!row) {
      problems.push(`Duplicate or removed surface: ${key}`);
      continue;
    }
    found.delete(key);
    const mandated = Object.entries(behaviors).find(([, behavior]) => behavior.covers(row))?.[0];
    if (mandated && (evidence !== `test:${mandated}` || classification !== "personal-safe")) {
      problems.push(`Behavior test required for ${key}: ${mandated}`);
      continue;
    }
    const issue = checkEvidence(row, classification, evidence);
    if (issue) problems.push(`${issue}: ${key}`);
  }
  return [...problems, ...[...found.keys()].map((key) => `Classify: ${key}`)];
}

test("each personal-agent boundary has a current privacy classification", async () => {
  const rows = readFileSync(resolve(repo, table), "utf8").trimEnd().split("\n");
  expect(rows.shift()).toBe(header);
  expect(inventoryProblems(await personalSurfaceInventory(), rows)).toEqual([]);
}, 90_000);

test("classification fails when the recorded guard disappears or a publisher gets a new payload path", () => {
  const entry = {
    surface: "event-publisher",
    entry: "ws.ts#publish/send(message.created):1",
    file: "ws.ts",
    calls: ["visibleMessageSql"],
    fingerprint: "123",
  } as const;
  const original: InventoryEntry = { ...entry, calls: [...entry.calls] };
  const rows = [`${keyOf(original)}\tpersonal-safe\tguard:visibleMessageSql\tFilters private cards.`];
  expect(inventoryProblems([original], rows)).toEqual([]);
  expect(inventoryProblems([{ ...original, calls: [] }], rows)).toEqual([
    `Guard is not called on this path: visibleMessageSql: ${keyOf(original)}`,
  ]);
  expect(inventoryProblems([original, { ...original, entry: entry.entry.replace(":1", ":2") }], rows)).toEqual([
    "Classify: event-publisher\tws.ts#publish/send(message.created):2",
  ]);
});
