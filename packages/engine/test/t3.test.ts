import { afterEach, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@agenteschat/adapters";
import { and, eq, schema } from "@agenteschat/db";
import {
  configureT3,
  createExternalAgent,
  deliverT3,
  finishT3,
  openDm,
  postPersonMessage,
  recordWakes,
  T3_JOB,
  t3Origin,
} from "../src";
import type { McpSession } from "../src/connectors/mcp";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const origin = "https://environment.example.com";
const thread = { threadId: "sandbox", title: "Test conversation", archived: false, pendingRequestCount: 0 };
const answer = {
  type: "assistant_message",
  sourceThreadId: thread.threadId,
  visibility: "local",
  runId: "final",
  status: "completed",
  text: "Only this answer",
  createdBy: "agent",
  creationSource: "provider",
  textTruncated: false,
};
async function fixture(scope: "personal" | "workspace") {
  const target = scope === "personal" ? { ...thread, title: "Orchestrator", pinned: true } : thread;
  f = await setup();
  const { db, pubsub } = f,
    orgId = f.org.id,
    owner = f.owner.id;
  const other = await addMember(db, orgId, "member", "Casey");
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const items: unknown[] = [
    { ...answer, runId: "unrelated", text: "foreign" },
    { ...answer, type: "tool_call", text: "tool output" },
    { ...answer, visibility: "inherited", text: "parent" },
    answer,
  ];
  const flags = { offline: false, lost: false, waiting: false };
  const session: McpSession = {
    close: async () => {},
    listTools: async () => [],
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (flags.offline) throw new Error("offline");
      let data: unknown;
      if (name === "t3_environment_links") {
        if (scope === "personal") return { content: "unavailable", isError: true };
        data = {
          environmentId: "host",
          links: [{ environmentId: "linked", status: "reachable", access: "approval-required", label: "Second" }],
        };
      }
      if (name === "t3_thread_list")
        data = {
          threads:
            scope === "personal"
              ? [target, { ...thread, relationshipToParent: "subagent" }]
              : [thread, { ...thread, title: "Orchestrator" }, { ...thread, pinned: true }],
        };
      if (name === "t3_thread_read") data = { thread: target, items };
      if (name === "t3_thread_send") {
        items.push({ ...answer, type: "user_message", creationSource: "mcp", runId: "original", text: args.message });
        if (flags.lost) throw new Error("lost response");
        data = { threadId: thread.threadId, runId: "original", status: "queued", delivery: "queued" };
      }
      if (name === "t3_thread_wait")
        data = {
          threadId: thread.threadId,
          runId: "original",
          timedOut: false,
          status: flags.waiting ? "waiting" : "completed",
          ...(!flags.waiting ? { resultRun: { runId: "final", status: "completed" } } : {}),
        };
      return { content: "", isError: false, data };
    },
  };
  const fetchFake = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/register")) return Response.json({ client_id: "sample-client".repeat(30) });
      if (String(url).endsWith("/mcp")) {
        if (new Headers(init?.headers).get("authorization") !== "Bearer opaque-test-grant")
          return new Response(null, { status: 401 });
        if (init?.method !== "POST") return new Response(null, { status: 405 });
        const { method, id, params } = JSON.parse(String(init.body));
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "Test", version: "1" },
              }
            : { content: [], structuredContent: (await session.callTool(params.name, params.arguments)).data };
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      expect(new URLSearchParams(String(init?.body)).get("code_verifier")?.length).toBe(43);
      return Response.json({
        access_token: "opaque-test-grant",
        scope: "orchestration:read orchestration:operate",
        expires_in: 3600,
      });
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  const d = {
    db,
    pubsub,
    rateLimiter: createMemoryRateLimiter(),
    publicUrl: "https://chat.example.com",
    keyWrappers: [f.keyWrapper],
    fetch: fetchFake,
  };
  const made = await createExternalAgent(
    d,
    owner,
    orgId,
    { scope, name: "Sample", handle: "sample" },
    { token: false },
  );
  const agentId = made.externalAgent.agent.id;
  const config = (input: Parameters<typeof configureT3>[4], by = owner) => configureT3(d, by, orgId, agentId, input);
  const auth = await config({ action: "connect", url: `${origin}/mcp` });
  const query = { state: new URL(String(auth.authorize)).searchParams.get("state") ?? "", iss: origin, code: "sample" };
  const finish = (state = query.state) => finishT3(d, owner, orgId, agentId, { ...query, state });
  await expect(finish("invalid")).rejects.toThrow();
  await finish();
  await expect(finish()).rejects.toThrow();
  expect((await config({ action: "list" })).threads).toEqual([{ label: target.title, value: thread.threadId }]);
  const channelId = scope === "personal" ? (await openDm(db, owner, orgId, { agentId })).id : f.general.id;
  if (scope === "workspace") await db.insert(schema.channelMembers).values({ orgId, channelId, agentId });
  await config({
    action: "bind",
    environmentId: scope === "personal" ? origin : "linked",
    threadId: thread.threadId,
    users: [owner],
    channels: [channelId],
    acknowledged: true,
  });
  const binding = async () => (await db.select().from(schema.t3Bindings))[0];
  const r = await binding();
  if (!r) throw new Error("Missing binding");
  expect(JSON.stringify(r)).not.toContain("opaque-test-grant");
  const tick = () => deliverT3(d, orgId, agentId, r.generation, crypto.randomUUID());
  const wake = async (body: string) => {
    const message = await postPersonMessage({ db, pubsub }, owner, orgId, channelId, { body });
    const input = {
      orgId,
      agentId,
      hop: 1,
      stretchId: null,
      wakes: [
        {
          messageId: message.id,
          threadRootId: null,
          channelId,
          reason: scope === "personal" ? ("dm" as const) : ("mention" as const),
        },
      ],
    };
    await db.transaction((tx) => recordWakes(tx, input));
    expect(await db.transaction((tx) => recordWakes(tx, input))).toEqual([]);
    return message;
  };
  const replies = () => db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, agentId));
  return { config, binding, tick, wake, calls, flags, other, replies, channelId, agentId, finish };
}
test("T3 requires a secure MCP endpoint", () => {
  for (const url of [
    "http://example.com/mcp",
    "https://user@example.com/mcp",
    "https://example.com/mcp?key=x",
    "https://example.com/",
  ])
    expect(() => t3Origin(url)).toThrow();
});
test("personal DM recovers from offline and lost acknowledgement, waits for approval and returns only the final run", async () => {
  const x = await fixture("personal");
  await expect(x.config({ action: "status" }, x.other.id)).rejects.toThrow();
  await x.wake("Just this message");
  expect((await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, T3_JOB))).length).toBe(1);
  x.flags.offline = true;
  await x.tick();
  expect((await x.binding())?.state).toBe("offline");
  x.flags.offline = false;
  x.flags.lost = true;
  await x.tick();
  expect((await x.binding())?.state).toBe("uncertain");
  await f.db.update(schema.t3Bindings).set({ expires: new Date(0) });
  await x.tick();
  expect(await x.config({ action: "status" })).toMatchObject({ state: "expired" });
  const renewed = await x.config({ action: "connect", url: `${origin}/mcp` });
  await x.finish(new URL(String(renewed.authorize)).searchParams.get("state") ?? "");
  await x.tick();
  expect((await x.binding())?.remoteRun).toBe("original");
  x.flags.waiting = true;
  await x.tick();
  expect(await x.replies()).toHaveLength(0);
  x.flags.waiting = false;
  await x.tick();
  await x.tick();
  const sent = x.calls.filter((c) => c.name === "t3_thread_send");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.args).toMatchObject({
    mode: "queue",
    threadId: "sandbox",
    message: expect.stringMatching(/^\[agentes.chat [\da-f-]+\]\nJust this message$/),
  });
  expect(x.calls.find((c) => c.name === "t3_thread_wait")?.args).toMatchObject({
    runId: "original",
    untilDelegatedWorkSettled: true,
  });
  expect(await x.replies()).toMatchObject([{ channelId: x.channelId, body: answer.text }]);
});
test("workspace serializes mentions, rechecks access and drops disconnected work", async () => {
  const x = await fixture("workspace");
  await expect(x.config({ action: "disconnect" }, x.other.id)).rejects.toThrow();
  const first = await x.wake("@sample first");
  await x.wake("@sample second");
  await Promise.all([x.tick(), x.tick()]);
  expect(x.calls.filter((c) => c.name === "t3_thread_send")).toHaveLength(1);
  expect(x.calls.find((c) => c.name === "t3_thread_send")?.args.environmentId).toBe("linked");
  await x.tick();
  expect(await x.replies()).toMatchObject([{ threadId: first.id, body: answer.text }]);
  await x.tick();
  await f.db.update(schema.t3Bindings).set({ allowedUsers: [] });
  await x.tick();
  expect(await x.replies()).toHaveLength(1);
  await x.wake("@sample denied");
  await x.tick();
  expect(x.calls.filter((c) => c.name === "t3_thread_send")).toHaveLength(2);
  await x.config({ action: "disconnect" });
  await x.tick();
  expect(await x.binding()).toBeUndefined();
});

test("a denied channel or revoked membership prevents dispatch and replies", async () => {
  const x = await fixture("workspace");
  await f.db.update(schema.t3Bindings).set({ allowedChannels: [] });
  await x.wake("@sample not allowed");
  await x.tick();
  expect(x.calls.some((c) => c.name === "t3_thread_send")).toBe(false);
  await f.db.update(schema.t3Bindings).set({ allowedChannels: [x.channelId] });
  await x.wake("@sample before removal");
  await x.tick();
  expect(x.calls.filter((c) => c.name === "t3_thread_send")).toHaveLength(1);
  await f.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, x.channelId), eq(schema.channelMembers.userId, f.owner.id)));
  await x.tick();
  expect(await x.replies()).toHaveLength(0);
});
