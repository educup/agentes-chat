import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { boundedPolicyOf, TOOL_POLICY } from "../src/personal-agents/tool-policy";

/*
 * ADR 0283 §13: what a held run may do with each tool is one registry (`personal-agents/tool-policy.ts`). The server's
 * real sources are enumerated in `apps/server/test/personal-tool-policy.test.ts`. This is the second net, for the
 * sources that list only with a computer, a mailbox, a database or a git host: it scans every literal tool definition
 * (a `name` beside an `inputSchema`) and fails on one the registry doesn't classify.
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

  test("an unlisted tool and a connected app's are refused to a held run", () => {
    expect(boundedPolicyOf({ name: "some_new_tool" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation", connectionId: "c1" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation" })).toBe("read");
    expect(boundedPolicyOf({ name: "post_message" })).toBe("audience-aware");
    expect(boundedPolicyOf({ name: "create_issue" })).toBe("refuse-when-bounded");
    // A directory reads by the role it registered (`directoryRole`), never by its name.
    expect(boundedPolicyOf({ name: "crm_find_tools" })).toBe("refuse-when-bounded");
  });
});
