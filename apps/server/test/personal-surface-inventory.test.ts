import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { type InventoryEntry, personalSurfaceInventory, repo } from "./personal-surface-inventory";

const table = "docs/adr/0283-personal-surface-inventory.tsv";
const header = "surface\tentry\tclassification\tevidence\tguard or reason";
const keyOf = ({ surface, entry }: Pick<InventoryEntry, "surface" | "entry">) => `${surface}\t${entry}`;

interface Behavior {
  file: string;
  title: string;
  covers: (row: InventoryEntry) => boolean;
  boundary?: (row: InventoryEntry) => string;
}

const app = "/api/app/organizations/{orgId}/";
const get = (path: string) => `GET ${app}${path}`;
const engine = "packages/engine/test/personal-agents.test.ts";
const server = "apps/server/test/personal-agents.test.ts";
const operator = "apps/server/test/operator-content-reads.test.ts";
const coversRoutes = (routes: Record<string, string>) => ({
  covers: ({ surface, entry }: InventoryEntry) => surface === "route" && Object.hasOwn(routes, entry),
  boundary: ({ entry }: InventoryEntry) => routes[entry] ?? "",
});

const external = "packages/engine/test/personal-external-agents.test.ts";
const externalServer = "apps/server/test/personal-external-agents.test.ts";
const externalRoutes = `${app}external-agents`;

/** Bind owner/other behavior to an HTTP entry point or the shared output boundary it actually exercises. */
const behaviors: Record<string, Behavior> = {
  // ADR 0283 phase 4: a member's own external agent, its settings, consent, deliveries, reads and answers.
  "personal-external-settings": {
    file: externalServer,
    title: "any member makes one for themselves, and only they see and manage it",
    ...coversRoutes({
      [`POST ${externalRoutes}`]: "assertMayCreatePersonalAgent",
      [`GET ${externalRoutes}`]: "managesExternalAgent",
      [`GET ${externalRoutes}/{agentId}`]: "managed",
      [`POST ${externalRoutes}/{agentId}/token`]: "managed",
      [`DELETE ${externalRoutes}/{agentId}/token`]: "managed",
      [`PUT ${externalRoutes}/{agentId}/webhook`]: "managed",
      [`DELETE ${externalRoutes}/{agentId}/connections/{grantId}`]: "managed",
    }),
  },
  "personal-external-consent": {
    file: externalServer,
    title: "Connect as lists their own personal agents and offers a new one; nobody else's",
    ...coversRoutes({
      "GET /api/app/authorize/{req}": "managesExternalAgent",
      "POST /api/app/authorize/{req}/agent": "managesExternalAgent",
    }),
  },
  "personal-external-deliveries": {
    file: external,
    title:
      "its wakes leave by webhook only to its owner's endpoint, only while its owner is a member, never from a confidential thread",
    covers: ({ surface, entry }) =>
      surface === "background-delivery" &&
      (entry === "external_agent.webhook" ||
        entry === "mcp_event.deliver" ||
        entry === "packages/engine/src/external-agents/webhook.ts#res/fetch:1" ||
        entry === "packages/engine/src/external-agents/events.ts#res/fetch:1"),
    boundary: () => "personalOwnerActive",
  },
  "external-consultation-reads": {
    file: external,
    title: "once the external agent can't read where a question came from, its wake and the question are gone",
    covers: ({ surface, entry }) =>
      surface === "mcp" && /^external-agent\.(read_inbox|read_thread|read_conversation)$/.test(entry),
    boundary: () => "consultationMessageReadableSql",
  },
  "personal-external-oauth-parking": {
    file: externalServer,
    title: "a refresh and a code exchange in flight wait it out, and work again once it is back",
    covers: ({ surface, entry }) => surface === "route" && entry === "POST /api/oauth/token",
    boundary: () => "parkedGrant",
  },
  "external-consultation-expiry": {
    file: external,
    title: "an answer posted in time is the answer: the sweep waits for it and never turns it into a late one",
    covers: ({ surface, entry }) =>
      (surface === "background-delivery" && entry === "external_agent.answer") ||
      (surface === "event-publisher" && entry.startsWith("packages/engine/src/consultations.ts#answerLate/")),
    boundary: () => "deliverNoticeToRun",
  },
  "external-consultation-answers": {
    file: external,
    title: "an explicit reply answers exactly the question it names; a plain post only the one open question",
    covers: ({ surface, entry }) =>
      (surface === "background-delivery" && entry === "external_agent.answer") ||
      (surface === "event-publisher" && entry.startsWith("packages/engine/src/consultations.ts#answerLate/")),
    boundary: () => "deliverNoticeToRun",
  },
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
    file: server,
    title: "personal activity counts and approval rules are owner-only",
    ...coversRoutes({
      [get("agents/{agentId}")]: "agentDetail",
      [get("agents")]: "seesAgentActivity",
      [get("agents/{agentId}/approval-rules")]: "listApprovalRules",
      [`DELETE ${app}agents/{agentId}/approval-rules/{ruleId}`]: "removeApprovalRule",
    }),
  },
  "workspace-audit": {
    file: server,
    title: "workspace audit only shows the owner removed personal approval rules",
    ...coversRoutes({ [get("audit")]: "listAudit" }),
  },
  "usage-reports": {
    file: server,
    title: "usage reports show personal month details only to the owner and preserve workspace totals",
    ...coversRoutes({
      [get("agents/{agentId}/usage")]: "agentPlanUsage",
      [get("usage/plans")]: "orgPlanUsage",
      [get("usage/report")]: "usageReport",
    }),
  },
  "usage-queues": {
    file: server,
    title: "personal usage queues and shared plan peers only reveal runs to the personal owner",
    ...coversRoutes({
      [get("agents/{agentId}/usage-queue")]: "usageQueue",
      [`POST ${app}agents/{agentId}/usage-queue/cancel`]: "cancelUsageQueue",
    }),
  },
  "plan-accounts": {
    file: "packages/engine/test/plan-usage.test.ts",
    title: "shared plan accounts keep totals and hide personal agent contributions from other viewers",
    ...coversRoutes({
      [get("agents/{agentId}/usage")]: "agentPlanUsage",
      [get("usage/plans")]: "orgPlanUsage",
    }),
  },
  "operator-audit": {
    file: operator,
    title: "operator audit omits personal targets, actors and conversations without a run",
    ...coversRoutes({ "operator GET /api/operator/v1/orgs/{orgId}/audit": "operatorAudit" }),
  },
  "autonomy-email": {
    file: "packages/engine/test/autonomy-report.test.ts",
    title: "personal runs, mentions and cards do not change the delivered autonomy report",
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "ops.autonomy_report",
    boundary: () => "queueAutonomyEmail",
  },
  "owner-approvals": {
    file: engine,
    title: "personal approvals stay on the owner's access and notification paths",
    ...(() => {
      const routes = coversRoutes({
        [get("approvals")]: "listApprovals",
        [get("approvals/{approvalId}")]: "getApproval",
        [`POST ${app}approvals/{approvalId}/approve`]: "decideApproval",
        [`POST ${app}approvals/decide`]: "decideApprovals",
        "surface POST /api/surface/v1/approvals/{approvalId}/decision": "decideApproval",
      });
      return {
        covers: (row: InventoryEntry) =>
          routes.covers(row) ||
          (row.surface === "event-publisher" &&
            (row.entry.startsWith("packages/engine/src/approvals.ts#publishApproval/") ||
              row.entry.includes("/publishApproval(dynamic)"))),
        boundary: (row: InventoryEntry) =>
          row.surface === "route"
            ? routes.boundary(row)
            : row.entry.startsWith("packages/engine/src/approvals.ts#publishApproval/")
              ? "personalApprovalOwner"
              : "publishApproval",
      };
    })(),
  },
  "partial-usage": {
    file: engine,
    title: "partial usage counts locally when a personal thread is sealed during the provider call",
    covers: ({ surface, entry }) =>
      surface === "model" && entry === "packages/engine/src/gateway.ts#partialUsage/countTokens:1",
  },
  "operator-activity": {
    file: operator,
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
    file: server,
    title: "the capable directory includes ceded handles for stored mentions",
    covers: ({ surface, entry }) => surface === "route" && entry === "GET /api/app/organizations/{orgId}/agents",
  },
  "run-history": {
    file: engine,
    title: "run history filters before paging and only the personal owner can open the trace",
    ...coversRoutes({
      [get("runs")]: "listRuns",
      [get("runs/{runId}")]: "getRun",
      [get("active-runs")]: "listWorkingRuns",
    }),
  },
  "live-work-details": {
    file: "apps/server/test/ws.test.ts",
    title: "channel sockets deliver personal work details only to the owner and still deliver the shared reply",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" &&
      (entry.includes("realtime/ws.ts#off/sendEvent(dynamic)") ||
        /\/publishChannelEvent\((agent\.(run(?:\.[a-z_]+)?|passed|thinking|tool(?:\.(?:output|progress))?|step|intent|phase|consulting|consulted|consultation)|message\.created)\):/.test(
          entry,
        )),
    boundary: () => "channelActivityForViewers",
  },
  "live-browser": {
    file: "apps/server/test/browser.test.ts",
    title: "a personal browser sends status, inline pictures and frame tickets only to its owner",
    covers: ({ surface, entry }) =>
      (surface === "event-publisher" && entry.includes("/realtime/ws.ts#deliver/send(dynamic):")) ||
      (surface === "websocket-upgrade" && entry === "apps/server/src/realtime/ws.ts#upgradeFrames/server.upgrade:1"),
  },
  "message-history": {
    file: engine,
    title: "personal replies stay visible in a shared channel and only the owner receives internal details",
    ...coversRoutes({
      [get("channels/{channelId}/messages")]: "listMessages",
      [get("channels/{channelId}/pins")]: "listPins",
      [get("messages/{messageId}/reactions")]: "listMessageReactions",
    }),
  },
  "active-work": {
    file: engine,
    title: "channel active runs, task manager and computer queue keep personal runs owner-only",
    ...coversRoutes({
      [get("channels/{channelId}/active-runs")]: "activeRunsIn",
      [get("task-manager")]: "taskManager",
      [get("task-manager/{runId}/steps")]: "taskSteps",
      [get("machines/{machineId}/queue")]: "computerQueue",
    }),
  },
  "agent-status": {
    file: engine,
    title: "personal status reads and events go to the owner only",
    covers: ({ surface, entry }) =>
      (surface === "route" && [get("agent-status"), get("ai-status")].includes(entry)) ||
      (surface === "event-publisher" && entry.includes("/agent-status.ts#announceAgentStatus/")),
    boundary: ({ surface, entry }) =>
      surface === "event-publisher"
        ? "publishUserEvent"
        : entry === get("agent-status")
          ? "agentStatuses"
          : "orgAiStatus",
  },
  "agent-computer": {
    file: engine,
    title: "computer events for personal agents stay on the owner's topic and foreign IDs match missing IDs",
    covers: ({ surface, entry }) =>
      (surface === "route" && [get("agents/{agentId}/computer"), get("agents/{agentId}/brain")].includes(entry)) ||
      (surface === "event-publisher" &&
        (entry.includes("/machines.ts#publishAgentComputer/") || entry.includes("/publishAgentComputer(dynamic)"))),
    boundary: ({ surface, entry }) =>
      surface === "route"
        ? entry.endsWith("/brain")
          ? "getAgentBrain"
          : "getAgentComputer"
        : entry.includes("/machines.ts#publishAgentComputer/")
          ? "publishUserEvent"
          : "publishAgentComputer",
  },
  "agent-memory": {
    file: engine,
    title: "a personal agent's channel-free learned lesson can only be read or changed by its owner",
    ...coversRoutes({
      [get("agents/{agentId}/memories")]: "listAgentMemoryRows",
      [get("context-items")]: "listContextItems",
      [get("memories")]: "listOrgMemoryRows",
      [`PATCH ${app}context-items/{itemId}`]: "editContextItem",
      [`DELETE ${app}context-items/{itemId}`]: "deleteContextItem",
    }),
  },
  "personal-skills": {
    file: engine,
    title: "personal agent skills have an owner in solo workspaces and legacy rows stay out of the workspace export",
    ...coversRoutes({ [get("skills")]: "listSkills", [get("skills/{skillId}")]: "getSkill" }),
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
  for (const proof of reference.split(",")) {
    const behavior = behaviors[proof];
    if (!behavior?.covers(row)) return `Behavior test does not cover this entry: ${proof}`;
    const boundary = behavior.boundary?.(row);
    if (boundary && !row.calls.includes(boundary)) return `The tested boundary is not called: ${boundary}`;
  }
  return null;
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
    const mandated = Object.entries(behaviors)
      .filter(([, behavior]) => behavior.covers(row))
      .map(([id]) => id)
      .sort();
    if (mandated.length && (evidence !== `test:${mandated.join(",")}` || classification !== "personal-safe")) {
      problems.push(`Behavior test required for ${key}: ${mandated.join(",")}`);
      continue;
    }
    const issue = checkEvidence(row, classification, evidence);
    if (issue) problems.push(`${issue}: ${key}`);
  }
  return [...problems, ...[...found.keys()].map((key) => `Classify: ${key}`)];
}

function completedProofs(report: string, required: Behavior[]) {
  const passing = [...report.matchAll(/<testcase\b([^<>]*?)\/>/g)].map(([, attributes = ""]) => {
    const fields = Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const title = [fields.classname, fields.name].filter(Boolean).join(" > ");
    return { file: fields.file, title, assertions: Number(fields.assertions) };
  });
  const escapeXml = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;");
  return required.flatMap((b) => {
    const title = escapeXml(b.title);
    const file = escapeXml(b.file);
    return passing.some(
      (p) => p.file === file && (p.title === title || p.title.endsWith(` > ${title}`)) && p.assertions >= 2,
    )
      ? []
      : [b.title];
  });
}

async function verifyBehaviors(required: Behavior[]) {
  const scratch = mkdtempSync(resolve(tmpdir(), "agentes-privacy-proofs-"));
  try {
    const report = resolve(scratch, "results.xml");
    const files = [...new Set(required.map((b) => b.file))];
    const titles = [...new Set(required.map((b) => b.title))].map((title) => RegExp.escape(title));
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        ...files,
        "--test-name-pattern",
        `(?:${titles.join("|")})$`,
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        "--timeout",
        "20000",
      ],
      { cwd: repo, stderr: "pipe", stdout: "ignore", timeout: 100_000 },
    );
    const [status, log] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (status !== 0) throw new Error(`Personal-agent behavior tests failed (exit ${status})\n${log}`);
    return completedProofs(readFileSync(report, "utf8"), required);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("each personal-agent boundary has a current privacy classification", async () => {
  const rows = readFileSync(resolve(repo, table), "utf8").trimEnd().split("\n");
  expect(rows.shift()).toBe(header);
  const inventory = await personalSurfaceInventory();
  expect(inventoryProblems(inventory, rows)).toEqual([]);
  const required = Object.values(behaviors).filter((behavior) => inventory.some(behavior.covers));
  expect(await verifyBehaviors(required)).toEqual([]);
}, 150_000);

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

test("sensitive audit evidence requires the executed owner comparison and its boundary", () => {
  const entry: InventoryEntry = {
    surface: "route",
    entry: get("audit"),
    file: "(registered)",
    calls: ["listAudit"],
    fingerprint: "abcd",
  };
  const row = (classification: string, evidence: string) =>
    `${keyOf(entry)}\t${classification}\t${evidence}\tPrivacy policy.`;
  const proof = row("personal-safe", "test:workspace-audit");
  expect(inventoryProblems([entry], [row("personal-safe", "guard:listAudit")])).toHaveLength(1);
  expect(inventoryProblems([entry], [row("not-personal-reachable", "source:abcd")])).toHaveLength(1);
  expect(inventoryProblems([{ ...entry, calls: [] }], [proof])).toHaveLength(1);
  expect(inventoryProblems([entry], [proof])).toEqual([]);
  const behavior = behaviors["workspace-audit"];
  if (!behavior) throw new Error("Expected the workspace audit behavior");
  const result = `<testcase name="${behavior.title}" file="${behavior.file}" assertions="0" />`;
  expect(completedProofs(result, [behavior])).toEqual([behavior.title]);
  expect(completedProofs(result.replace('assertions="0"', 'assertions="2"'), [behavior])).toEqual([]);
  expect(
    completedProofs(
      '<testcase name="the owner&apos;s view" classname="screen" file="screen.test.ts" assertions="2" />',
      [{ ...behavior, file: "screen.test.ts", title: "the owner's view" }],
    ),
  ).toEqual([]);
});
