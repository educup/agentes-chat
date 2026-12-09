import type { KeyWrapper } from "@agenteschat/adapters";
import type { CustomDeps } from "../connectors/custom";
import type { ServerCatalog } from "../connectors/listing";
import type { IntegrationDeps } from "../integrations/apps";
import type { MailDeps } from "../mail/accounts";
import type { PluginDeps } from "../plugins/installs";
import type { SandboxDeps } from "../sandbox";
import type { VaultDeps } from "../vault/service";
import type { ActionDeps } from "../workspace-actions";
import { APP_AGENT_TOOLS, registerAgentTools } from "./agent-tools";
import { APP_APPROVAL_TOOLS, registerApprovalTools } from "./approval-tools";
import { APP_CHANNEL_TOOLS, registerChannelTools } from "./channel-tools";
import { APP_CONNECTOR_TOOLS, registerConnectorTools } from "./connector-tools";
import type { AppPrincipal } from "./grants";
import { APP_ROUTINE_TOOLS, registerRoutineTools } from "./routine-tools";
import type { AppsToolDeps, RegisterTool } from "./tools";
import type { AppScope } from "./urls";

/**
 * The tools of each area of the app (ADR 0119 addendum of 2026-12-08): one file per area, each with its tools' scopes
 * in registration order and one registrar. A new area adds one entry to each list below.
 */
const AREAS = [APP_ROUTINE_TOOLS, APP_CHANNEL_TOOLS, APP_AGENT_TOOLS, APP_CONNECTOR_TOOLS, APP_APPROVAL_TOOLS] as const;
const REGISTRARS = [
  registerRoutineTools,
  registerChannelTools,
  registerAgentTools,
  registerConnectorTools,
  registerApprovalTools,
] as const;

type KeysOf<T> = T extends unknown ? keyof T : never;
export type AreaToolName = KeysOf<(typeof AREAS)[number]>;

/**
 * What the app's routes build from the server's configuration, handed to the area tools so each calls the engine with
 * the same dependencies its route does. None: the tools that need it say so.
 */
export interface AppsAreaDeps {
  /** Connectors and MCP servers by address (`connectorRoutes`, `customConnectorRoutes`). */
  custom: CustomDeps;
  /** What the connector catalog offers on this server. */
  catalog: ServerCatalog;
  composioCallsPerMonth: number;
  /** Removes a connection as `DELETE …/connectors/{id}` does: at its provider and its GitHub App installs first. */
  disconnect: (userId: string, orgId: string, connectionId: string) => Promise<void>;
  mail: MailDeps;
  vault: VaultDeps;
  plugins: PluginDeps;
  integrations: IntegrationDeps;
  /** The action cards' deps (`actionRoutes`); their hub and mail also delete an agent for good. */
  cards: ActionDeps;
  sandbox: SandboxDeps | null;
  keyWrappers: KeyWrapper[];
}

export function registerAreaTools(deps: AppsToolDeps, p: AppPrincipal, tool: RegisterTool) {
  for (const register of REGISTRARS) register(deps, p, tool);
}

/** The area tools a connection holding `scopes` lists, in the order `tools/list` shows them. */
export const areaToolNames = (scopes: readonly AppScope[]) =>
  AREAS.flatMap((area) => Object.entries(area).flatMap(([name, scope]) => (scopes.includes(scope) ? [name] : [])));

/** Every area tool, and the ones a read-only connection lists. */
export const AREA_TOOL_NAMES = areaToolNames(["read", "write", "manage"]);
export const AREA_READ_TOOL_NAMES = areaToolNames(["read"]);
