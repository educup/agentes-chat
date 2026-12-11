import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import {
  addChannelMember,
  createChannel,
  createFileArtifact,
  insertMessage,
  openPersonAgentDm,
  type ToolContext,
} from "../src";
import { closePoll, createBlockToolSource, getChoices, START_POLL_TOOL } from "../src/blocks";
import { expireBrowserHandoffs } from "../src/browser/handoff";
import { clearCaches } from "../src/cache";
import { workspaceDevices } from "../src/device-resolve";
import { deviceWaitAction, startDeviceWait } from "../src/device-waits";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import { heldMetaOf } from "../src/personal-agents/held-text";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, thirty-fifth round, computers and mail (R16): a held card's state changes through one writer after
 * someone joined, atomic with what it records, and its live events go only to the readers it was checked for; a held
 * poll's result reaches its agent; a held choice's written answer shows to its readers; a Gmail reply and a day's limit
 * are decided before the original is read (R15); an expiry that fails is reported.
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
  return ctx;
}

/** A personal agent's run in `#notas`, only its owner there, that reached something private: held to them. */
async function heldRunInNotes() {
  f = await setup();
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
  const ctx = await runIn(notes.id);
  await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
  const join = async () => {
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    return carla;
  };
  return { notes, ctx, join };
}

/** A file the held run wrote: held to its audience. */
async function heldFile(ctx: ToolContext, content = "x") {
  const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
    title: "Sorteio",
    name: "sorteio.txt",
    bytes: new TextEncoder().encode(content),
  });
  await fx()
    .db.update(schema.artifactVersions)
    .set({ runId: ctx.runId })
    .where(eq(schema.artifactVersions.artifactId, file.id));
  return file;
}

describe("thirty-fifth round: one live projection for held cards (R16)", () => {
  test("a held block's state (a draw's result) goes only to its readers, never to who joined since (finding 1)", async () => {
    const { notes, ctx, join } = await heldRunInNotes();
    const file = await heldFile(ctx);
    const carla = await join();
    const project = await channelActivityForViewers(fx().db, fx().org.id, {
      type: "block.state",
      channelId: notes.id,
      block: { id: file.id, version: 1, state: { drawn: "Ana-4210" }, changes: {}, rev: 1 },
    } as never);
    expect(project(carla.id)).toBeNull();
    expect(project(fx().owner.id)).not.toBeNull();
  });

  test("a held hand-over card's update goes to its readers, a take-over's to its run's (finding 3)", async () => {
    const { notes, ctx, join } = await heldRunInNotes();
    const card = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "agent", agentId: fx().agent.id, runId: ctx.runId, hop: 1 },
      body: "Entre com o código 4210",
    });
    const carla = await join();
    for (const handoff of [
      { id: card.id, kind: "ask", runId: ctx.runId, status: "done" },
      { id: crypto.randomUUID(), kind: "takeover", runId: ctx.runId, status: "done" },
    ]) {
      const project = await channelActivityForViewers(fx().db, fx().org.id, {
        type: "browser.handoff.updated",
        channelId: notes.id,
        threadId: null,
        handoff,
      } as never);
      expect(project(carla.id)).toBeNull();
      expect(project(fx().owner.id)).not.toBeNull();
    }
  });
});

describe("thirty-fifth round: a device wait's card after someone joined (finding 2, R16)", () => {
  test("Try now resumes the run and the card says so, in one write", async () => {
    const { notes, ctx, join } = await heldRunInNotes();
    const sam = await addMember(fx().db, fx().org.id, "member", "sam");
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, sam.id, fx().org.id, { name: "Sam's Mac" });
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
    const [card] = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, notes.id))).filter(
      (row) => row.authorType === "agent",
    );
    if (!card) throw new Error("no card");
    await join();
    const done = await deviceWaitAction({ db: fx().db }, fx().owner.id, fx().org.id, ctx.runId, "retry");
    expect(done.resumed).toBe(true);
    const held = (await heldMetaOf(fx().db, fx().org.id, card.id))?.deviceWait as { state?: string; note?: unknown };
    expect(held?.state).toBe("retried");
  });
});

describe("thirty-fifth round: a held poll's result (finding 4)", () => {
  test("is read through the run that asked and reaches its agent", async () => {
    const { notes, ctx } = await heldRunInNotes();
    const source = createBlockToolSource(fx().artifactDeps);
    const tool = (await source.tools(ctx)).find((t) => t.name === START_POLL_TOOL);
    if (!tool) throw new Error("no poll tool");
    const started = await tool.execute({ question: "Qual data?", options: ["Terça", "Sexta"] }, ctx);
    const id = (started.data?.artifact as { id?: string } | undefined)?.id ?? String(started.data?.artifactId ?? "");
    const [poll] = await fx().db.select().from(schema.polls).where(eq(schema.polls.runId, ctx.runId));
    const pollId = poll?.artifactId ?? id;
    const closed = await closePoll(fx().artifactDeps, fx().org.id, pollId);
    expect(closed?.closedAt).not.toBeNull();
    const notices = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, notes.id))).map(
      (row) => row.meta as { notice?: { kind?: string } },
    );
    const delivered = notices.some((meta) => meta.notice?.kind === "poll_result");
    const [after] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    expect(delivered || JSON.stringify(after?.transcript ?? {}).includes("poll_result")).toBe(true);
  });
});

describe("thirty-fifth round: a held choice's written answer (finding 5)", () => {
  test("shows to the readers it was checked for", async () => {
    const { notes, ctx } = await heldRunInNotes();
    const file = await heldFile(
      ctx,
      JSON.stringify({ questions: [{ question: "Quando?", options: ["Terça", "Sexta"] }] }),
    );
    await fx().db.execute(
      sql`update artifacts set kind = 'choices', channel_id = ${notes.id}::uuid where id = ${file.id}::uuid`,
    );
    const reply = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "person", userId: fx().owner.id },
      body: "Outra: Quinta",
      audience: [fx().owner.id],
      meta: { choiceReply: { id: file.id, others: ["Quinta-4210"] } },
    });
    await fx()
      .db.insert(schema.choiceAnswers)
      .values({ artifactId: file.id, orgId: fx().org.id, userId: fx().owner.id, picks: [2], messageId: reply.id });
    const view = await getChoices(fx().artifactDeps, fx().owner.id, fx().org.id, file.id);
    expect(view.answer?.others).toEqual(["Quinta-4210"]);
  });
});

describe("thirty-fifth round: a Gmail reply and a day's limit, before reading (finding 6, R15)", () => {
  async function ownersDm(sendWithoutAsking: boolean, dailySendCap = 25) {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(
      m,
      account.id,
      "read_write",
      { sendWithoutAsking, allowedRecipients: ["@acme.com"], dailySendCap },
      true,
    );
    m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    return { mail: m, ctx: await runIn(dm.id) };
  }

  test("a mailbox that builds its own reply is refused with nothing taken in", async () => {
    const { mail, ctx } = await ownersDm(false);
    mail.box.state.exactSend = false;
    const r = await mail.tools.invoke(ctx, {
      toolUseId: "tu_g",
      name: "mail_support_reply",
      input: { message_id: "t1", body: "Combinado.", why: "It answers the customer's question; sending closes it." },
    });
    expect(r.type === "result" && r.output.content).toContain("can't send exactly");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });

  test("a day's limit reached refuses with nothing taken in", async () => {
    const { mail, ctx } = await ownersDm(false, 0);
    const r = await mail.tools.invoke(ctx, {
      toolUseId: "tu_c",
      name: "mail_support_reply",
      input: { message_id: "t1", body: "Combinado.", why: "It answers the customer's question; sending closes it." },
    });
    expect(r.type === "result" && r.output.content).toContain("limit of 0 emails a day");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("thirty-fifth round: an expiry that fails (finding 10)", () => {
  test("is reported, and the others end", async () => {
    f = await setup();
    const { MACHINE_PROTOCOL_VERSION } = await import("@agenteschat/adapters");
    const [machine] = await fx()
      .db.insert(schema.machines)
      .values({
        orgId: fx().org.id,
        name: "Mac",
        pairedByUserId: fx().owner.id,
        protocol: MACHINE_PROTOCOL_VERSION,
        access: { folders: [], tools: { claude: true, codex: true, commands: true } },
      })
      .returning();
    if (!machine) throw new Error("no machine");
    const card = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: fx().general.id,
      author: { type: "person", userId: fx().owner.id },
      body: "card",
    });
    await fx().db.execute(sql`update messages set meta = '"x"'::jsonb where id = ${card.id}::uuid`);
    const base = {
      orgId: fx().org.id,
      agentId: fx().agent.id,
      machineId: machine.id,
      instructions: "",
      status: "pending" as const,
      expiresAt: new Date(Date.now() - 60_000),
    };
    await fx()
      .db.insert(schema.browserHandoffs)
      .values([
        { ...base, id: card.id, kind: "ask" },
        { ...base, kind: "takeover", screen: "desktop" },
      ]);
    const failed: string[] = [];
    expect(await expireBrowserHandoffs({ db: fx().db }, new Date(), (id) => failed.push(id))).toBe(1);
    expect(failed).toEqual([card.id]);
  });
});
