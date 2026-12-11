import { afterEach, describe, expect, test } from "bun:test";
import type { SpeechEngine } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  addFileVersion,
  createChannel,
  createFileArtifact,
  deviceWaitAction,
  insertMessage,
  openPersonAgentDm,
  type ToolContext,
} from "../src";
import { clearCaches } from "../src/cache";
import { uploadComposioFiles } from "../src/connectors/mcp";
import { workspaceDevices } from "../src/device-resolve";
import { startDeviceWait } from "../src/device-waits";
import { ownCardMeta } from "../src/personal-agents/held-text";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { PrivateAudioError, speechEnginesFor } from "../src/personal-agents/speech";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-second round, computers and tools: every mailbox answer holds the run to the mailbox's owner
 * before it is used; each request to an outside speech engine is decided at its dispatch; a Drive file named twice in
 * one upload is read once; a device wait's card is found by its own id, held only for a reached run.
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

describe("twenty-second round: a mailbox's answer (H1)", () => {
  test("reading the owner's mail in a shared channel holds the run to them: quoting it there is refused", async () => {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read");
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    m.box.add({ id: "m1", from: { address: "bob@acme.com" }, subject: "Salário", text: "o salário-4210" });
    const { ctx } = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
    const r = await m.tools.invoke(ctx, {
      toolUseId: "tu_1",
      name: "mail_support_read",
      input: { message_id: "m1" },
    });
    expect(r.type).toBe("result");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
    await expect(
      insertMessage(fx().db, {
        orgId: fx().org.id,
        channelId: notes.id,
        author: { type: "agent", agentId: ctx.agentId, runId: ctx.runId, hop: 1 },
        body: "o salário-4210",
      }),
    ).rejects.toThrow();
  });
});

describe("twenty-second round: every mailbox answer, before it is used (H1)", () => {
  async function sharedMail() {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read_write", { allowedRecipients: ["@acme.com"] });
    await personal();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Demissão sigilosa", text: "o segredo-4210" });
    const shared = async () => {
      const { ctx } = await runIn(notes.id);
      await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
      return ctx;
    };
    return { shared };
  }

  test("a reply's card shows the original only once the run took the mailbox's answer in", async () => {
    const { shared } = await sharedMail();
    const ctx = await shared();
    const reply = await m?.tools.invoke(ctx, {
      toolUseId: "tu_r",
      name: "mail_support_reply",
      input: { message_id: "t1", body: "ok", why: "It answers the customer's question; sending closes it." },
    });
    // Twenty-third round: refused before any card. Thirty-first round (R5): outside its owner's DM it is refused before
    // it reads the original, so nothing of it reached the run.
    expect(reply?.type).toBe("result");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });

  test("a message another run read moments ago is the mailbox owner's too", async () => {
    const { shared } = await sharedMail();
    const first = await shared();
    await m?.tools.invoke(first, { toolUseId: "tu_1", name: "mail_support_read", input: { message_id: "t1" } });
    const second = await shared();
    await m?.tools.invoke(second, { toolUseId: "tu_2", name: "mail_support_read", input: { message_id: "t1" } });
    expect(await heldReached(fx().db, fx().org.id, second.runId)).toEqual([fx().owner.id]);
  });
});

describe("twenty-second round: speech decided at each dispatch (M2)", () => {
  test("an outside engine picked while the audio was workspace's sends nothing once the run reached something", async () => {
    f = await setup();
    const dm = await personal();
    const { ctx } = await runIn(dm.id);
    const heard: string[] = [];
    const cloud: SpeechEngine = {
      id: "groq",
      model: "whisper",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      async file() {
        heard.push("cloud");
        return { text: "oi" };
      },
    };
    const { engines } = await speechEnginesFor(fx().db, [cloud], { orgId: fx().org.id, runId: ctx.runId });
    expect(engines).toHaveLength(1);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const out = await engines[0]
      ?.file({ audio: new Uint8Array([1]), contentType: "audio/mpeg", language: null, terms: [] } as never)
      .catch((e: unknown) => e);
    expect(out).toBeInstanceOf(PrivateAudioError);
    expect(heard).toEqual([]);
  });
});

describe("twenty-second round: a Drive file named twice in one upload (M3)", () => {
  test("is read once: the version checked is the one whose bytes go, for both", async () => {
    f = await setup();
    const { ctx } = await runIn(fx().general.id);
    const doc = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Nota",
      name: "nota.txt",
      bytes: new TextEncoder().encode("v1"),
    });
    const sent: string[] = [];
    // A new version lands between two reads of it.
    const changed = beforeTransaction(ctx, 2, () =>
      addFileVersion(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, doc.id, {
        name: "nota.txt",
        bytes: new TextEncoder().encode("v2"),
      }),
    );
    const out = await uploadComposioFiles(
      {
        client: {
          uploadFile: async (x: { data: Uint8Array }) => {
            sent.push(new TextDecoder().decode(x.data));
            return "key";
          },
        } as never,
        artifacts: fx().artifactDeps,
      },
      changed,
      { toolkit: "drive", version: "1", actions: ["DRIVE_UPLOAD"] } as never,
      {
        name: "upload",
        inputSchema: {
          properties: {
            a: { type: "string", file_uploadable: true },
            b: { type: "string", file_uploadable: true },
          },
        },
      },
      { a: doc.id, b: doc.id },
    );
    // One snapshot for both, checked as it was read: a version written since refuses the upload, never mixes them.
    expect(new Set(sent).size <= 1).toBe(true);
    if (typeof out !== "string") expect(sent).toEqual(["v1", "v1"]);
  });
});

describe("twenty-second round: a device wait's card (M4)", () => {
  test("a reached run's held card is found by its own id and completes", async () => {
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
    const [card] = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id))).filter(
      (row) => row.authorType === "agent",
    );
    if (!card) throw new Error("no card");
    expect(card.audience).toEqual([fx().owner.id]);
    // Its row keeps only the card's allowlisted state (thirty-fifth round), never the device's words.
    expect(JSON.stringify(card.meta)).not.toContain("Sam's Mac");
    await deviceWaitAction({ db: fx().db }, fx().owner.id, fx().org.id, ctx.runId, "stop");
    expect((await ownCardMeta(fx().db, fx().org.id, card.id, "deviceWait")) as { state?: string }).toMatchObject({
      state: "stopped",
    });
  });
});

describe("forty-third round: a device wait's card carries its run's reach (core L1, R19)", () => {
  test("a later run reading a reached run's card, its note included, is reached", async () => {
    f = await setup();
    const dm = await personal();
    const sam = await addMember(fx().db, fx().org.id, "member", "sam");
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, sam.id, fx().org.id, { name: "Sam's Mac" });
    const { ctx } = await runIn(dm.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const host = (await workspaceDevices(fx().db, fx().org.id)).computers.find((c) => c.id === mac.machineId);
    if (!host) throw new Error("no host");
    await startDeviceWait({ db: fx().db }, ctx, {
      target: { kind: "computer", computer: host },
      reason: "offline",
      requester: fx().owner.id,
      content: "waiting",
      body: "Esperando o Mac",
      note: "SECRETNOTE-43: o relatório do cliente",
    });
    const cards = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id))).filter(
      (m) => m.authorType === "agent",
    );
    expect(cards).toHaveLength(1);
    const { ctx: later } = await runIn(dm.id);
    const { ensurePersonalAudience, heldReached } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: later.runId, agentId: fx().agent.id });
    const { readAsRun } = await import("../src/personal-agents/admit");
    await readAsRun(fx().db, fx().org.id, later.runId, cards);
    expect(await heldReached(fx().db, fx().org.id, later.runId)).not.toBeNull();
  });
});
