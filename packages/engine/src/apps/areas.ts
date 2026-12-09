import { z } from "zod";
import { ADMIN_FIELDS, APP_ADMIN_TOOLS, registerAdminTools } from "./admin-tools";
import { APP_AGENT_TOOLS, registerAgentTools } from "./agent-tools";
import { APP_APPROVAL_TOOLS, registerApprovalTools } from "./approval-tools";
import { APP_CHANNEL_TOOLS, registerChannelTools } from "./channel-tools";
import { APP_COMPUTER_TOOLS, COMPUTER_FIELDS, registerComputerTools } from "./computer-tools";
import { APP_CONNECTOR_TOOLS, registerConnectorTools } from "./connector-tools";
import type { AppPrincipal } from "./grants";
import { APP_INBOX_TOOLS, INBOX_FIELDS, registerInboxTools } from "./inbox-tools";
import { APP_KNOWLEDGE_TOOLS, KNOWLEDGE_FIELDS, registerKnowledgeTools } from "./knowledge-tools";
import { APP_ROUTINE_TOOLS, registerRoutineTools } from "./routine-tools";
import type { AppsToolDeps, RegisterTool } from "./tools";
import type { AppScope } from "./urls";
import { APP_WORK_TOOLS, registerWorkTools, WORK_FIELDS } from "./work-tools";

/**
 * The tools of each area of the app (ADR 0119 addenda of 2026-12-08): one file per area, each with its tools' scopes
 * in registration order and one registrar, so a connected app does what the person does in agentes.chat with the same
 * permission. A new area adds one entry to each list below.
 */
const AREAS = [
  APP_ROUTINE_TOOLS,
  APP_CHANNEL_TOOLS,
  APP_AGENT_TOOLS,
  APP_CONNECTOR_TOOLS,
  APP_APPROVAL_TOOLS,
  APP_WORK_TOOLS,
  APP_KNOWLEDGE_TOOLS,
  APP_ADMIN_TOOLS,
  APP_COMPUTER_TOOLS,
  APP_INBOX_TOOLS,
  { describe_actions: "read" },
] as const;
const REGISTRARS = [
  registerRoutineTools,
  registerChannelTools,
  registerAgentTools,
  registerConnectorTools,
  registerApprovalTools,
  registerWorkTools,
  registerKnowledgeTools,
  registerAdminTools,
  registerComputerTools,
  registerInboxTools,
] as const;

/** The fields of the tools that take theirs in one `fields` object: what `describe_actions` answers instead. */
const AREA_FIELDS = {
  work: WORK_FIELDS,
  knowledge: KNOWLEDGE_FIELDS,
  workspace_admin: ADMIN_FIELDS,
  computers: COMPUTER_FIELDS,
  inbox: INBOX_FIELDS,
} as const;

type KeysOf<T> = T extends unknown ? keyof T : never;
export type AreaToolName = KeysOf<(typeof AREAS)[number]>;

export function registerAreaTools(deps: AppsToolDeps, p: AppPrincipal, tool: RegisterTool) {
  for (const register of REGISTRARS) register(deps, p, tool);

  const tools = Object.keys(AREA_FIELDS) as [keyof typeof AREA_FIELDS, ...(keyof typeof AREA_FIELDS)[]];
  tool(
    "describe_actions",
    {
      scope: "read",
      title: "Describe an area tool's fields",
      description:
        "Returns the fields the actions of work, knowledge, workspace_admin, computers or inbox take inside their fields object, as JSON Schema, with each field's type and limits.",
      input: z.object({ tool: z.enum(tools) }).strict(),
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    },
    async (args) => ({ tool: args.tool, fields: z.toJSONSchema(AREA_FIELDS[args.tool], { unrepresentable: "any" }) }),
  );
}

/** The area tools a connection holding `scopes` lists, in the order `tools/list` shows them. */
export const areaToolNames = (scopes: readonly AppScope[]) =>
  AREAS.flatMap((area) => Object.entries(area).flatMap(([name, scope]) => (scopes.includes(scope) ? [name] : [])));

/** Every area tool, and the ones a read-only connection lists. */
export const AREA_TOOL_NAMES = areaToolNames(["read", "write", "manage"]);
export const AREA_READ_TOOL_NAMES = areaToolNames(["read"]);
