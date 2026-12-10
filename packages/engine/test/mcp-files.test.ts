import { afterEach, expect, spyOn, test } from "bun:test";
import { schema } from "@agenteschat/db";
import {
  ARTIFACT_LIMITS,
  addChannelMember,
  CONFIDENTIAL_META_KEY,
  type CustomDeps,
  connectCustomServer,
  connectorGrantValidator,
  createConnectorToolSource,
  createToolGateway,
  fileBytesOf,
  keepServerFiles,
  listArtifacts,
  MAX_RESULT_CHARS,
  type McpCallResult,
  type McpConnect,
  postPersonMessage,
  saveCustomTools,
  setAgentScopes,
} from "../src";
import { McpResponseBusy } from "../src/connectors/mcp-response-budget";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

/** A 100 KB PDF: past what a tool result shows once it is base64. */
const PDF = new Uint8Array(
  Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(100_000, 0x41), Buffer.from("%%EOF")]),
);
const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** A connected server whose one tool answers `answer`, with an agent granted it and a run to call it from. */
async function world(
  answer: McpCallResult,
  options: { personal?: boolean; vouched?: boolean; access?: "read" | "write" } = {},
) {
  f = await setup();
  const fx = f;
  const teammate = options.personal ? await addMember(fx.db, fx.org.id, "member", "teammate") : null;
  if (teammate) await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { userId: teammate.id });
  let toolSessionOpen = false;
  let responseFailure: Error | undefined;
  const storageDuringTool: boolean[] = [];
  const connect: McpConnect = async () => ({
    listTools: async () => [{ name: "get_attachment", inputSchema: { type: "object" }, readOnlyHint: true }],
    callTool: async () => {
      toolSessionOpen = true;
      if (responseFailure) throw responseFailure;
      return answer;
    },
    close: async () => {
      toolSessionOpen = false;
    },
  });
  const deps: CustomDeps & { artifacts: typeof fx.artifactDeps; callerIdentity?: ReadonlyMap<string, string> } = {
    db: fx.db,
    keyWrappers: [fx.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    http: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    connect,
    artifacts: {
      ...fx.artifactDeps,
      blobs: {
        ...fx.artifactDeps.blobs,
        forOrg: (orgId) => {
          storageDuringTool.push(toolSessionOpen);
          return fx.artifactDeps.blobs.forOrg(orgId);
        },
      },
    },
    ...(options.vouched ? { callerIdentity: new Map([["mail.example.com", "test-caller-key"]]) } : {}),
  };
  const started = await connectCustomServer(deps, fx.owner.id, fx.org.id, {
    serverUrl: "https://mail.example.com/mcp",
    personal: options.personal,
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  const { server } = started;
  await saveCustomTools(deps, fx.owner.id, fx.org.id, server.id, {
    label: server.label,
    tools: [{ name: "get_attachment", access: options.access ?? "read", label: "Get attachment" }],
  });
  await setAgentScopes(
    fx.db,
    fx.owner.id,
    fx.org.id,
    fx.agent.id,
    [{ connectionId: server.id, scope: `custom:${server.id}:${options.access ?? "read"}` }],
    connectorGrantValidator,
  );
  async function newRun(body: string, thinksWith: string) {
    const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body,
    });
    const [run] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        brain: "model",
        hop: 1,
      })
      .returning();
    if (!run) throw new Error("expected a run");
    return {
      db: fx.db,
      orgId: fx.org.id,
      agentId: fx.agent.id,
      runId: run.id,
      channelId: fx.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      thinksWith,
    };
  }
  const ctx = await newRun("Get the attachment", "model:anthropic");
  const gateway = createToolGateway({ sources: [createConnectorToolSource(deps)] });
  const [tool] = await gateway.list(ctx);
  if (!tool) throw new Error("expected the attachment tool");
  const name = tool.name;
  async function call(toolUseId: string, expectError = false) {
    const called = await gateway.invoke(ctx, { toolUseId, name, input: {} });
    if (called.type !== "result") throw new Error(`expected a result, got ${called.type}`);
    expect(called.output.isError).toBe(expectError);
    return called.output;
  }
  const actorOf = (runId: string) =>
    ({ type: "agent", agentId: fx.agent.id, channelId: fx.general.id, runId }) as const;
  const actor = actorOf(ctx.runId);
  const fileOf = (id: string) => fileBytesOf(fx.artifactDeps, actor, fx.org.id, id);
  const listFiles = () => listArtifacts(fx.db, actor, fx.org.id, { kind: "file" });
  const listElsewhere = async () => {
    const other = await newRun("What files are in Drive?", "model:openai");
    return listArtifacts(fx.db, actorOf(other.runId), fx.org.id, { kind: "file" });
  };
  return {
    content: (await call("t1")).content,
    ctx,
    call,
    fileOf,
    listFiles,
    listElsewhere,
    teammate,
    storageDuringTool,
    failNext: (error: Error) => {
      responseFailure = error;
    },
  };
}

const savedId = (content: string) => /file ([0-9a-f-]{36})/.exec(content)?.[1] ?? "";

test("a Gmail attachment body ({ size, data }) is kept whole in the Drive, not cut at the result's cap", async () => {
  // The answer of the Gmail API's users.messages.attachments.get, as a gateway hands it on: 136 KB of base64url.
  const body = JSON.stringify({ size: PDF.byteLength, data: base64url(PDF) });
  expect(body.length).toBeGreaterThan(MAX_RESULT_CHARS);
  const { content, fileOf, listElsewhere, storageDuringTool } = await world({
    content: body,
    isError: false,
    meta: { [CONFIDENTIAL_META_KEY]: true },
  });
  expect(content.length).toBeLessThan(1_000);
  expect(content).not.toContain(base64url(PDF).slice(0, 40));
  expect(storageDuringTool).toEqual([true]);
  const file = await fileOf(savedId(content));
  expect(file.name).toBe("attachment.pdf");
  expect(file.contentType).toBe("application/pdf");
  expect(Buffer.from(file.bytes).equals(Buffer.from(PDF))).toBe(true);
  // A team server outside the allowlist cannot change the run's visibility with that flag.
  expect((await listElsewhere()).map((item) => item.id)).toEqual([savedId(content)]);
});

test("an embedded resource sent as bytes is kept in the Drive under its own name", async () => {
  const { content, fileOf } = await world({
    content: "Attachment of message 18c",
    isError: false,
    files: [{ name: "faktura-1042.pdf", contentType: "application/pdf", base64: base64url(PDF) }],
  });
  expect(content).toContain('Attachment of message 18c\n{"file":"faktura-1042.pdf","savedAs":"file ');
  const file = await fileOf(savedId(content));
  expect(file.name).toBe("faktura-1042.pdf");
  expect(Buffer.from(file.bytes).equals(Buffer.from(PDF))).toBe(true);
});

test("an answer with no file in it reaches the agent as the server sent it", async () => {
  // Base64-looking words with no size or name beside them are no file.
  const plain = JSON.stringify({ id: "18c", data: "hello", size: 99, threads: [{ snippet: "Faktura" }] });
  const { content } = await world({ content: plain, isError: false });
  expect(content).toContain(plain);
});

test("short sized attachments keep their bytes and leave non-file records intact", async () => {
  const bytes = Buffer.from([0x01, 0x02, 0x03]);
  const other = { name: "partial.pdf", size: 400, data: "A".repeat(256) };
  const { content, fileOf } = await world({
    content: JSON.stringify({ other, attachment: { size: bytes.length, data: base64url(bytes) } }),
    isError: false,
  });
  expect(content).toContain(JSON.stringify(other));
  const file = await fileOf(savedId(content));
  expect(Buffer.from(file.bytes)).toEqual(bytes);
});

test("a long result still carries the embedded file and reports invalid bytes", async () => {
  const { content, fileOf } = await world({
    content: "x".repeat(MAX_RESULT_CHARS),
    isError: false,
    files: [
      { name: "broken.pdf", base64: "invalid!" },
      { name: "invoice.pdf", contentType: "application/pdf", base64: base64url(PDF) },
    ],
  });
  expect(content).toContain("The server sent invalid file bytes.");
  const file = await fileOf(savedId(content));
  expect(Buffer.from(file.bytes)).toEqual(Buffer.from(PDF));
});

test("a confidential result and the next unmarked result in its thread create no channel Drive files", async () => {
  const answer: McpCallResult = {
    content: "An attachment for this thread",
    isError: false,
    meta: { [CONFIDENTIAL_META_KEY]: true },
    files: [{ name: "report.pdf", base64: base64url(PDF) }],
  };
  const { content, call, listElsewhere } = await world(answer, { vouched: true });
  expect(await listElsewhere()).toEqual([]);
  expect(content).toContain("confidential result");
  delete answer.meta;
  answer.content = JSON.stringify({ size: PDF.byteLength, data: base64url(PDF) });
  delete answer.files;
  const next = await call("t2");
  expect(await listElsewhere()).toEqual([]);
  expect(next.content).toContain("confidential thread");
  expect(savedId(next.content)).toBe("");
});

test("a personal connector works for its owner in a shared channel without adding Drive files", async () => {
  const { content, ctx, listFiles, listElsewhere, teammate } = await world(
    {
      content: JSON.stringify({ attachment: { size: PDF.byteLength, data: base64url(PDF) } }),
      isError: false,
    },
    { personal: true },
  );
  if (!teammate) throw new Error("expected the channel's other member");
  expect(await listArtifacts(ctx.db, { type: "person", userId: teammate.id }, ctx.orgId, { kind: "file" })).toEqual([]);
  expect(await listElsewhere()).toEqual([]);
  expect(await listFiles()).toEqual([]);
  expect(content).toContain("personal connection");
  expect(content).not.toContain(base64url(PDF).slice(0, 40));
});

test("both saved IDs are before the gateway cap and inline file metadata survives", async () => {
  const payload = { filename: "inline.pdf", size: PDF.byteLength, contentId: "cid-42", data: base64url(PDF) };
  const { content, ctx } = await world({
    content: JSON.stringify({ introduction: "x".repeat(MAX_RESULT_CHARS), attachment: payload }),
    isError: false,
    files: [{ name: "embedded.pdf", base64: base64url(PDF) }],
  });
  const heading = content.split("\n").find((line) => line.startsWith("Saved Drive files")) ?? "";
  expect(heading.match(/file [0-9a-f-]{36}/g)).toHaveLength(2);
  expect(content).toContain("[truncated]");
  // A short result still exposes metadata in its original attachment record.
  const inline = await keepServerFiles(
    undefined,
    ctx,
    {
      content: JSON.stringify({ attachment: payload }),
      isError: false,
    },
    "Mail",
  );
  expect(JSON.parse(inline.content).attachment).toMatchObject({
    filename: "inline.pdf",
    size: PDF.byteLength,
    contentId: "cid-42",
    data: { file: "inline.pdf" },
  });
});

test("inline and embedded files share one attachment count limit", async () => {
  const inline = { size: PDF.byteLength, data: base64url(PDF) };
  const { content, listFiles } = await world({
    content: JSON.stringify({ attachment: inline }),
    files: Array.from({ length: 10 }, (_, i) => ({ name: `file-${i}.pdf`, base64: inline.data })),
    isError: false,
  });
  expect(content).toContain("too many attachments");
  expect(await listFiles()).toHaveLength(10);
});

test("accepted attachments share a decoded byte budget across the whole result", async () => {
  const { ctx } = await world({ content: "", isError: false });
  const result = await keepServerFiles(
    undefined,
    ctx,
    {
      content: JSON.stringify({ size: 3, data: "AQID" }),
      files: [{ name: "large.pdf", base64: Buffer.alloc(ARTIFACT_LIMITS.fileBytes).toString("base64") }],
      isError: false,
    },
    "Mail",
  );
  expect(result.content).toContain("total attachment byte limit");
});

test("MCP attachment title and stored name share the sanitized value", async () => {
  const { content, fileOf, listFiles } = await world({
    content: "",
    files: [{ name: "folder/in\0vo\ud800ice.pdf", base64: base64url(PDF) }],
    isError: false,
  });
  const file = await fileOf(savedId(content));
  expect(file.name).toBe("invoice.pdf");
  expect((await listFiles()).map((item) => item.title)).toEqual(["invoice.pdf"]);
});

test("a short UTF-8 text attachment is inlined without creating a Drive file", async () => {
  const { content, listFiles } = await world({
    content: "",
    files: [{ name: "note.txt", base64: Buffer.from("Factura pagada ✓").toString("base64") }],
    isError: false,
  });
  expect(content).toContain('"text":"Factura pagada ✓"');
  expect(await listFiles()).toEqual([]);
});

test("the gateway keeps whole inlined text or a Drive ID across attachment formats", async () => {
  // JSON escapes the line breaks, so the raw text lengths all fit, but their serialized previews do not.
  const text = (label: string) => `${"x".repeat(6_000)}${"\n".repeat(6_000)}end-${label}`;
  const files = ["first", "second", "third"].map((label, i) => ({
    name: `attachment-${i}.txt`,
    base64: Buffer.from(text(label)).toString("base64"),
  }));
  const { content, fileOf, listFiles } = await world({
    content: JSON.stringify({ description: "long ".repeat(MAX_RESULT_CHARS), attachment: files[0] }),
    files: files.slice(1),
    isError: false,
  });
  expect(content).toContain("end-first");
  expect(content).toContain("end-second");
  expect(await listFiles()).toHaveLength(1);
  const overflow = await fileOf(savedId(content));
  expect(overflow.name).toBe("attachment-2.txt");
  expect(new TextDecoder().decode(overflow.bytes)).toBe(text("third"));
});

test("a private connector reports the individual overflow without writing to Drive", async () => {
  const files = ["one", "two", "three"].map((name) => ({
    name: `${name}.txt`,
    base64: Buffer.from(`${"x".repeat(20_000)}end-${name}`).toString("base64"),
  }));
  const { content, listFiles } = await world(
    { content: "x".repeat(MAX_RESULT_CHARS), files, isError: false },
    { personal: true },
  );
  expect(content).toContain("end-one");
  expect(content).toContain("end-two");
  expect(content).toContain(`{"file":"three.txt","error":"Attachments from this personal connection`);
  expect(await listFiles()).toEqual([]);
});

test("a direct MCP read keeps the retryable response queue error in the tool result", async () => {
  const { call, failNext } = await world({ content: "ready", isError: false });
  failNext(new McpResponseBusy());
  const output = await call("timeout", true);
  expect(output.data).toMatchObject({ code: "mcp.response_busy", retryable: true });
  expect(output.content).toContain("Try again.");
});

test("a direct MCP write with a missing response reports its uncertain outcome", async () => {
  const { call, failNext } = await world({ content: "ready", isError: false }, { access: "write" });
  failNext(new McpResponseBusy());
  const output = await call("timeout", true);
  expect(output.data).toMatchObject({ code: "mcp.response_busy", retryable: false, outcomeUncertain: true });
  expect(output.content).toContain("The action may already have run. Verify its outcome before retrying.");
});

test("cancelling a Drive write stops the attachment batch before another file is decoded", async () => {
  const { ctx, listFiles } = await world({ content: "", isError: false });
  if (!f) throw new Error("expected a fixture");
  const deps = f.artifactDeps;
  const target = await deps.blobs.forOrg(ctx.orgId);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const store = {
    ...target.store,
    async put(_key: string, _body: Uint8Array, { signal }: { signal?: AbortSignal }) {
      if (!signal) throw new Error("expected an abortable write");
      puts++;
      started.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  let puts = 0;
  const second = Buffer.from("%PDF-1.7 child").toString("base64");
  const decode = spyOn(Buffer, "from");
  try {
    const work = keepServerFiles(
      { ...deps, blobs: { ...deps.blobs, forOrg: async () => ({ ...target, store }) } },
      { ...ctx, signal: controller.signal },
      {
        content: "",
        isError: false,
        files: [
          { name: "first.pdf", base64: base64url(PDF) },
          { name: "second.pdf", base64: second },
        ],
      },
      "Mail",
    ).catch((error: unknown) => error);
    await started.promise;
    const reason = new Error("run cancelled");
    controller.abort(reason);
    expect(await work).toBe(reason);
    expect(puts).toBe(1);
    expect(decode.mock.calls.some(([input]) => input === second)).toBe(false);
    expect(await listFiles()).toEqual([]);
  } finally {
    controller.abort();
    decode.mockRestore();
  }
});
