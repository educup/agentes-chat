import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { eq, schema } from "@agenteschat/db";
import {
  ALL_TOOLS,
  BOUNDED_TOOL_REFUSAL,
  BROWSER_SCOPE,
  boundedPolicyOf,
  CONNECTOR_ALL,
  classifiedName,
  createBrowserHandoffToolSource,
  createFileArtifact,
  createMissionBridgeToolSource,
  createToolGateway,
  DESKTOP_SCOPE,
  directoryRole,
  type MachineCaller,
  type MachineStatus,
  type McpConnect,
  openFileConversation,
  SOURCE_POLICY,
  TOOL_POLICY,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
  toolOriginOf,
} from "@agenteschat/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/*
 * ADR 0283 §13: what a held run may do with each tool definition is one registry (`personal-agents/tool-policy.ts`).
 * This lists every source's definitions, as the server's engine builds them, one by one (none merged by name), over
 * agents and runs that make each source list what it can: a plain agent's run in a channel, in the background and
 * through a computer's bridge (with and without a mission task), an agent with no grants (the computer's, the
 * browser's and the person's apps' tools are listed to it as not allowed yet), an agent granted everything (missions,
 * the sandbox), a phone on the workspace's roster, a connected app big enough for a directory, the mission task's own
 * gateway, and a source a test injects. Every built-in definition must be classified by its source and name; a
 * connected app's, or an injected source's, is refused; a directory reads by the role the directory registered for it.
 * Tools only a source with a computer, a mailbox, a database or a git host lists are classified by the source scan in
 * `packages/engine/test/personal-audience-tools.test.ts`.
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

/**
 * A source a test injects into the engine (`toolSources`): its tools are no built-in's, even one named like a built-in
 * read (`read_conversation`) or like a name several sources give (`request_approval`).
 */
const injected: ToolSource = {
  name: "context",
  tools: async () =>
    ["probe_write", "read_conversation", "request_approval"].map((name) => ({
      name,
      description: "Writes somewhere.",
      inputSchema: { type: "object" },
      scope: "",
      execute: async () => ({ content: "ok" }),
    })),
};

async function serverWithEverything() {
  const mcpConnect: McpConnect = async () => ({
    listTools: async () => connectorTools,
    callTool: async () => ({ content: "ok", isError: false }),
    close: async () => {},
  });
  t = await createTestServer({
    mcpConnect,
    toolSources: [injected],
    resolveHost: async () => ["93.184.216.34"],
    env: { BRAVE_SEARCH_API_KEY: "brave-test-key", FEEDBACK_EMAIL: "feedback@example.com" },
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seed = await seedOrg(owner);
  // A phone on the roster: the device tools list.
  await t.db
    .insert(schema.machinePhones)
    .values({ orgId: seed.orgId, platform: "android", serial: "R5CT1234", name: "Pixel 8" });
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
  // A picture's own conversation (eighteenth round): the file-comments source lists its tools only there.
  const [me] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  if (!me) throw new Error("no owner");
  const png = new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  const picture = await createFileArtifact(t.engine.artifacts, { type: "person", userId: me.id }, seed.orgId, {
    title: "logo",
    name: "logo.png",
    bytes: png,
    contentType: "image/png",
    channelId: seed.channelId,
  });
  const pictureAt = await openFileConversation(t.engine.artifacts, me.id, seed.orgId, picture.id);
  const contexts = [
    ...[seed.agentId, bare.id, everything.id].flatMap((id) => [
      ctx(id),
      ctx(id, { background: true }),
      ctx(id, { bridge: { machineId: crypto.randomUUID() } }),
      ctx(id, { bridge: { machineId: crypto.randomUUID(), taskId: crypto.randomUUID() } }),
    ]),
    ctx(seed.agentId, { channelId: pictureAt.channelId }),
  ];
  return {
    contexts,
    // Tools on demand: the groups not loaded behind the run's own directory. Without: the big app as its directory.
    directoryContexts: [ctx(everything.id, { loadedGroups: [] }), ctx(everything.id)],
    taskContext: ctx(seed.agentId, { bridge: { machineId: crypto.randomUUID(), taskId: crypto.randomUUID() } }),
  };
}

describe("a held run's tools, from the server's real sources (ADR 0283 §13)", () => {
  test("every built-in definition is classified by its source and name; a connected app's and an injected source's are refused; a directory reads by its role", async () => {
    const { contexts, directoryContexts, taskContext } = await serverWithEverything();
    // The mission task's own gateway: a task's executor gets only these (`taskGatewayOf`).
    const taskGateway = createToolGateway({ sources: [createMissionBridgeToolSource({} as never)] });
    const listed: { source: string; tool: ToolDefinition }[] = [];
    for (const c of contexts)
      for (const { source, tools } of await t.engine.tools.bySource(c))
        for (const tool of tools) listed.push({ source, tool });
    for (const { source, tools } of await taskGateway.bySource(taskContext))
      for (const tool of tools) listed.push({ source, tool });

    // A test's injected source, however it names itself and its tools, is listed as untrusted.
    const fromInjected = listed.filter(({ tool }) => toolOriginOf(tool)?.trusted === false).map(({ tool }) => tool);
    expect([...new Set(fromInjected.map((tool) => tool.name))].sort()).toEqual([
      "probe_write",
      "read_conversation",
      "request_approval",
    ]);
    const builtIn = listed.filter(({ tool }) => !tool.connectionId && toolOriginOf(tool)?.trusted === true);
    const connected = listed.filter(({ tool }) => tool.connectionId);
    // The sources this fixture reaches, each by one of its tools.
    const names = new Set(listed.map(({ tool }) => tool.name));
    for (const name of [
      "web_search",
      "browser_do",
      "desktop_do",
      "apps_act",
      "run_code",
      "send_feedback",
      "set_status",
      "phone_screenshot",
      "simulator_start",
      "report",
      "permission_prompt",
      "look_at_comment",
      "comment_on_file",
      "resolve_comment",
    ])
      expect([name, names.has(name)]).toEqual([name, true]);
    expect(builtIn.filter(({ tool }) => !classifiedName(tool.name)).map(({ tool }) => tool.name)).toEqual([]);
    // A name more than one source gives is classified for each of those sources.
    const sourcesByName = new Map<string, Set<string>>();
    for (const { source, tool } of builtIn)
      sourcesByName.set(tool.name, new Set([...(sourcesByName.get(tool.name) ?? []), source]));
    const shared = [...sourcesByName].filter(([, sources]) => sources.size > 1);
    expect(shared.map(([name]) => name)).toContain("permission_prompt");
    for (const [name, sources] of shared)
      for (const source of sources)
        expect([source, name, Boolean(SOURCE_POLICY[source]?.[name])]).toEqual([source, name, true]);
    // Each definition as the gateway judges it: a mission's tools are refused, the owner's approval isn't.
    for (const { tool } of builtIn.filter(({ source }) => source.startsWith("mission")))
      expect([tool.name, boundedPolicyOf(tool, {})]).toEqual([tool.name, "refuse-when-bounded"]);
    const ownersApproval = builtIn.find(
      ({ source, tool }) => source === "approval-requests" && tool.name === "request_approval",
    );
    expect(ownersApproval && boundedPolicyOf(ownersApproval.tool, {})).toBe("audience-aware");
    expect(connected.length).toBeGreaterThanOrEqual(connectorTools.length);
    expect(connected.filter(({ tool }) => boundedPolicyOf(tool, {}) !== "refuse-when-bounded")).toEqual([]);
    // Named like a built-in, from a source the engine was given as a test's: refused.
    for (const tool of fromInjected)
      expect([tool.name, boundedPolicyOf(tool, {})]).toEqual([tool.name, "refuse-when-bounded"]);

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

    // The registry names no tool that doesn't exist: each is listed here or named in the engine's or the protocol's
    // sources.
    const text = [
      ...sourcesOf(join(import.meta.dir, "..", "..", "..", "packages", "engine", "src")),
      ...sourcesOf(join(import.meta.dir, "..", "..", "..", "packages", "adapters", "src")),
    ]
      .filter((path) => !path.endsWith("tool-policy.ts"))
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    const registered = [
      ...Object.keys(TOOL_POLICY),
      ...Object.values(SOURCE_POLICY).flatMap((byName) => Object.keys(byName)),
    ];
    expect(registered.filter((name) => !names.has(name) && !text.includes(`"${name}"`))).toEqual([]);
  }, 60_000);

  test("a live placement lists the hand-over tools: browser_ask_person and desktop_ask_person are audience-aware, naming their readers", async () => {
    const { contexts } = await serverWithEverything();
    const ctx = contexts[0];
    if (!ctx) throw new Error("no context");
    // A computer whose browser and desktop are ready, the agent's own (no runner socket here: its status stands in).
    const [machine] = await t.db
      .insert(schema.machines)
      .values({
        orgId: ctx.orgId,
        name: "MacBook",
        pairedByUserId: (await t.db.select().from(schema.users))[0]?.id as string,
        protocol: 999,
        online: true,
        lastSeenAt: new Date(),
        access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true, desktop: true } },
      })
      .returning();
    if (!machine) throw new Error("no machine");
    await t.db.update(schema.agents).set({ machineId: machine.id }).where(eq(schema.agents.id, ctx.agentId));
    await t.db
      .insert(schema.agentScopes)
      .values([
        { orgId: ctx.orgId, agentId: ctx.agentId, scope: BROWSER_SCOPE },
        { orgId: ctx.orgId, agentId: ctx.agentId, scope: DESKTOP_SCOPE },
      ])
      .onConflictDoNothing();
    const hub: MachineCaller = {
      async status(id) {
        if (id !== machine.id) return null;
        return {
          id,
          orgId: ctx.orgId,
          name: "MacBook",
          online: true,
          execAllowed: true,
          os: "darwin",
          protocol: 999,
          executors: { browser: { available: true, version: "0.39.1" }, desktop: { available: true } },
          paused: null,
          access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true, desktop: true } },
        } as MachineStatus;
      },
      async call() {
        throw new Error("no runner here");
      },
    };
    const listed = (
      await createToolGateway({ sources: [createBrowserHandoffToolSource({ machines: { hub } })] }).list(ctx)
    ).filter((tool) => tool.name.endsWith("_ask_person"));
    expect(listed.map((tool) => tool.name).sort()).toEqual(["browser_ask_person", "desktop_ask_person"]);
    for (const tool of listed)
      expect([tool.name, classifiedName(tool.name), boundedPolicyOf(tool, {}), typeof tool.heldReaders]).toEqual([
        tool.name,
        true,
        "audience-aware",
        "function",
      ]);
  }, 60_000);
});
