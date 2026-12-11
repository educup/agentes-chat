import type { Executor } from "@agenteschat/db";
import { directoryRole } from "../tools/directory-roles";
import { toolOriginOf } from "../tools/tool-origins";
import type { ToolContext, ToolDefinition } from "../tools/types";

/*
 * What a run held to an audience may do with a tool (ADR 0283 §13). Its model's words may go only where every reader is
 * in that audience: a tool either writes none of them anywhere (`read`), writes them only through a sink that keeps
 * the audience and gates its readers (`audience-aware`: messages, files, live documents, a personal agent's memory,
 * wiki and notebook), or is refused while the run is held (`refuse-when-bounded`): a task's or a routine's text, a
 * dashboard, a reminder, an approval's or a request's card, an outbound call, a connected app's action. Every tool
 * not listed, a connected app's included, is refused while the run is held. `personal-audience-tools.test.ts` fails on
 * a built-in tool missing here.
 */

export type BoundedPolicy = "read" | "audience-aware" | "refuse-when-bounded";

/** What the model sees when a held run calls a tool it may not. */
export const BOUNDED_TOOL_REFUSAL =
  "This run holds restricted content (words held to fewer people than that action reaches): that action isn't available now. Answer here instead.";

const READ = [
  // Looking at a page or a screen: what the browser, the computer or the person's apps show, never typed into them.
  "apps_list",
  "apps_read",
  "browser_back",
  "browser_read",
  "browser_scroll",
  "browser_tabs",
  "browser_wait",
  "desktop_read",
  // An action approved ahead runs as the tool it stored: the gateway judges that tool (`RUN_APPROVED_ACTION`).
  "run_approved_action",
  "computer_status",
  "expand",
  "explain_agent",
  "explain_routine",
  "find_agent",
  "find_free_time",
  "get_my_usage",
  "get_summary",
  "image_search",
  "list_artifacts",
  "list_dashboards",
  "list_events",
  "list_files",
  "list_issues",
  "list_reminders",
  "list_repositories",
  "list_routines",
  "list_tasks",
  "load_skill",
  "notebook_read",
  "pass",
  "product_help",
  "read_agent",
  "read_artifact",
  // A file's pinned comments (eighteenth round): only the ones the run may read, numbered among themselves, and only
  // when it may read the file; nothing is written.
  "look_at_comment",
  "read_canvas",
  "read_conversation",
  "read_document",
  "read_file",
  "read_presentation",
  "read_spreadsheet",
  "read_webhook_call",
  "read_wiki_page",
  "search_context",
  "search_wiki",
  "task_status",
  "team_status",
  "wait_for_device",
  "web_fetch",
  "web_search",
  "why_no_answer",
  "withdraw_request",
  "release_waiting_agent",
  "cancel_follow_up",
  "cancel_reminder",
  "phone_logs",
] as const;

const AUDIENCE_AWARE = [
  // Messages: the gate checks and stores who each one is for (`gateMessage`, `personal_audience_gate`).
  "post_message",
  "send_dm",
  "say_now",
  "send_gif",
  "send_sticker",
  "show_block",
  "show_image",
  "start_poll",
  "ask_user",
  "ask_choices",
  "ask_location",
  "hand_off",
  // Between agents: questions and notes in their DM, answers relayed with their audience.
  "ask_agent",
  "tell_agent",
  // Files and live documents: every version and change a held run writes is checked (`admitFile`, the gate).
  "create_artifact",
  "update_artifact",
  "generate_image",
  // A clip (ADR 0293): its file and its post are a held run's writes, checked as a picture's; its provider is the
  // workspace's, which no reached run's words reach (`checkModelSource`).
  "generate_video",
  "create_canvas",
  "create_presentation",
  "create_spreadsheet",
  "edit_canvas",
  "edit_document",
  "edit_presentation",
  "edit_spreadsheet",
  // A personal agent's memory, wiki and notebook keep their own rules; a workspace agent's held run writes none.
  "remember",
  "update_memory",
  "forget",
  "save_how_to",
  "notebook_write",
  // An emoji on a message of its own conversation, whose readers are its audience (a reader added ends the run).
  "react",
  // A file's conversation (eighteenth round): a comment with a pin is a message there, gated like any (`gateMessage`);
  // resolving one marks a comment of that conversation, writing no words of the run.
  "comment_on_file",
  "resolve_comment",
  // Owner-only sinks: each names who reads what it writes (`heldReaders`), all of them in the run's audience.
  "set_status",
  // A screen handed to a person (sixteenth round): its card is a gated message, and only who may drive the computer is
  // asked, a personal agent's owner alone (`heldReaders`); the request goes to the computer `machineScope` judges.
  "browser_ask_person",
  "desktop_ask_person",
  // A personal agent's computer, its owner's private source (fourteenth round): writing there only on its owner's private
  // computer (`heldReaders`: `computerWriteReaders`); what goes from it to the Drive is a file the gate checks, after
  // the computer's door held the run to its owner (`computerToolRefusal`).
  "write_file",
  "import_file",
  "upload_file",
  "export_file",
  // Fifteenth round: reads that write to the computer too (a skill's file, a Drive file taken apart, a checkout update).
  // `read_skill_file` names no readers: a file other than text is checked where it is written on the computer
  // (`saveOnComputer`, `fencedHostWrite`, `computerWriteRefusal`), a text read writes nothing. `review_media` names the
  // computer's readers (`computerWriteReaders`) only for a Drive file (`artifact_id`); a path there is read in place.
  "read_skill_file",
  "review_media",
  "wait_for_code",
] as const;

const REFUSED = [
  // Thirteenth round: the wiki is read by the workspace and keeps no audience.
  "create_wiki_page",
  "link_to_wiki",
  "update_wiki_page",
  // Fourteenth round: instructions are read by every later run of their agents, whoever it answers, and a proposal by
  // its reviewers (an organization's context by everyone's runs); none keeps an audience.
  "propose_instruction_change",
  // Not available after reading restricted content (ADR 0283 §13, ninth round's cut): a reminder's and a background
  // work's words reach routines, the calendar, the Tasks board and audits.
  "post_update",
  "schedule_reminder",
  "work_in_background",
  // What the browser, the computer or the person's apps type, click or send reaches whoever reads the other side.
  "apps_act",
  // Opening or closing a page sends the address the run chose; a checkbox is a change.
  "browser_check",
  "browser_click",
  "browser_close",
  "browser_do",
  "browser_fill",
  "browser_make_password",
  "browser_open",
  "browser_press",
  // A screenshot saves a file even with no path (`screenshots/<time>`): a held run takes none.
  "browser_screenshot",
  "browser_select",
  "browser_type_secret",
  "browser_upload",
  "desktop_do",
  "desktop_screenshot",
  "propose_settings_change",
  "request_settings_change",
  "add_agent_to_channel",
  "browser_profile",
  "cancel_task",
  "commit_co_author",
  "create_channel",
  "create_dashboard",
  // A comment is the issue's activity, read by everyone who sees the issue, never gated to an audience.
  "comment_issue",
  "create_issue",
  "create_routine",
  "create_skill",
  "create_widget",
  "delete_routine",
  "follow_up",
  "ignore_usage_limit",
  // A computer held for the run keeps what it does and why (`machine_holds`, its audit), read by the computer's people.
  "keep_running",
  // Drive organization and trash actions affect shared state beyond a bounded run's audience.
  "delete_files",
  "restore_files",
  "organize_folder",
  "move_files",
  "offer_answers",
  "offer_approvals",
  "offer_connect_ai",
  "offer_connect_app",
  "offer_feedback",
  "offer_install_skill",
  "offer_invites",
  "offer_open_page",
  "offer_proxy",
  "offer_voice_setup",
  "phone_flow",
  "phone_install",
  "phone_launch",
  "phone_record",
  // Saves a file, as every screenshot.
  "phone_screenshot",
  "phone_repair",
  "propose_agent",
  "propose_event",
  "propose_member_changes",
  "propose_remove_agents",
  "propose_team",
  "report_status",
  "request_folder_access",
  "request_permission",
  "request_secret",
  "run_code",
  "run_routine_now",
  "run_skill_script",
  "schedule_action",
  "send_feedback",
  "send_file_to_url",
  "send_view_link",
  "set_channel_lead",
  "set_reply_style",
  "set_team_week",
  "setup",
  "simulator_start",
  "simulator_stop",
  "share_artifact",
  "share_dashboard",
  "steer_work",
  "stop_work",
  "suggest_code_session",
  "undo_last_change",
  "update_issue",
  "update_routine",
  "update_skill",
  "update_skill_from_source",
  "update_thread",
  "update_widget",
  "vault_delete",
  "vault_list",
  "vault_make_password",
  "vault_save",
  "workspace_action",
] as const;

/**
 * The definitions whose name more than one source gives (ADR 0283 §13): each judged by its source and name. A
 * definition of one of these names from any other source, or listed by no gateway, is refused while the run is held.
 */
const MISSION_REFUSED = Object.fromEntries(
  [
    "ask_decision",
    "complete_mission",
    "get_context",
    "permission_prompt",
    "propose_mission",
    "record_findings",
    "report",
    "request_approval",
    "request_review",
    "start_task",
    "update_plan",
    "upload_artifact",
  ].map((name) => [name, "refuse-when-bounded" as const]),
);
export const SOURCE_POLICY: Readonly<Record<string, Readonly<Record<string, BoundedPolicy>>>> = Object.freeze({
  // A personal agent's request goes to its owner alone (`heldReaders`).
  "approval-requests": { request_approval: "audience-aware" },
  // A mission's own tools (its plan, its report, its approvals, its tasks) reach the mission's people and computer.
  missions: MISSION_REFUSED,
  "mission-bridge": MISSION_REFUSED,
  "mission-run-bridge": MISSION_REFUSED,
  sandbox: { start_task: "refuse-when-bounded" },
});
const SHARED_NAMES = new Set(Object.values(SOURCE_POLICY).flatMap((byName) => Object.keys(byName)));

/** Every built-in tool, by name, with what a held run may do with it. */
export const TOOL_POLICY: Readonly<Record<string, BoundedPolicy>> = Object.freeze({
  ...Object.fromEntries(READ.map((n) => [n, "read" as const])),
  ...Object.fromEntries(AUDIENCE_AWARE.map((n) => [n, "audience-aware" as const])),
  ...Object.fromEntries(REFUSED.map((n) => [n, "refuse-when-bounded" as const])),
});

/**
 * Read tools that are a read only for some input: listing tabs (opening one sends an address the run chose; switching
 * brings a page to the front of the live view people watch), waiting for a device without a note.
 */
const READ_ONLY_WHEN: Readonly<Record<string, (input: Record<string, unknown>) => boolean>> = Object.freeze({
  browser_tabs: (input) => input.action === "list",
  // Waiting for a device: its owner's request and the line people read carry the note.
  wait_for_device: (input) => typeof input.note !== "string" || input.note.trim() === "",
});

/** Whether the registry classifies `name`: by name, or by source for a name more than one source gives. */
export const classifiedName = (name: string) => Object.hasOwn(TOOL_POLICY, name) || SHARED_NAMES.has(name);

/**
 * What a held run may do with `tool` called with `input`: its registry entry for a built-in tool (by its source too,
 * for a name more than one source gives; by its input, for a read only for some input); a connected app's tool (any
 * connection) or one not listed, refused while the run is held.
 */
export function boundedPolicyOf(
  tool: Pick<ToolDefinition, "name" | "connectionId">,
  input?: Record<string, unknown>,
): BoundedPolicy {
  const policy = listedPolicyOf(tool);
  // A read only for some input: without the input (or with another), refused.
  if (policy === "read" && Object.hasOwn(READ_ONLY_WHEN, tool.name)) {
    const readOnly = READ_ONLY_WHEN[tool.name];
    return input && readOnly?.(input) ? "read" : "refuse-when-bounded";
  }
  return policy;
}

function listedPolicyOf(tool: Pick<ToolDefinition, "name" | "connectionId">): BoundedPolicy {
  // A connector's directory (`<prefix>_find_tools`, `<prefix>_use_tool`), by the role the directory registered for it:
  // it lists tools, or names one the gateway then judges as itself.
  if (directoryRole(tool as ToolDefinition)) return "read";
  if (tool.connectionId) return "refuse-when-bounded";
  // Only a definition a gateway listed from a source it trusts (`registerToolSource`): one no gateway listed, or a
  // test's injected tool, is no built-in whatever its name.
  const origin = toolOriginOf(tool);
  if (!origin?.trusted) return "refuse-when-bounded";
  // A name more than one source gives: its definition by the source that listed it.
  if (SHARED_NAMES.has(tool.name)) {
    const source = origin.source;
    const byName = Object.hasOwn(SOURCE_POLICY, source) ? SOURCE_POLICY[source] : undefined;
    return byName && Object.hasOwn(byName, tool.name) ? (byName[tool.name] as BoundedPolicy) : "refuse-when-bounded";
  }
  // Own keys only: a name like `constructor` is no entry, and is refused.
  return Object.hasOwn(TOOL_POLICY, tool.name) ? (TOOL_POLICY[tool.name] as BoundedPolicy) : "refuse-when-bounded";
}

/** Whether everyone `tool` says this call writes to (`heldReaders`) is in `bound`; no answer: no. */
export async function heldReadersFit(
  tool: Pick<ToolDefinition, "heldReaders">,
  input: Record<string, unknown>,
  ctx: ToolContext,
  bound: readonly string[],
): Promise<boolean> {
  if (!tool.heldReaders) return true;
  const readers = await tool.heldReaders(input, ctx).catch(() => null);
  if (!readers) return false;
  const allowed = new Set(bound);
  return readers.every((id) => allowed.has(id));
}

/**
 * Whether a run became held for the refusals (`heldReached`) during a call it began unheld (ADR 0283 R3, fifteenth
 * round): checked at the side-effect boundary, after any admission inside the same call (a file read for an upload),
 * so a tool refused while held sends nothing out once what it read held the run.
 */
export async function reachedNow(ctx: Pick<ToolContext, "db" | "orgId" | "runId">): Promise<boolean> {
  if (!ctx.runId) return false;
  const { heldReached } = await import("./reach");
  return (await heldReached(ctx.db, ctx.orgId, ctx.runId).catch(() => [])) !== null;
}

class ReachedByRead extends Error {}

/**
 * A read that feeds a side effect a held run may not make (an upload, a file sent to an app), done so that it holds the
 * run only if the side effect goes (ADR 0283 R3/R5, sixteenth round): the read runs in a transaction, and when it left
 * the run held for the refusals (`reachedNow`), the transaction is rolled back, so the refusal marks nothing. `ok`
 * false: what was read would hold the run; nothing leaves.
 */
export async function readUnlessReached<T>(
  ctx: Pick<ToolContext, "db" | "orgId" | "runId">,
  read: (db: Executor) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (!ctx.runId) return { ok: true, value: await read(ctx.db) };
  try {
    const value = await ctx.db.transaction(async (tx) => {
      const got = await read(tx);
      if (await reachedNow({ ...ctx, db: tx })) throw new ReachedByRead();
      return got;
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ReachedByRead) return { ok: false };
    throw error;
  }
}
