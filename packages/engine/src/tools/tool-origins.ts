import type { ToolDefinition } from "./types";

/*
 * Which source listed each tool definition (`ToolSource.name`), and whether the gateway that listed it trusts that
 * source: set by the gateway as it lists them, kept apart with no imports, so the held-run tool policy
 * (`personal-agents/tool-policy.ts`) judges a definition by where it came from, never by the name it declares (ADR 0283
 * §13). A source given to a gateway as untrusted (`untrustedSources`, a test's injected tools) is judged as no
 * built-in: whatever name its tools take, a held run may not call them.
 */

interface ToolOrigin {
  source: string;
  trusted: boolean;
}

const origins = new WeakMap<ToolDefinition, ToolOrigin>();

/** Records that `source` listed `tool`, trusted or not by the gateway that listed it. */
export const registerToolSource = (tool: ToolDefinition, source: string, trusted = true) => {
  origins.set(tool, { source, trusted });
};

/** Where `tool` came from, if a gateway listed it. */
export const toolOriginOf = (tool: Pick<ToolDefinition, "name">): ToolOrigin | undefined =>
  origins.get(tool as ToolDefinition);
