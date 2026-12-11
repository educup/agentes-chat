import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifiedName, boundedPolicyOf as policyOf } from "../src/personal-agents/tool-policy";
import { registerToolSource } from "../src/tools/tool-origins";
import type { ToolDefinition } from "../src/tools/types";

/** A definition as a gateway lists it from a source it trusts. */
const boundedPolicyOf = (tool: { name: string; connectionId?: string }, input?: Record<string, unknown>) => {
  registerToolSource(tool as ToolDefinition, "a-built-in-source");
  return policyOf(tool, input);
};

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
    expect(names.filter((n) => !classifiedName(n))).toEqual([]);
  });

  test("an unlisted tool and a connected app's are refused to a held run", () => {
    expect(boundedPolicyOf({ name: "some_new_tool" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation", connectionId: "c1" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "read_conversation" })).toBe("read");
    expect(boundedPolicyOf({ name: "post_message" })).toBe("audience-aware");
    expect(boundedPolicyOf({ name: "create_issue" })).toBe("refuse-when-bounded");
    // A directory reads by the role it registered (`directoryRole`), never by its name.
    expect(boundedPolicyOf({ name: "crm_find_tools" })).toBe("refuse-when-bounded");
    // Looking, not acting: a page or screen only as it is, kept nowhere.
    expect(boundedPolicyOf({ name: "browser_tabs" }, { action: "list" })).toBe("read");
    expect(boundedPolicyOf({ name: "browser_tabs" }, { action: "switch", tab: "t2" })).toBe("refuse-when-bounded");
    expect(boundedPolicyOf({ name: "browser_tabs" }, { action: "open", url: "https://x.example/?q=1" })).toBe(
      "refuse-when-bounded",
    );
    expect(boundedPolicyOf({ name: "browser_tabs" })).toBe("refuse-when-bounded");
    // Waiting for a device: its owner and the line read the note. A computer held keeps what and why.
    expect(boundedPolicyOf({ name: "wait_for_device" }, { device: "Pixel 8" })).toBe("read");
    expect(boundedPolicyOf({ name: "wait_for_device" }, { device: "Pixel 8", note: "segredo" })).toBe(
      "refuse-when-bounded",
    );
    expect(boundedPolicyOf({ name: "keep_running" }, {})).toBe("refuse-when-bounded");
    // A screenshot saves a file even with no path.
    for (const name of [
      "browser_screenshot",
      "desktop_screenshot",
      "phone_screenshot",
      "comment_issue",
      // Thirteenth round: the wiki keeps no audience.
      "create_wiki_page",
      "update_wiki_page",
      "link_to_wiki",
    ])
      expect(boundedPolicyOf({ name }, {})).toBe("refuse-when-bounded");
    // Fourteenth round: a personal agent's computer is its owner's private source; writing there names its owner
    // (`heldReaders`), and what goes to the Drive is a gated file after the computer's door.
    for (const name of ["write_file", "upload_file", "import_file", "export_file"])
      expect(boundedPolicyOf({ name }, {})).toBe("audience-aware");
    for (const name of ["browser_open", "browser_close", "browser_check", "simulator_start", "simulator_stop"])
      expect(boundedPolicyOf({ name }, {})).toBe("refuse-when-bounded");
    // A definition no gateway listed, or one an untrusted source gave, is no built-in whatever its name.
    expect(policyOf({ name: "read_conversation" })).toBe("refuse-when-bounded");
    const injected = { name: "read_conversation" } as ToolDefinition;
    registerToolSource(injected, "context", false);
    expect(policyOf(injected)).toBe("refuse-when-bounded");
    // Own keys only.
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"])
      expect(boundedPolicyOf({ name })).toBe("refuse-when-bounded");
    // A name more than one source gives, listed by no gateway: refused, whichever source's it would be.
    expect(boundedPolicyOf({ name: "request_approval" })).toBe("refuse-when-bounded");
  });
});
