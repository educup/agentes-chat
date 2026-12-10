import type { ToolDefinition } from "./types";

/*
 * Which source listed each tool definition (`ToolSource.name`): set by the gateway as it lists them, kept apart with no
 * imports, so the held-run tool policy (`personal-agents/tool-policy.ts`) judges a definition by its source and name,
 * never by its name alone (ADR 0283 §13).
 */

const origins = new WeakMap<ToolDefinition, string>();

/** Records that `source` listed `tool`. */
export const registerToolSource = (tool: ToolDefinition, source: string) => {
  origins.set(tool, source);
};

/** The source that listed `tool`, if a gateway listed it. */
export const toolSourceOf = (tool: Pick<ToolDefinition, "name">): string | undefined =>
  origins.get(tool as ToolDefinition);
