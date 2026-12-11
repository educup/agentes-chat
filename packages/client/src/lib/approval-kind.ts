import type { Approval, ApprovalEmail } from "../api/types";
import type { Words } from "./routine-view";

/**
 * What an approval would do, the same on the web and the phone: its verb (the
 * primary button, "Aprovar merge"), how risky it is (high risk takes a hold,
 * never a click) and what it touches, said as chips.
 */

export type ApprovalAction = "merge" | "deploy" | "rollback" | "publish" | "delete" | "send" | "draft" | "other";

export type ApprovalTrait = "production" | "irreversible" | "reversible" | "external" | "unsent" | "deletable";

/** A mailbox's scopes say exactly what a mail tool does (ADR 0038); never guessed from its name. */
const MAIL_ACTION: Record<string, ApprovalAction> = {
  "mail:draft": "draft",
  "mail:send": "send",
  "mail:delete": "delete",
  "mail:organize": "other",
  "mail:read": "other",
};

/**
 * The connectors' tools that run another of their tools by name (`{ name, arguments }`), as their servers name them.
 * Only these: on any other tool `name` is a value like the rest, and says nothing about what runs.
 */
const RUNS_BY_NAME = /(^|_)execute_sentry_tool$/;

type CalledTool = Partial<Pick<Approval, "tool" | "params" | "connector">>;

/** The tool a connector's run-by-name call (`RUNS_BY_NAME`) will run; null for any other call. */
export function innerTool(a: CalledTool): string | null {
  const name = a.params?.name;
  if (!a.connector || !RUNS_BY_NAME.test(a.tool ?? "")) return null;
  return typeof name === "string" && /^[a-z][a-z0-9_]*$/i.test(name) ? name : null;
}

const HIGH_RISK = new Set<ApprovalAction>(["deploy", "rollback", "delete", "send"]);

/**
 * The Drive's own trash (engine `artifact-tools.ts`): a file moved there comes back for 30 days, with Undo. Mirrors the
 * engine's `DRIVE_TRASH` (`tools/gateway.ts`). A connected app's tool of the same name has a scope of its own.
 */
const DRIVE_TRASH = new Set(["delete_files", "restore_files"]);
export const driveTrash = (a: Partial<Pick<Approval, "tool" | "scope" | "connector">>) =>
  !a.connector && a.scope === "drive:write" && DRIVE_TRASH.has(a.tool ?? "");

/** The actions a call of Composio's executor runs (its `tools`' slugs); none for any other call. */
function executorSlugs(a: CalledTool): string[] {
  const tools = a.params?.tools;
  if (!a.connector || !a.tool?.endsWith("_COMPOSIO_MULTI_EXECUTE_TOOL") || !Array.isArray(tools)) return [];
  return tools.flatMap((x) => (typeof x?.tool_slug === "string" ? [x.tool_slug] : []));
}

/**
 * The verb of the action, from the tool and scope the agent asked for and the tool a run-by-name call runs. Of the
 * actions Composio's executor runs at once, the riskiest one's.
 */
export function approvalAction(a: Pick<Approval, "tool" | "scope"> & CalledTool): ApprovalAction {
  const mail = MAIL_ACTION[a.scope];
  if (mail) return mail;
  const ran = executorSlugs(a).map((tool) => approvalAction({ tool, scope: "" }));
  const one = ran.find((x) => HIGH_RISK.has(x)) ?? ran.find((x) => x !== "other");
  if (one) return one;
  // A merge request is a thing (GitLab's pull request): creating, commenting on or deleting one merges nothing,
  // accepting it does.
  const text = `${a.tool} ${innerTool(a) ?? ""} ${a.scope}`
    .toLowerCase()
    .replace(/(accept[_-]?)?merge[_-]?requests?/g, (words, accepts) => (accepts ? words : ""));
  if (text.includes("merge")) return "merge";
  if (text.includes("rollback")) return "rollback";
  if (text.includes("deploy") || text.includes("workflow") || text.includes("actions.run")) return "deploy";
  if (/delete|remove|destroy|drop|purge/.test(text)) return "delete";
  // The app's own message to a channel or to a person of the workspace leaves nothing.
  if (/send|email|mail\b|sms/.test(text) && !text.includes("post_message") && !text.startsWith("send_dm ")) {
    return "send";
  }
  if (text.includes("share") || text.includes("publish")) return "publish";
  return "other";
}

/** Production, can't be undone, or leaves the company: approving takes a hold. A draft stays in the mailbox. */
export function approvalRisk(a: Pick<Approval, "tool" | "scope"> & CalledTool): "high" | "normal" {
  return HIGH_RISK.has(approvalAction(a)) && !driveTrash(a) ? "high" : "normal";
}

/** An "Aprovar sempre leituras" rule's action prefix; mirrors engine `approval-rules.ts` `SQL_READS`. */
const SQL_READS = "sql-read:";

/** What an "Aprovar sempre leituras" kind or rule is kept by (`project_id=abc`), or null when it isn't one. */
export function sqlReadsTarget(action: string | undefined): string | null {
  return action?.startsWith(SQL_READS) ? action.slice(SQL_READS.length) : null;
}

/**
 * "Aprovar sempre" shows on the card: the server offers it on this request and the person may decide it. The server
 * says where (ADR 0173): on every request of an agent that asks only for what is risky, a merge, a deploy and a send
 * too. "Sempre nesta rotina" reaches a routine's own job: the server left merges, deploys, payments and deletions
 * out of that one.
 */
export const approveAlwaysOffered = (a: Pick<Approval, "status" | "canDecide" | "approveAlways">) =>
  a.status === "pending" && a.canDecide && Boolean(a.approveAlways);

/**
 * Where an action prepared ahead (`runAt`, `schedule_action`) stands: waiting for a person (`asking`), approved and
 * waiting for its time (`scheduled`), or done (`ran`); ended without running: approved but its run didn't do it in
 * time (`lapsed`), not approved by its time (`unapproved`) or withdrawn (`canceled`). Null for an action that runs
 * once approved, or a refused one.
 */
export function aheadPhase(
  a: Pick<Approval, "runAt" | "status" | "executedAt" | "decidedAt">,
): "asking" | "scheduled" | "ran" | "lapsed" | "unapproved" | "canceled" | null {
  if (!a.runAt) return null;
  if (a.executedAt) return "ran";
  if (a.status === "pending") return "asking";
  if (a.status === "approved") return "scheduled";
  if (a.status === "expired") return a.decidedAt ? "lapsed" : "unapproved";
  return a.status === "canceled" ? "canceled" : null;
}

/**
 * When a request ended, as its decided card dates it (the same on the web and the phone): when someone decided it
 * (approved, refused, canceled). Expiring records no decision (engine `expireApprovals`): one that expired is dated by
 * its deadline, and one approved ahead that never ran (`lapsed`) by the time it was due. Null while it waits.
 */
export function approvalEndedAt(
  a: Pick<Approval, "status" | "decidedAt" | "expiresAt" | "runAt" | "executedAt">,
): string | null {
  if (a.status === "pending") return null;
  if (a.status !== "expired") return a.decidedAt;
  return aheadPhase(a) === "lapsed" ? (a.runAt ?? a.expiresAt) : a.expiresAt;
}

/** The values that name where an action runs: only these say it goes to production. */
const ENV_KEYS = new Set(["environment", "env", "stage", "target_env", "deploy_env", "deployment_environment"]);

/**
 * What the action touches: only what the request itself says. Production comes from the action (a deploy, a
 * rollback) or a value that names the environment, never from words in a text it writes: a pull request's
 * description that mentions production goes nowhere.
 */
export function approvalTraits(
  a: Pick<Approval, "tool" | "scope" | "params"> & Partial<Pick<Approval, "connector">>,
): ApprovalTrait[] {
  const action = approvalAction(a);
  if (driveTrash(a)) return action === "delete" ? ["reversible"] : [];
  if (action === "draft") return ["unsent", "deletable"];
  const toProduction = Object.entries(a.params ?? {}).some(
    ([key, value]) =>
      ENV_KEYS.has(key.toLowerCase()) && typeof value === "string" && /^prod(uction)?$/i.test(value.trim()),
  );
  const traits: ApprovalTrait[] = [];
  if (action === "deploy" || action === "rollback" || toProduction) traits.push("production");
  if (action === "delete" || action === "send") traits.push("irreversible");
  else if (action === "merge" || action === "deploy") traits.push("reversible");
  if (action === "send" || action === "publish") traits.push("external");
  return traits;
}

/**
 * What a mail approval does, in words (`approval.email.title.*`): "Salvar um rascunho de resposta para
 * ana@acme.com", "Enviar um e-mail para ana@acme.com e mais 2", "Responder…", "Encaminhar…".
 */
export function emailTitleWords(email: ApprovalEmail): Words {
  const all = [...email.to, ...email.cc, ...email.bcc];
  const more = Math.max(0, all.length - 1);
  const values = { to: all[0] ?? "", more };
  // One recipient has its own key: a count-keyed plural reads "and 0 more" where `_one` is missing (ja, zh-Hans).
  const tail = more > 0 ? "More" : "";
  if (email.verb !== "draft") return { key: `approval.email.title.${email.verb}${tail}`, values };
  if (all.length === 0) return { key: "approval.email.title.draftNoTo", values };
  return { key: `approval.email.title.${email.original ? "draftReply" : "draft"}${tail}`, values };
}
