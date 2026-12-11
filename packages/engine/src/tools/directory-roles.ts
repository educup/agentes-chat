import type { ToolDefinition } from "./types";

/*
 * Which listed tools are a directory's (`tools/directory.ts`): kept apart, with no imports, so the held-run tool policy
 * (`personal-agents/tool-policy.ts`) reads a tool's registered role without loading the directory's search.
 */

/** The directory a listed tool stands for (only on the two directory tools). */
export interface DirectoryRole {
  kind: "find" | "use";
  /** The connector's real tools (already filtered by the agent's grants). */
  tools: ToolDefinition[];
  prefix: string;
  label: string;
  /** The prefix its names had before they followed the connector's own (`vega` for `vega_crm`): those still work. */
  legacy?: string;
  /** The on-demand directory of a run that lists every tool (`EVERY_TOOL`): it only searches them. */
  every?: boolean;
}

const roles = new WeakMap<ToolDefinition, DirectoryRole>();

/** Registers `tool` as a directory's (`directoryTools`, the run's own on-demand one). */
export const registerDirectoryRole = (tool: ToolDefinition, role: DirectoryRole) => {
  roles.set(tool, role);
};

/** The directory behind a listed tool, if it is `find_tools` or `use_tool`. */
export const directoryRole = (tool: ToolDefinition | undefined) => (tool ? roles.get(tool) : undefined);
