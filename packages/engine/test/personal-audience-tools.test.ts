import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { boundedPolicyOf, TOOL_POLICY } from "../src/personal-agents/tool-policy";

/*
 * ADR 0283 §13: what a held run may do with each tool is one registry (`personal-agents/tool-policy.ts`). This scans
 * every built-in tool definition (a `name` beside an `inputSchema`) and fails on one the registry doesn't classify:
 * a new tool that writes is refused to a held run until it is classified on purpose.
 */

const SRC = join(import.meta.dir, "..", "src");
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });

function toolNames() {
  const texts = sources(SRC).map((p) => readFileSync(p, "utf8"));
  const constants = new Map<string, string>();
  for (const text of texts)
    for (const m of text.matchAll(/const ([A-Z_]+_TOOL[A-Z_]*) = "([a-z_]+)"/g))
      if (m[1] && m[2]) constants.set(m[1], m[2]);
  const names = new Set<string>();
  for (const text of texts)
    for (const m of text.matchAll(/\bname: (?:"([a-z_][a-z0-9_]*)"|([A-Z_][A-Z0-9_]*)),\s*\n/g)) {
      const name = m[1] ?? constants.get(m[2] ?? "");
      const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + 3000);
      // A tool source's own name (`name: "git", async tools(…)`) is no tool.
      if (name && after.includes("inputSchema") && !/^\s*async tools\(/.test(after)) names.add(name);
    }
  return [...names].sort();
}

describe("a held run's tools (ADR 0283 §13)", () => {
  test("every built-in tool is classified", () => {
    const names = toolNames();
    expect(names.length).toBeGreaterThan(100);
    expect(names.filter((n) => !TOOL_POLICY[n])).toEqual([]);
  });

  test("the registry names no tool that doesn't exist", () => {
    // The tool directory's two are named in code, not by a literal definition (`tools/directory.ts`).
    const names = new Set([...toolNames(), "find_tools", "use_tool"]);
    expect(Object.keys(TOOL_POLICY).filter((n) => !names.has(n))).toEqual([]);
  });

  test("an unlisted tool and a connected app's are refused to a held run", () => {
    expect(boundedPolicyOf({ name: "some_new_tool" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation", connectionId: "c1" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation" })).toBe("read");
    expect(boundedPolicyOf({ name: "post_message" })).toBe("audience-aware");
    expect(boundedPolicyOf({ name: "create_issue" })).toBe("refuse-when-bounded");
  });
});
