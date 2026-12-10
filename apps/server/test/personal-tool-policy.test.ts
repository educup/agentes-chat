import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { eq, schema } from "@agenteschat/db";
import {
  ALL_TOOLS,
  BOUNDED_TOOL_REFUSAL,
  boundedPolicyOf,
  CONNECTOR_ALL,
  directoryRole,
  type McpConnect,
  TOOL_POLICY,
  type ToolContext,
  type ToolDefinition,
} from "@agenteschat/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/*
 * ADR 0283 §13: what a held run may do with each tool is one registry (`personal-agents/tool-policy.ts`). This lists
 * the tools of the server's real sources, as its engine builds them, over agents and runs that make each source list
 * what it can: a plain agent's run in a channel, in the background and through a computer's bridge (with and without a
 * mission task), an agent with no grants (the computer's, the browser's and the person's apps' tools are listed to it
 * as not allowed yet), an agent granted everything (missions, the sandbox), and a connected app with a directory.
 * Every built-in tool listed must be classified; a connected app's tool is refused, and a directory reads, by the role
 * the directory registered for it. Tools only a source with a computer, a mailbox, a database or a git host lists are
 * classified by the source scan in `packages/engine/test/personal-audience-tools.test.ts`.
 */

const sourcesOf = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourcesOf(path) : path.endsWith(".ts") ? [path] : [];
  });

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const connectorTools = Array.from({ length: 45 }, (_, i) => ({
  name: `ledger_entries${i}_list`,
  description: `Ledger action ${i}.`,
  inputSchema: { type: "object" },
}));

async function serverWithEverything() {
  const mcpConnect: McpConnect = async () => ({
    listTools: async () => connectorTools,
    callTool: async () => ({ content: "ok", isError: false }),
    close: async () => {},
  });
  t = await createTestServer({
    mcpConnect,
    resolveHost: async () => ["93.184.216.34"],
    env: { BRAVE_SEARCH_API_KEY: "brave-test-key", FEEDBACK_EMAIL: "feedback@example.com" },
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seed = await seedOrg(owner);
  const agent = async (handle: string) =>
    (await (
      await owner(`/api/app/organizations/${seed.orgId}/agents`, {
        json: {
          name: handle,
          handle,
          model: "claude-sonnet-5-5",
          credentialId: seed.credentialId,
          monthlyBudgetUsd: 5,
        },
      })
    ).json()) as { id: string };
  const bare = await agent("bare");
  const everything = await agent("everything");
  await t.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, bare.id));
  const res = await owner(`/api/app/organizations/${seed.orgId}/connectors/custom`, {
    json: { serverUrl: "https://ledger.example.com/mcp", apiKey: "ledger_secret_12345", label: "Ledger" },
  });
  expect(res.status).toBe(200);
  const { server } = (await res.json()) as { server: { id: string } };
  const saved = await owner(`/api/app/organizations/${seed.orgId}/connectors/custom/${server.id}/tools`, {
    method: "PUT",
    json: { label: "Ledger", tools: connectorTools.map((x) => ({ name: x.name, access: "read", label: x.name })) },
  });
  expect(saved.status).toBe(200);
  await t.db
    .insert(schema.agentScopes)
    .values([
      { orgId: seed.orgId, agentId: everything.id, scope: ALL_TOOLS },
      { orgId: seed.orgId, agentId: everything.id, connectionId: server.id, scope: CONNECTOR_ALL },
    ])
    .onConflictDoNothing();
  const ctx = (agentId: string, extra: Partial<ToolContext> = {}): ToolContext => ({
    db: t.db,
    orgId: seed.orgId,
    agentId,
    runId: crypto.randomUUID(),
    channelId: seed.channelId,
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
    ...extra,
  });
  const contexts = [seed.agentId, bare.id, everything.id].flatMap((id) => [
    ctx(id),
    ctx(id, { background: true }),
    ctx(id, { bridge: { machineId: crypto.randomUUID() } }),
    ctx(id, { bridge: { machineId: crypto.randomUUID(), taskId: crypto.randomUUID() } }),
  ]);
  return {
    contexts,
    // Tools on demand: the groups not loaded behind the run's own directory. Without: the big app as its directory.
    directoryContexts: [ctx(everything.id, { loadedGroups: [] }), ctx(everything.id)],
  };
}

describe("a held run's tools, from the server's real sources (ADR 0283 §13)", () => {
  test("every built-in tool is classified; a connected app's is refused; a directory reads by its role", async () => {
    const { contexts, directoryContexts } = await serverWithEverything();
    const listed = new Map<string, ToolDefinition>();
    for (const c of contexts) for (const tool of await t.engine.tools.every(c)) listed.set(tool.name, tool);
    const builtIn = [...listed.values()].filter((tool) => !tool.connectionId);
    const connected = [...listed.values()].filter((tool) => tool.connectionId);
    // The sources this fixture reaches, each by one of its tools.
    for (const name of [
      "web_search",
      "browser_do",
      "desktop_do",
      "apps_act",
      "run_code",
      "send_feedback",
      "set_status",
    ])
      expect(listed.has(name)).toBe(true);
    expect(builtIn.filter((tool) => !TOOL_POLICY[tool.name]).map((tool) => tool.name)).toEqual([]);
    expect(connected.length).toBe(connectorTools.length);
    expect(connected.filter((tool) => boundedPolicyOf(tool) !== "refuse-when-bounded")).toEqual([]);

    // The connected app goes as its directory, and the run's own tools on demand behind one too.
    const shown = (await Promise.all(directoryContexts.map((c) => t.engine.tools.list(c)))).flat();
    const directories = shown.filter((tool) => directoryRole(tool));
    expect(directories.map((tool) => tool.name).sort()).toEqual(
      expect.arrayContaining(["find_tools", "use_tool", "ledger_find_tools", "ledger_use_tool"]),
    );
    expect(directories.filter((tool) => boundedPolicyOf(tool) !== "read")).toEqual([]);
    // A tool named like one, without a directory's role, is no directory.
    const lookalike = { ...directories[0], name: "ledger_find_tools" } as ToolDefinition;
    expect(boundedPolicyOf(lookalike)).toBe("refuse-when-bounded");
    expect(BOUNDED_TOOL_REFUSAL).toContain("restricted content");

    // The registry names no tool that doesn't exist: each is listed here or named in the engine's sources.
    const engineText = sourcesOf(join(import.meta.dir, "..", "..", "..", "packages", "engine", "src"))
      .filter((path) => !path.endsWith("tool-policy.ts"))
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    expect(Object.keys(TOOL_POLICY).filter((name) => !listed.has(name) && !engineText.includes(`"${name}"`))).toEqual(
      [],
    );
  }, 60_000);
});
