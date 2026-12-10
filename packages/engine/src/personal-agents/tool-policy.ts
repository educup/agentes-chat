import { directoryRole } from "../tools/directory-roles";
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
  "browser_check",
  "browser_close",
  "browser_open",
  "browser_read",
  "browser_screenshot",
  "browser_scroll",
  "browser_tabs",
  "browser_wait",
  "desktop_read",
  "desktop_screenshot",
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
  "react",
  "read_agent",
  "read_artifact",
  "read_canvas",
  "read_conversation",
  "read_document",
  "read_file",
  "read_presentation",
  "read_skill_file",
  "read_spreadsheet",
  "read_webhook_call",
  "read_wiki_page",
  "review_media",
  "search_context",
  "search_wiki",
  "task_status",
  "team_status",
  "wait_for_code",
  "wait_for_device",
  "web_fetch",
  "web_search",
  "why_no_answer",
  "withdraw_request",
  "release_waiting_agent",
  "cancel_follow_up",
  "cancel_reminder",
  "keep_running",
  "phone_logs",
  "phone_screenshot",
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
  "ask_decision",
  "ask_location",
  "comment_issue",
  "hand_off",
  // Between agents: questions and notes in their DM, answers relayed with their audience.
  "ask_agent",
  "tell_agent",
  // Files and live documents: every version and change a held run writes is checked (`admitFile`, the gate).
  "create_artifact",
  "update_artifact",
  "write_file",
  "upload_file",
  "import_file",
  "export_file",
  "generate_image",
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
  "propose_instruction_change",
  "create_wiki_page",
  "update_wiki_page",
  "link_to_wiki",
  "notebook_write",
  // Owner-only sinks: each names who reads what it writes (`heldReaders`), all of them in the run's audience, or the
  // row keeps none of the run's words (background work: its title, plan and updates are its held messages).
  "post_update",
  "request_approval",
  "schedule_reminder",
  "set_status",
  "work_in_background",
] as const;

const REFUSED = [
  // What the browser, the computer or the person's apps type, click or send reaches whoever reads the other side.
  "apps_act",
  "browser_click",
  "browser_do",
  "browser_fill",
  "browser_make_password",
  "browser_press",
  "browser_select",
  "browser_type_secret",
  "browser_upload",
  "desktop_do",
  "permission_prompt",
  "propose_settings_change",
  "request_settings_change",
  "add_agent_to_channel",
  "browser_profile",
  "cancel_task",
  "commit_co_author",
  "complete_mission",
  "create_channel",
  "create_dashboard",
  "create_issue",
  "create_routine",
  "create_skill",
  "create_widget",
  "delete_routine",
  "follow_up",
  "ignore_usage_limit",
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
  "phone_repair",
  "propose_agent",
  "propose_event",
  "propose_member_changes",
  "propose_mission",
  "propose_remove_agents",
  "propose_team",
  "record_findings",
  "report",
  "report_status",
  "request_folder_access",
  "request_permission",
  "request_review",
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
  "share_artifact",
  "share_dashboard",
  "start_task",
  "steer_work",
  "stop_work",
  "suggest_code_session",
  "undo_last_change",
  "update_issue",
  "update_plan",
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

/** Every built-in tool, by name, with what a held run may do with it. */
export const TOOL_POLICY: Readonly<Record<string, BoundedPolicy>> = Object.freeze({
  ...Object.fromEntries(READ.map((n) => [n, "read" as const])),
  ...Object.fromEntries(AUDIENCE_AWARE.map((n) => [n, "audience-aware" as const])),
  ...Object.fromEntries(REFUSED.map((n) => [n, "refuse-when-bounded" as const])),
});

/**
 * What a held run may do with `tool`: its registry entry for a built-in tool; a connected app's tool (any connection)
 * or one not listed, refused while the run is held.
 */
export function boundedPolicyOf(tool: Pick<ToolDefinition, "name" | "connectionId">): BoundedPolicy {
  // A connector's directory (`<prefix>_find_tools`, `<prefix>_use_tool`), by the role the directory registered for it:
  // it lists tools, or names one the gateway then judges as itself.
  if (directoryRole(tool as ToolDefinition)) return "read";
  if (tool.connectionId) return "refuse-when-bounded";
  return TOOL_POLICY[tool.name] ?? "refuse-when-bounded";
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
