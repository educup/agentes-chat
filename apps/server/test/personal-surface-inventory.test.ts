import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  ownerComparison?: true;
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
      [`GET ${externalRoutes}/{agentId}`]: "managedExternalAgent",
      [`POST ${externalRoutes}/{agentId}/token`]: "managedExternalAgent",
      [`DELETE ${externalRoutes}/{agentId}/token`]: "managedExternalAgent",
      [`PUT ${externalRoutes}/{agentId}/webhook`]: "managedExternalAgent",
      [`DELETE ${externalRoutes}/{agentId}/connections/{grantId}`]: "managedExternalAgent",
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
  "personal-external-event-deliveries": {
    file: external,
    title: "a personal agent's MCP event carries ids only, as its webhook does",
    covers: ({ surface, entry }) =>
      surface === "background-delivery" &&
      entry === "packages/engine/src/external-agents/events.ts#res/dispatchCallback:1",
    boundary: () => "personalOwnerActive",
  },
  "personal-external-test-wakes": {
    file: external,
    title: "a personal agent's test wake carries ids only on both transports, a template's {{agent}} too",
    covers: ({ surface, entry }) =>
      surface === "background-delivery" &&
      entry === "packages/engine/src/external-agents/events.ts#res/dispatchCallback:2",
    boundary: () => "eventData",
  },
  "personal-external-test-wake-route": {
    file: externalServer,
    title: "only its owner sends it a test wake or rotates its signing secret; the wake carries ids only",
    ...coversRoutes({
      [`POST ${externalRoutes}/{agentId}/test-wake`]: "managedExternalAgent",
      [`POST ${externalRoutes}/{agentId}/webhook/secret`]: "managedExternalAgent",
    }),
  },
  "external-consultation-close": {
    file: external,
    title: "unanswered in 15 minutes the asker is told so; a late answer within a day reaches it, once",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" &&
      (entry === "packages/engine/src/consultations.ts#afterClose/publishChannelEvent(agent.consulted):1" ||
        entry === "packages/engine/src/consultations.ts#afterClose/publishDelivery(dynamic):2"),
  },
  "external-consultation-handback": {
    file: external,
    title: "a question an agents' DM run asked an external agent goes back to that run when it expires",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" &&
      (entry === "packages/engine/src/consultations.ts#afterClose/publishDelivery(dynamic):1" ||
        entry === "packages/engine/src/consultations.ts#afterClose/publishChannelEvent(agent.consulted):1"),
  },
  "personal-external-parked-worker": {
    file: external,
    title: "a parked delivery waits through the worker without spending its tries, and goes once restored",
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "mcp_event.deliver",
  },
  "external-consultation-late": {
    file: external,
    title: "unanswered in 15 minutes the asker is told so; a late answer within a day reaches it, once",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" && entry.startsWith("packages/engine/src/consultations.ts#answerLate/"),
    boundary: () => "deliverNoticeToRun",
  },
  "personal-t3-delivery": {
    file: "packages/engine/test/t3.test.ts",
    title:
      "personal DM recovers from offline and lost acknowledgement, waits for approval and returns only the final run",
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "external_agent.t3",
    boundary: () => "deliverT3",
  },
  "personal-external-deliveries": {
    file: external,
    title:
      "its wakes leave by webhook only to its owner's endpoint, only while its owner is a member, never from a confidential thread",
    covers: ({ surface, entry }) =>
      surface === "background-delivery" &&
      (entry === "external_agent.webhook" ||
        entry === "packages/engine/src/external-agents/webhook.ts#res/dispatchCallback:1"),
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
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "external_agent.answer",
  },
  "external-consultation-answers": {
    file: external,
    title: "an explicit reply answers exactly the question it names; a plain post only the one open question",
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "external_agent.answer",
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
    ownerComparison: true,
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
    ownerComparison: true,
    file: server,
    title: "workspace audit only shows the owner removed personal approval rules",
    ...coversRoutes({ [get("audit")]: "listAudit" }),
  },
  "usage-reports": {
    ownerComparison: true,
    file: server,
    title: "usage reports show personal month details only to the owner and preserve workspace totals",
    ...coversRoutes({
      [get("agents/{agentId}/usage")]: "agentPlanUsage",
      [get("usage/plans")]: "orgPlanUsage",
      [get("usage/report")]: "usageReport",
    }),
  },
  "usage-queues": {
    ownerComparison: true,
    file: server,
    title: "personal usage queues and shared plan peers only reveal runs to the personal owner",
    ...coversRoutes({
      [get("agents/{agentId}/usage-queue")]: "usageQueue",
      [`POST ${app}agents/{agentId}/usage-queue/cancel`]: "cancelUsageQueue",
    }),
  },
  "plan-accounts": {
    ownerComparison: true,
    file: "packages/engine/test/plan-usage.test.ts",
    title: "person-funded plans hide personal usage and quota timing from other viewers",
    ...coversRoutes({
      [get("agents/{agentId}/usage")]: "agentPlanUsage",
      [get("usage/plans")]: "orgPlanUsage",
    }),
  },
  "plan-account-views": {
    file: server,
    title: "account and agent views hide personal quota readings across computers",
    ownerComparison: true,
    ...coversRoutes({
      [get("agents")]: "agentBrainLines",
      [get("agent-status")]: "outOfOffice",
      [get("agents/{agentId}/brain")]: "getAgentBrain",
      [get("ai-accounts")]: "aiHubView",
      [get("ai-accounts/order")]: "listAccountOrder",
      [get("machines/{machineId}/accounts")]: "getMachineAccounts",
    }),
  },
  "protected-quota-events": {
    ownerComparison: true,
    file: server,
    title: "protected quota change notifications reach the owner across known own sign-in identities",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" &&
      /\/machine-accounts\.ts#(?:publishPlanQuotaChanged\/|(?:storeOwnUsage|syncMachineAccounts)\/publishPlanQuotaChanged)/.test(
        entry,
      ),
    boundary: () => "canReadPlanQuota",
  },
  "operator-computer-activity": {
    ownerComparison: true,
    file: operator,
    title: "computer and account diagnostics project workspace activity and preserve internal turn state",
    ...coversRoutes({
      "operator GET /api/operator/v1/orgs/{orgId}/machines": "operatorMachineActivity",
      "operator GET /api/operator/v1/machines/{machineId}": "operatorMachineActivity",
      "operator GET /api/operator/v1/ai-accounts": "canReadPlanQuota",
      "operator GET /api/operator/v1/analytics/ai-accounts": "operatorEventVisibleSql",
      "operator GET /api/operator/v1/agents/{agentId}": "operatorAgent",
      "operator GET /api/operator/v1/events": "operatorEventVisibleSql",
    }),
  },
  "operator-reach": {
    ownerComparison: true,
    file: operator,
    title: "agents-reach and machine-network count workspace waits and read workspace turns only",
    ...coversRoutes({
      "operator GET /api/operator/v1/orgs/{orgId}/agents-reach": "personalActivityVisibleSql",
      "operator GET /api/operator/v1/machine-network": "machineNetworkFailures",
    }),
  },
  "operator-limit-jobs": {
    ownerComparison: true,
    file: operator,
    title: "automatic limit jobs leave their recipients an inbox notice and stay outside operator diagnostics",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === "operator GET /api/operator/v1/jobs") ||
      (surface === "background-delivery" && entry === "usage.person_limit"),
    boundary: ({ surface }) => (surface === "route" ? "operatorJobVisibleSql" : "notifyPersonLimit"),
  },
  "hidden-task-counts": {
    ownerComparison: true,
    file: server,
    title: "task manager hidden counts omit another owner's personal agent",
    ...coversRoutes({ [get("task-manager")]: "hiddenTasks" }),
  },
  "personal-account-hold": {
    ownerComparison: true,
    file: server,
    title: "an account hold from a personal turn exposes details and invalidation only to its owner",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === get("machines/{machineId}/accounts")) ||
      (surface === "event-publisher" && /(?:#publishAccountHoldChanged\/|\/publishAccountHoldChanged\()/.test(entry)),
    boundary: ({ surface }) => (surface === "route" ? "canReadAccountHold" : "publishUserEvent"),
  },
  "protected-queue-quota": {
    ownerComparison: true,
    file: server,
    title: "shared usage queues hide protected named and own plan readings",
    ...coversRoutes({ [get("agents/{agentId}/usage-queue")]: "canReadPlanQuota" }),
  },
  "queue-chain-reset": {
    ownerComparison: true,
    file: "packages/engine/test/next-account.test.ts",
    title: "a chain reset is visible only to readers of the account that supplied it",
    ...coversRoutes({ [get("agents/{agentId}/usage-queue")]: "canReadPlanQuota" }),
  },
  "shared-wait-reset": {
    ownerComparison: true,
    file: "packages/engine/test/next-account.test.ts",
    title: "shared wait notes and frames never carry a protected account's reset",
    ...coversRoutes({
      [get("agent-status")]: "publicReset",
      [get("task-manager")]: "publicReset",
    }),
  },
  "protected-usage-deadline": {
    ownerComparison: true,
    file: "packages/engine/test/next-account.test.ts",
    title: "operator jobs hide a protected usage deadline and preserve the exact scheduler time",
    ...coversRoutes({
      "operator GET /api/operator/v1/jobs": "operatorJobs",
      "operator GET /api/operator/v1/runs/{runId}/trace": "operatorRunTrace",
    }),
  },
  "protected-pause-percent": {
    ownerComparison: true,
    file: "packages/engine/test/next-account.test.ts",
    title: "a protected pause keeps the plan percentage out of the card and diagnostic",
    ...coversRoutes({
      [get("task-manager")]: "taskManager",
      "operator GET /api/operator/v1/runs/{runId}/trace": "operatorRunTrace",
    }),
  },
  "routine-wait-reset": {
    ownerComparison: true,
    file: "packages/engine/test/next-account.test.ts",
    title: "routine readers see a plan wait without the protected account's reset",
    ...coversRoutes({ [get("routines")]: "listRoutines" }),
  },
  "wiki-purge-audit": {
    ownerComparison: true,
    file: server,
    title: "wiki bulk purge audit keeps public titles and strips restricted and legacy titles",
    ...coversRoutes({
      [get("audit")]: "wikiPurgeDetails",
      [`POST ${app}wiki/trash/purge`]: "purgeWikiPages",
    }),
  },
  "automatic-limit-diagnostics": {
    ownerComparison: true,
    file: operator,
    title: "automatic limit notices and their push jobs stay outside operator diagnostics",
    covers: ({ surface, entry }) =>
      (surface === "route" &&
        ["operator GET /api/operator/v1/orgs/{orgId}/notifications", "operator GET /api/operator/v1/jobs"].includes(
          entry,
        )) ||
      (surface === "background-delivery" && entry === "push.send"),
    boundary: ({ surface, entry }) =>
      surface === "background-delivery" || !entry.endsWith("/jobs")
        ? "personalNotificationVisibleSql"
        : "operatorPushJobVisibleSql",
  },
  "operator-wake-events": {
    ownerComparison: true,
    file: operator,
    title: "operator wake events require visible provenance while personal wakes still operate",
    ...coversRoutes({ "operator GET /api/operator/v1/events": "operatorEventVisibleSql" }),
  },
  "person-paid-limit": {
    ownerComparison: true,
    file: server,
    title: "person-paid plan activity does not change an administrator's limit display or manual request",
    ...coversRoutes({
      [get("usage/people")]: "peopleUsage",
      [get("usage/people/{userId}")]: "personUsageDetail",
    }),
  },
  "operator-audit": {
    ownerComparison: true,
    file: operator,
    title: "operator audit omits personal targets, actors and conversations without a run",
    ...coversRoutes({ "operator GET /api/operator/v1/orgs/{orgId}/audit": "operatorAudit" }),
  },
  "operator-event-feed": {
    ownerComparison: true,
    file: operator,
    title: "personal agent events stay out of the operator feed and work counts",
    ...coversRoutes({
      "operator GET /api/operator/v1/events": "listOperatorEvents",
      "operator GET /api/operator/v1/usage": "operatorUsage",
      "operator GET /api/operator/v1/analytics": "productDaysQuery",
      "operator GET /api/operator/v1/analytics/work": "workAnalytics",
      "operator GET /api/operator/v1/analytics/work/orgs/{orgId}": "workAnalytics",
    }),
  },
  "operator-notifications": {
    ownerComparison: true,
    file: operator,
    title: "operator diagnostics omit personal inbox and push jobs while the owner receives them",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === "operator GET /api/operator/v1/orgs/{orgId}/notifications") ||
      (surface === "background-delivery" && entry === "push.send"),
  },
  "operator-queue": {
    ownerComparison: true,
    file: operator,
    title: "operator job pages and summaries exclude personal work even after payload cleanup",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === "operator GET /api/operator/v1/jobs") ||
      (surface === "background-delivery" && entry === "search.index"),
    boundary: ({ surface }) => (surface === "route" ? "operatorJobVisibleSql" : "indexSource"),
  },
  "person-limit-notices": {
    ownerComparison: true,
    file: server,
    title: "automatic personal limit notices stay in the inbox and raise pushes omit agent activity",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === `POST ${app}usage/limits/request`) ||
      (surface === "background-delivery" && ["usage.person_limit", "push.send"].includes(entry)),
    boundary: ({ surface, entry }) =>
      surface === "route" ? "requestMoreUsage" : entry === "push.send" ? "deliverPush" : "notifyPersonLimit",
  },
  "person-usage": {
    ownerComparison: true,
    file: server,
    title: "person usage reports disclose only workspace-funded personal totals to admins",
    ...coversRoutes({
      [get("usage/people")]: "peopleUsage",
      [get("usage/people/{userId}")]: "personUsageDetail",
      [get("usage/people.csv")]: "peopleUsageCsv",
    }),
  },
  "link-preview": {
    ownerComparison: true,
    file: "apps/server/test/link-previews.test.ts",
    title: "personal card previews and their thumbnails are owner-only",
    ...coversRoutes({
      [get("link-preview")]: "mayPreviewLink",
      [get("link-preview-thumbnail/{messageId}/{imageId}")]: "mayPreviewLink",
    }),
  },
  "chat-routine-source": {
    ownerComparison: true,
    file: "packages/engine/test/routine-chat.test.ts",
    title: "workspace chat routines ignore reactions to personal work cards",
    covers: ({ surface, entry }) =>
      (surface === "route" && entry === `POST ${app}routines/chat-preview`) ||
      (surface === "background-delivery" && entry === "routine.chat_event"),
    boundary: ({ surface }) => (surface === "route" ? "previewChatTrigger" : "handleChatEvent"),
  },
  "export-and-search": {
    ownerComparison: true,
    file: server,
    title: "workspace export and search keep personal agent data in the owner's view",
    ...coversRoutes({ [get("export")]: "exportBundle", [get("search")]: "visibleMessageSql" }),
  },
  "summary-input": {
    ownerComparison: true,
    file: engine,
    title: "personal summaries, reflection and skill descriptions stay off the workspace model",
    covers: ({ surface, entry }) =>
      surface === "model" &&
      (/\/context\/(?:reflect|summaries)\.ts#result\/complete:/.test(entry) ||
        entry === "packages/engine/src/skill-library.ts#result/complete:1"),
  },
  "mcp-import-summary": {
    ownerComparison: true,
    file: "apps/server/test/mcp-manage.test.ts",
    title: "MCP import summary only lists a personal skill for its owner",
    covers: ({ surface, entry }) => surface === "mcp" && entry === "person.import_summary",
  },
  "reach-settings": {
    file: server,
    title: "its owner sets its reach; an admin reads the modes only, and nobody else sets it",
    ...coversRoutes({ [`PUT ${app}agents/{agentId}/reach`]: "setPersonalAgentReach" }),
  },
  "agent-directory-socket": {
    ownerComparison: true,
    file: "apps/server/test/ws.test.ts",
    title: "personal directory changes go to the owner socket only",
    covers: ({ surface, entry }) =>
      surface === "event-publisher" &&
      /(?:#publishAgentsChanged\/publish(?:Org|User)Event\(|\/publishAgentsChanged\(dynamic\)|\/routes\/app\/skills\.ts#skillRoutes\/publishUserEvent\(agents\.changed\)|\/agent-deletion\.ts#eraseAgent\/publishUserEvent\(channels\.changed\)|\/realtime\/ws\.ts#open\/sendEvent\(dynamic\))/.test(
        entry,
      ),
  },
  "autonomy-email": {
    file: "packages/engine/test/autonomy-report.test.ts",
    title: "personal runs, mentions and cards do not change the delivered autonomy report",
    covers: ({ surface, entry }) => surface === "background-delivery" && entry === "ops.autonomy_report",
    boundary: () => "queueAutonomyEmail",
  },
  "owner-approvals": {
    ownerComparison: true,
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
    ownerComparison: true,
    file: operator,
    title: "operator lists, review and reveal keep personal run details and DMs private",
    covers: ({ surface, entry }) =>
      surface === "route" &&
      (/^operator GET \/api\/operator\/v1\/(?:runs\/\{runId\}\/trace|review\/\{kind\}\/\{id\}|messages\/\{messageId\}\/explain|orgs\/\{orgId\}\/runs)$/.test(
        entry,
      ) ||
        /^operator GET \/api\/operator\/v1\/(?:resolve|agents\/\{agentId\}|orgs\/\{orgId\}\/(?:agents|channels|access))$/.test(
          entry,
        ) ||
        /^operator POST \/api\/operator\/v1\/reveal\/orgs\/\{orgId\}(?:\/(?:conversations\/\{channelId\}\/messages|runs\/\{runId\}\/transcript|agents\/\{agentId\}\/(?:settings|approval-rules)))?$/.test(
          entry,
        )),
  },
  "personal-routine-calls": {
    ownerComparison: true,
    file: operator,
    title: "operator webhook diagnostics cannot open personal routine calls",
    ...coversRoutes({
      "operator POST /api/operator/v1/reveal/orgs/{orgId}/routine-runs/{routineRunId}/calls": "operatorRoutineRunCalls",
      "operator GET /api/operator/v1/orgs/{orgId}/routines": "operatorRoutines",
    }),
  },
  "screen-handoff-held": {
    file: "packages/engine/test/personal-agents-reach-computer-r16.test.ts",
    title: "a screen handed to a person is audience-aware: a personal agent's reaches its owner alone",
    covers: ({ surface, entry }) =>
      surface === "model" && entry.startsWith("packages/engine/src/browser/handoff.ts#tool/ask:"),
  },
  "stable-git-identity": {
    file: "packages/engine/test/git.test.ts",
    title: "an unreached personal run pushes as a workspace agent does, to its own namespace alone",
    covers: ({ surface, entry }) => surface === "route" && entry.startsWith("POST /api/git/"),
  },
  "directory-history": {
    file: server,
    title: "the capable directory includes ceded handles for stored mentions",
    covers: ({ surface, entry }) => surface === "route" && entry === "GET /api/app/organizations/{orgId}/agents",
  },
  "run-history": {
    ownerComparison: true,
    file: engine,
    title: "run history filters before paging and only the personal owner can open the trace",
    ...coversRoutes({
      [get("runs")]: "listRuns",
      [get("runs/{runId}")]: "getRun",
      [get("active-runs")]: "listWorkingRuns",
    }),
  },
  "live-work-details": {
    ownerComparison: true,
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
    ownerComparison: true,
    file: "apps/server/test/browser.test.ts",
    title: "a personal browser sends status, inline pictures and frame tickets only to its owner",
    covers: ({ surface, entry }) =>
      (surface === "event-publisher" && entry.includes("/realtime/ws.ts#deliver/send(dynamic):")) ||
      (surface === "websocket-upgrade" && entry === "apps/server/src/realtime/ws.ts#upgradeFrames/server.upgrade:1"),
  },
  "message-history": {
    ownerComparison: true,
    file: engine,
    title: "personal replies stay visible in a shared channel and only the owner receives internal details",
    ...coversRoutes({
      [get("channels/{channelId}/messages")]: "listMessages",
      [get("channels/{channelId}/pins")]: "listPins",
      [get("messages/{messageId}/reactions")]: "listMessageReactions",
    }),
  },
  "active-work": {
    ownerComparison: true,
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
    ownerComparison: true,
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
  "run-computer": {
    ownerComparison: true,
    file: "apps/server/test/machine-outages.test.ts",
    title: "personal run computer details require the owner even in a shared channel",
    ...coversRoutes({
      [get("runs/{runId}/computer-outage")]: "personalActivityVisibleSql",
      [get("machines/outages")]: "listMachineOutages",
    }),
  },
  "computer-notices": {
    ownerComparison: true,
    file: "packages/engine/test/computer-down.test.ts",
    title: "computer down and recovery hide personal counters in diagnostics",
    covers: ({ surface, entry }) =>
      surface === "background-delivery" && ["machine.down_notice", "machine.back_notice"].includes(entry),
    boundary: () => "workVisibleTo",
  },
  "agent-computer": {
    ownerComparison: true,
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

/**
 * Identify output classes whose audience is wider than the agent's owner. This policy is independent of
 * the proof registrations, so omitting a selector cannot make one of these paths accept guard-only evidence.
 */
function sensitiveAudience({ surface, entry }: InventoryEntry): string | undefined {
  if (surface === "route") {
    if (entry === `POST ${app}usage/limits/request`) return "usage-limit decider";
    if (entry === `POST ${app}wiki/trash/purge`) return "wiki audit reader";
    if (
      entry.startsWith("operator GET /api/operator/v1/") &&
      /(?:\/machines(?:\/\{machineId\})?|\/ai-accounts)$/.test(entry)
    )
      return "operator computer diagnostic";
    if (entry === "operator POST /api/operator/v1/reveal/orgs/{orgId}/replies") return;
    if (
      /^operator (?:GET|POST) \/api\/operator\/v1\/(?:analytics(?:\/work(?:\/orgs\/[^/]+)?)?$|events$|jobs$|usage$|resolve$|agents\/[^/]+$|review\/|reveal\/orgs\/|runs\/[^/]+\/trace$|messages\/[^/]+\/explain$|orgs\/[^/]+\/(?:audit|notifications|runs|agents|channels|routines|access)$)/.test(
        entry,
      )
    )
      return "operator";
    if (entry === `POST ${app}routines/chat-preview`) return "workspace viewer";
    if (entry.startsWith(`GET ${app}`)) {
      const path = entry.slice(`GET ${app}`.length);
      if (/^(?:ai-accounts(?:\/order)?|machines\/\{machineId\}\/accounts)$/.test(path)) return "plan account viewer";
      if (
        /^(?:audit|export|search|link-preview(?:-thumbnail\/\{messageId\}\/\{imageId\})?|agents|agent-status|ai-status|usage\/(?:report|plans|people(?:\.csv|\/\{userId\})?)|runs(?:\/\{runId\}(?:\/computer-outage)?)?|active-runs|task-manager(?:\/\{runId\}\/steps)?|agents\/\{agentId\}(?:\/(?:usage(?:-queue)?|approval-rules|computer|brain))?|approvals(?:\/\{approvalId\})?|channels\/\{channelId\}\/(?:active-runs|messages|pins)|machines\/(?:outages|\{machineId\}\/queue)|messages\/\{messageId\}\/reactions)$/.test(
          path,
        )
      )
        return "workspace viewer";
    }
  }
  if (surface === "mcp" && entry === "person.import_summary") return "MCP caller";
  if (
    surface === "model" &&
    (/\/context\/(?:reflect|summaries)\.ts#result\/complete:/.test(entry) ||
      entry === "packages/engine/src/skill-library.ts#result/complete:1")
  )
    return "workspace model";
  if (surface === "background-delivery" && entry === "push.send") return "push recipient";
  if (surface === "background-delivery" && entry === "routine.chat_event") return "workspace routine";
  if (surface === "background-delivery" && ["machine.down_notice", "machine.back_notice"].includes(entry))
    return "computer notice recipient";
  if (surface === "background-delivery" && entry === "usage.person_limit") return "usage-limit recipient";
  if (surface === "background-delivery" && entry === "search.index") return "search reader and operator";
  if (surface === "websocket-upgrade" && entry.includes("/ws.ts#upgradeFrames/")) return "frame viewer";
  if (surface === "event-publisher" && /(?:#publishAccountHoldChanged\/|\/publishAccountHoldChanged\()/.test(entry))
    return "provider hold viewer";
  if (
    surface === "event-publisher" &&
    /(?:\/ws\.ts#(?:deliver\/send|open\/sendEvent|off\/sendEvent)\(dynamic\)|#publishAgentsChanged\/publish(?:Org|User)Event\(|\/publishAgentsChanged\(dynamic\)|\/routes\/app\/skills\.ts#skillRoutes\/publishUserEvent\(agents\.changed\)|\/agent-deletion\.ts#eraseAgent\/publishUserEvent\(channels\.changed\)|\/publishApproval\(dynamic\)|\/approvals\.ts#publishApproval\/|\/agent-status\.ts#announceAgentStatus\/|\/machines\.ts#publishAgentComputer\/|\/publishAgentComputer\(dynamic\)|\/publishChannelEvent\((?:agent\.(?:run(?:\.[a-z_]+)?|passed|thinking|tool(?:\.(?:output|progress))?|step|intent|phase|consulting|consulted|consultation)|message\.created)\):)/.test(
      entry,
    )
  )
    return "socket subscriber";
}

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
    const audience = sensitiveAudience(row);
    if (audience && !mandated.some((id) => behaviors[id]?.ownerComparison)) {
      problems.push(`Add an owner/third-party comparison for the ${audience} output: ${key}`);
      continue;
    }
    if (mandated.length && (evidence !== `test:${mandated.join(",")}` || classification !== "personal-safe")) {
      problems.push(`Behavior test required for ${key}: ${mandated.join(",")}`);
      continue;
    }
    const issue = checkEvidence(row, classification, evidence);
    if (issue) problems.push(`${issue}: ${key}`);
  }
  return [...problems, ...[...found.keys()].map((key) => `Classify: ${key}`)];
}

interface Receipt {
  file: string;
  title: string;
}

function completedProofs(report: string, required: Behavior[], receipts: Receipt[]) {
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
    const compared =
      !b.ownerComparison || receipts.some((r) => r.file === resolve(repo, b.file) && r.title === b.title);
    return compared &&
      passing.some(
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
    const proofFile = resolve(scratch, "proofs.jsonl");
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
        "--parallel=4",
      ],
      {
        cwd: repo,
        env: { ...process.env, AGENTES_PRIVACY_PROOF_FILE: proofFile },
        stderr: "pipe",
        stdout: "ignore",
        timeout: 120_000,
      },
    );
    const [status, log] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (status !== 0) throw new Error(`Personal-agent behavior tests failed (exit ${status})\n${log}`);
    const receipts: Receipt[] = existsSync(proofFile)
      ? readFileSync(proofFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    return completedProofs(readFileSync(report, "utf8"), required, receipts);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// It runs its proofs in a test run of its own: CI's parallel shards skip it and run it in a step alone
// (`PRIVACY_PROOFS=separate`, .github/workflows/ci.yml), so it never fights a shard's workers for the same cores.
test.skipIf(process.env.PRIVACY_PROOFS === "separate")(
  "each personal-agent boundary has a current privacy classification",
  async () => {
    const rows = readFileSync(resolve(repo, table), "utf8").trimEnd().split("\n");
    expect(rows.shift()).toBe(header);
    const inventory = await personalSurfaceInventory();
    expect(inventoryProblems(inventory, rows)).toEqual([]);
    const required = Object.values(behaviors).filter((behavior) => inventory.some(behavior.covers));
    expect(await verifyBehaviors(required)).toEqual([]);
  },
  150_000,
);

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
    calls: ["listAudit", "wikiPurgeDetails"],
    fingerprint: "abcd",
  };
  const row = (classification: string, evidence: string) =>
    `${keyOf(entry)}\t${classification}\t${evidence}\tPrivacy policy.`;
  const proof = row("personal-safe", "test:wiki-purge-audit,workspace-audit");
  expect(inventoryProblems([entry], [row("personal-safe", "guard:listAudit")])).toHaveLength(1);
  expect(inventoryProblems([entry], [row("not-personal-reachable", "source:abcd")])).toHaveLength(1);
  expect(inventoryProblems([{ ...entry, calls: [] }], [proof])).toHaveLength(1);
  expect(inventoryProblems([entry], [proof])).toEqual([]);
  const behavior = behaviors["workspace-audit"];
  if (!behavior) throw new Error("Expected the workspace audit behavior");
  const result = `<testcase name="${behavior.title}" file="${behavior.file}" assertions="0" />`;
  const receipt = { file: resolve(repo, behavior.file), title: behavior.title };
  expect(completedProofs(result, [behavior], [receipt])).toEqual([behavior.title]);
  const passing = result.replace('assertions="0"', 'assertions="4"');
  expect(completedProofs(passing, [behavior], [])).toEqual([behavior.title]);
  expect(completedProofs(passing, [behavior], [receipt])).toEqual([]);
  expect(
    completedProofs(
      '<testcase name="the owner&apos;s view" classname="screen" file="screen.test.ts" assertions="2" />',
      [{ ...behavior, file: "screen.test.ts", title: "the owner's view", ownerComparison: undefined }],
      [],
    ),
  ).toEqual([]);
});

test("sensitivity still requires behavior when its registration is missing", () => {
  const entry: InventoryEntry = {
    surface: "route",
    entry: "operator GET /api/operator/v1/events",
    file: "(registered)",
    calls: ["safeEqual", "listOperatorEvents"],
    fingerprint: "abcd",
  };
  const registered = Object.entries(behaviors).filter(([, behavior]) => behavior.covers(entry));
  expect(registered.length).toBeGreaterThan(0);
  for (const [id] of registered) delete behaviors[id];
  try {
    const row = `${keyOf(entry)}\tpersonal-safe\tguard:safeEqual\tOperator credentials.`;
    expect(inventoryProblems([entry], [row])).toEqual([
      `Add an owner/third-party comparison for the operator output: ${keyOf(entry)}`,
    ]);
  } finally {
    Object.assign(behaviors, Object.fromEntries(registered));
  }
});
