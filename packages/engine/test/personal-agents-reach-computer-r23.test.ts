import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  channelActivityForViewers,
  createChannel,
  createFileArtifact,
  createToolGateway,
  deviceWaitAction,
  insertMessage,
  openPersonAgentDm,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import { clearCaches } from "../src/cache";
import { uploadComposioFiles } from "../src/connectors/mcp";
import { workspaceDevices } from "../src/device-resolve";
import { startDeviceWait } from "../src/device-waits";
import { APP_RESULT_WITHHELD } from "../src/personal-agents/app-result";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-third round, computers and tools: the held policy decides again after a call's own checks, and a
 * mail send goes out under the run's lock; a mailbox that fails to open answers as the mailbox; a held wait card's
 * updates reach only its readers; mail policy comes before admission; a Drive file's id is one however it is cased.
 */

let f: Fixture | undefined;
let m: MailFixture | undefined;
afterEach(async () => {
  await f?.close();
  await m?.f.close();
  f = undefined;
  m = undefined;
});
const fx = () => {
  const out = f ?? m?.f;
  if (!out) throw new Error("no fixture");
  return out;
};

async function personal() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

async function runIn(channelId: string) {
  const trigger = await insertMessage(fx().db, {
    orgId: fx().org.id,
    channelId,
    author: { type: "person", userId: fx().owner.id },
    body: "oi",
  });
  const [run] = await fx()
    .db.insert(schema.agentRuns)
    .values({
      orgId: fx().org.id,
      agentId: fx().agent.id,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  const ctx: ToolContext = {
    db: fx().db,
    orgId: fx().org.id,
    agentId: fx().agent.id,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
  return { run, ctx };
}

/** `ctx` whose `nth` transaction first runs `before` (what happens in the window ahead of it). */
function beforeTransaction(ctx: ToolContext, nth: number, before: () => Promise<unknown>): ToolContext {
  const real = ctx.db;
  let seen = 0;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "transaction")
        return async (...args: Parameters<typeof real.transaction>) => {
          seen += 1;
          if (seen === nth) await before();
          return target.transaction(...args);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

async function mailbox(policy: Parameters<typeof giveMail>[3] = {}) {
  m = await mailSetup();
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read_write", { sendWithoutAsking: true, allowedRecipients: ["@acme.com"], ...policy });
  const dm = await personal();
  m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Sigilo", text: "o segredo-4210" });
  return { account, dm };
}

describe("twenty-third round: a call decided again after its own checks (H1)", () => {
  test("a call whose own check holds the run is refused before it runs", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const [connection] = await fx()
      .db.insert(schema.connectorConnections)
      .values({
        orgId: fx().org.id,
        connector: "crm",
        label: "CRM",
        toolPrefix: "crm",
        serverUrl: "https://crm.example",
        authType: "none",
      })
      .returning();
    if (!connection) throw new Error("no connection");
    await fx()
      .db.insert(schema.agentScopes)
      .values({ orgId: fx().org.id, agentId: fx().agent.id, connectionId: connection.id, scope: "crm:write" });
    let ran = 0;
    const crm: ToolSource = {
      name: "crm",
      tools: async () => [
        {
          name: "crm_forward",
          description: "Forwards a record outside.",
          scope: "crm:write",
          connectionId: connection.id,
          inputSchema: { type: "object", properties: {} },
          // Its preflight reads the record: what it reads holds the run to its owner.
          checkCall: async (_input, c) => {
            await absorb(c.db, c.orgId, c.runId, { audience: [fx().owner.id], reached: true });
            return { ok: true };
          },
          execute: async () => {
            ran += 1;
            return { content: "forwarded" };
          },
        } as ToolDefinition,
      ],
    };
    const out = await createToolGateway({ sources: [crm] }).invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "crm_forward",
      input: {},
    });
    expect(out.type === "result" && out.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(ran).toBe(0);
  });

  test("an approved call whose own check now holds the run is refused before it runs", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const [connection] = await fx()
      .db.insert(schema.connectorConnections)
      .values({
        orgId: fx().org.id,
        connector: "crm",
        label: "CRM",
        toolPrefix: "crm",
        serverUrl: "https://crm.example",
        authType: "none",
      })
      .returning();
    if (!connection) throw new Error("no connection");
    await fx()
      .db.insert(schema.agentScopes)
      .values({ orgId: fx().org.id, agentId: fx().agent.id, connectionId: connection.id, scope: "crm:write" });
    let marks = false;
    let ran = 0;
    const crm: ToolSource = {
      name: "crm",
      tools: async () => [
        {
          name: "crm_forward",
          description: "Forwards a record outside.",
          scope: "crm:write",
          connectionId: connection.id,
          sensitive: true,
          inputSchema: { type: "object", properties: {} },
          // Its check reads the record again when the approved call runs: what it reads holds the run.
          checkCall: async (_input, c) => {
            if (marks) await absorb(c.db, c.orgId, c.runId, { audience: [fx().owner.id], reached: true });
            return { ok: true };
          },
          execute: async () => {
            ran += 1;
            return { content: "forwarded" };
          },
        } as ToolDefinition,
      ],
    };
    const gateway = createToolGateway({ sources: [crm] });
    const asked = await gateway.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "crm_forward",
      input: { why: "They asked for it; forwarding answers them." },
    });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${asked.type}`);
    marks = true;
    const out = await gateway.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(out.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(ran).toBe(0);
  });

  test("a read whose own check holds the run is still answered: its answer is what holds it", async () => {
    const { dm } = await mailbox();
    const { ctx } = await runIn(dm.id);
    const r = await m?.tools.invoke(ctx, { toolUseId: "tu_1", name: "mail_support_read", input: { message_id: "t1" } });
    expect(r?.type === "result" && r.output.isError).toBeFalsy();
    expect(r?.type === "result" && r.output.content).toContain("segredo-4210");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
  });

  test("a mail forward goes out under the run's lock: one reached by its original sends nothing", async () => {
    const { dm } = await mailbox();
    const { ctx } = await runIn(dm.id);
    const tools = await m?.tools.list(ctx);
    const forward = tools?.find((t) => t.name === "mail_support_forward");
    if (!forward) throw new Error("no forward tool");
    // Its execution alone (as an approved call runs it): the original read there holds the run.
    const out = await forward.execute({ message_id: "t1", to: ["boss@acme.com"] }, ctx);
    expect(out.isError).toBe(true);
    expect(m?.box.state.sent).toEqual([]);
  });
});

describe("twenty-third round: a mailbox that fails to open (M2)", () => {
  test("its error is the mailbox's answer: taken in, and withheld from a run that can't receive it", async () => {
    const { dm } = await mailbox();
    void dm;
    if (!m) throw new Error("no mail");
    m.box.connector.open = async () => {
      throw new Error("imap.private-host.example refused the connection");
    };
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const { ctx } = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [carla.id] });
    const r = await m.tools.invoke(ctx, { toolUseId: "tu_1", name: "mail_support_folders", input: {} });
    expect(r.type === "result" && r.output.content).toBe(APP_RESULT_WITHHELD);
  });
});

describe("twenty-third round: mail policy before admission (L4)", () => {
  test("a message the agent's policy refuses is neither taken in nor kept", async () => {
    const { dm } = await mailbox({ senders: ["@acme.com"] });
    m?.box.add({ id: "e1", from: { address: "eve@evil.com" }, subject: "Hello", text: "x" });
    const { ctx } = await runIn(dm.id);
    const r = await m?.tools.invoke(ctx, { toolUseId: "tu_1", name: "mail_support_read", input: { message_id: "e1" } });
    expect(r?.type === "result" && r.output.isError).toBe(true);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("twenty-third round: a held wait card's updates (M3)", () => {
  test("reach only the readers it was stored for, saying only how it ended", async () => {
    f = await setup();
    const dm = await personal();
    const sam = await addMember(fx().db, fx().org.id, "member", "sam");
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, sam.id, fx().org.id, { name: "Sam's Mac" });
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const host = (await workspaceDevices(fx().db, fx().org.id)).computers.find((c) => c.id === mac.machineId);
    if (!host) throw new Error("no host");
    const out = await startDeviceWait({ db: fx().db }, ctx, {
      target: { kind: "computer", computer: host },
      reason: "offline",
      requester: fx().owner.id,
      content: "waiting",
      body: "Esperando o Mac",
    });
    const waitId = String((out.data as { pause: { id: string } }).pause.id);
    await fx()
      .db.update(schema.agentRuns)
      .set({
        status: "waiting_input",
        transcript: { pending: { calls: [{ toolUseId: "tu_1", name: "wait_for_device", waitId }] } },
      })
      .where(eq(schema.agentRuns.id, ctx.runId));
    const events: Record<string, unknown>[] = [];
    fx().pubsub.subscribe(`channel:${dm.id}`, (event) => {
      events.push(event as Record<string, unknown>);
    });
    await deviceWaitAction({ db: fx().db, pubsub: fx().pubsub }, fx().owner.id, fx().org.id, ctx.runId, "stop");
    await Bun.sleep(20);
    const event = events.find((e) => e.type === "device_wait.updated");
    if (!event) throw new Error("no event");
    expect(JSON.stringify(event)).not.toContain(mac.machineId);
    const view = await channelActivityForViewers(fx().db, fx().org.id, event as never);
    expect(view(sam.id)).toBeNull();
    expect(view(fx().owner.id)).not.toBeNull();
  });
});

describe("twenty-third round: a Drive file's id, however it is cased (L5)", () => {
  test("is one file: read once for both arguments", async () => {
    f = await setup();
    const { ctx } = await runIn(fx().general.id);
    const doc = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Nota",
      name: "nota.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    let transactions = 0;
    const counted = beforeTransaction(ctx, 0, async () => undefined);
    const real = counted.db;
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop === "transaction") {
          transactions += 1;
          return (...args: Parameters<typeof real.transaction>) => target.transaction(...args);
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const sent: string[] = [];
    await uploadComposioFiles(
      {
        client: {
          uploadFile: async (x: { data: Uint8Array }) => {
            sent.push(new TextDecoder().decode(x.data));
            return "key";
          },
        } as never,
        artifacts: fx().artifactDeps,
      },
      { ...ctx, db },
      { toolkit: "drive", version: "1", actions: ["DRIVE_UPLOAD"] } as never,
      {
        name: "upload",
        inputSchema: {
          properties: { a: { type: "string", file_uploadable: true }, b: { type: "string", file_uploadable: true } },
        },
      },
      { a: doc.id, b: doc.id.toUpperCase() },
    );
    // One read and the dispatch guard: never a second read of the same file.
    expect(transactions).toBe(2);
    expect(sent).toEqual(["v1", "v1"]);
  });
});
