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
import { closePoll, createBlockToolSource, START_POLL_TOOL } from "../src/blocks";
import { clearCaches } from "../src/cache";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, thirty-seventh round, computers and mail: a choice's written answer goes live only to who reads its
 * answer; a held poll's result reaches its agent after someone joined, in its owner's DM with it; a poll whose run is
 * gone closes; a forward to someone the agent may not email is refused before the original is read (R15).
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

async function personal() {
  f = await setup();
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
}

describe("thirty-seventh round: a choice's written answer, live (M1)", () => {
  test("goes only to who reads both the card and its answer", async () => {
    await personal();
    const bob = await addMember(fx().db, fx().org.id, "member", "bob");
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: bob.id });
    const ctx = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, bob.id], reached: true });
    // The card: held to the owner and Bob.
    const card = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Quando?",
      name: "quando.json",
      bytes: new TextEncoder().encode("{}"),
    });
    await fx()
      .db.update(schema.artifactVersions)
      .set({ runId: ctx.runId })
      .where(eq(schema.artifactVersions.artifactId, card.id));
    // Its answer: held to the owner alone (their DM with the agent).
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const answer = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx().owner.id },
      body: "Outra: Quinta-4210",
      audience: [fx().owner.id],
      meta: { choiceReply: { id: card.id, others: ["Quinta-4210"] } },
    });
    const project = await channelActivityForViewers(fx().db, fx().org.id, {
      type: "choices.updated",
      channelId: notes.id,
      choices: {
        id: card.id,
        answer: { userId: fx().owner.id, picks: [2], messageId: answer.id, at: "", others: ["Quinta-4210"] },
      },
    } as never);
    expect(project(bob.id)).toBeNull();
    expect(project(fx().owner.id)).not.toBeNull();
  });
});

async function heldPoll() {
  await personal();
  const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
  const ctx = await runIn(notes.id);
  await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
  const tool = (await createBlockToolSource(fx().artifactDeps).tools(ctx)).find((t) => t.name === START_POLL_TOOL);
  if (!tool) throw new Error("no poll tool");
  await tool.execute({ question: "Qual data?", options: ["Terça", "Sexta"] }, ctx);
  const [poll] = await fx().db.select().from(schema.polls).where(eq(schema.polls.runId, ctx.runId));
  if (!poll) throw new Error("no poll");
  return { notes, ctx, pollId: poll.artifactId };
}

describe("thirty-seventh round: a held poll's result after someone joined (M3)", () => {
  test("reaches its agent in its owner's DM with it, held", async () => {
    const { notes, pollId } = await heldPoll();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const closed = await closePoll(fx().artifactDeps, fx().org.id, pollId);
    expect(closed?.closedAt).not.toBeNull();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const results = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id))).filter(
      (row) => row.audience !== null,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((row) => JSON.stringify(row.audience) === JSON.stringify([fx().owner.id]))).toBe(true);
  });

  test("a poll whose run is gone closes, heard by nobody", async () => {
    const { ctx, pollId } = await heldPoll();
    await fx().db.delete(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    const closed = await closePoll(fx().artifactDeps, fx().org.id, pollId);
    expect(closed?.closedAt).not.toBeNull();
  });
});

describe("thirty-seventh round: a forward to someone the agent may not email (M5, R15)", () => {
  test("is refused before the original is read", async () => {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read_write", { allowedRecipients: ["@acme.com"] }, true);
    m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const r = await m.tools.invoke(ctx, {
      toolUseId: "tu_f",
      name: "mail_support_forward",
      input: { message_id: "t1", to: ["eve@evil.example"], body: "Segue.", why: "It helps the customer move on." },
    });
    expect(r.type === "result" && r.output.content).toContain("is not an allowed recipient");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("thirty-ninth round: what moves to the owner's DM carries its producer's reach (files M1)", () => {
  /** The agent's next run in its owner's DM, its audience taken: what it reads there. */
  async function dmRun() {
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const { ensurePersonalAudience } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: ctx.runId, agentId: fx().agent.id });
    return { dm, ctx };
  }
  const readAsRun = async (...args: Parameters<typeof import("../src/personal-agents/admit").readAsRun>) =>
    (await import("../src/personal-agents/admit")).readAsRun(...args);

  test("a poll's result moved there: the run that reads it reached what the poll's run reached", async () => {
    const { notes, pollId } = await heldPoll();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    await closePoll(fx().artifactDeps, fx().org.id, pollId);
    const { dm, ctx } = await dmRun();
    const moved = (await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id))).filter(
      (row) => row.audience !== null && row.authorType === "agent",
    );
    expect(moved.length).toBeGreaterThan(0);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    await readAsRun(fx().db, fx().org.id, ctx.runId, moved);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).not.toBeNull();
  });

  test("an answer to a reached run's card moved there: the run that reads it reached what the card's run reached", async () => {
    await personal();
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    const card = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, card.runId, { audience: [fx().owner.id], reached: true });
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "SECRETQ?",
      name: "q.json",
      bytes: new TextEncoder().encode("{}"),
    });
    await fx()
      .db.update(schema.artifactVersions)
      .set({ runId: card.runId })
      .where(eq(schema.artifactVersions.artifactId, file.id));
    const { dm, ctx } = await dmRun();
    const answer = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx().owner.id },
      body: "SECRETQ: Sexta",
      audience: [fx().owner.id],
      meta: { choiceReply: { id: file.id, title: "SECRETQ?" } },
    });
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    await readAsRun(fx().db, fx().org.id, ctx.runId, [answer]);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).not.toBeNull();
  });
});

describe("thirty-ninth round: a poll's result with nowhere to go (C2)", () => {
  test("waits a while, then closes heard by nobody instead of taking votes forever", async () => {
    const { notes, pollId } = await heldPoll();
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    // The agent is no longer personal: no owner's DM to move the result to.
    await fx().db.execute(sql`alter table agents disable trigger agents_scope_fixed`);
    await fx().db.update(schema.agents).set({ scope: "workspace" }).where(eq(schema.agents.id, fx().agent.id));
    await fx().db.execute(sql`alter table agents enable trigger agents_scope_fixed`);
    clearCaches();
    await expect(closePoll(fx().artifactDeps, fx().org.id, pollId)).rejects.toThrow();
    await fx()
      .db.update(schema.polls)
      .set({ closesAt: new Date(Date.now() - 3 * 3600_000) })
      .where(eq(schema.polls.artifactId, pollId));
    const closed = await closePoll(fx().artifactDeps, fx().org.id, pollId);
    expect(closed?.closedAt).not.toBeNull();
  });
});

describe("forty-first round: a line written for a reached run carries its reach (core M)", () => {
  /** A later run of the agent in `channelId`, its audience taken: what it reads there. */
  async function laterRun(channelId: string) {
    const ctx = await runIn(channelId);
    const { ensurePersonalAudience } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: ctx.runId, agentId: fx().agent.id });
    return ctx;
  }
  const readAsRun = async (...args: Parameters<typeof import("../src/personal-agents/admit").readAsRun>) =>
    (await import("../src/personal-agents/admit")).readAsRun(...args);

  test("a poll's result delivered in place: the run that reads it reached what the poll's run reached", async () => {
    const { notes, ctx: asker, pollId } = await heldPoll();
    await closePoll(fx().artifactDeps, fx().org.id, pollId);
    const results = (
      await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, notes.id))
    ).filter((row) => (row.meta as { notice?: { kind?: string } }).notice?.kind === "poll_result");
    expect(results.length).toBe(1);
    expect(JSON.stringify(results[0]?.meta)).toContain(`"heldFrom":"${asker.runId}"`);
    const later = await laterRun(notes.id);
    expect(await heldReached(fx().db, fx().org.id, later.runId)).toBeNull();
    await readAsRun(fx().db, fx().org.id, later.runId, results);
    expect(await heldReached(fx().db, fx().org.id, later.runId)).not.toBeNull();
  });

  test("a say_now line: the run that reads it reached what the run that said it reached", async () => {
    await personal();
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    const said = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, said.runId, { audience: [fx().owner.id], reached: true });
    const line = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "agent", agentId: fx().agent.id, runId: null, hop: 0, stretchId: null, forRunId: said.runId },
      body: "SECRETSAY: já vejo",
      meta: { sayNow: { runId: said.runId } },
    });
    const later = await laterRun(notes.id);
    expect(await heldReached(fx().db, fx().org.id, later.runId)).toBeNull();
    await readAsRun(fx().db, fx().org.id, later.runId, [line]);
    expect(await heldReached(fx().db, fx().org.id, later.runId)).not.toBeNull();
  });

  test("whose reach a message carries can't change after it is written (B)", async () => {
    const { notes, pollId } = await heldPoll();
    await closePoll(fx().artifactDeps, fx().org.id, pollId);
    const [result] = (
      await fx().db.select().from(schema.messages).where(eq(schema.messages.channelId, notes.id))
    ).filter((row) => (row.meta as { notice?: { kind?: string } }).notice?.kind === "poll_result");
    if (!result) throw new Error("no result");
    const other = await runIn(notes.id);
    for (const change of [
      sql`jsonb_set(meta, '{notice,refs,heldFrom}', to_jsonb(${other.runId}::text))`,
      sql`meta #- '{notice,refs,heldFrom}'`,
      sql`meta || jsonb_build_object('choiceReply', jsonb_build_object('id', ${other.runId}::text))`,
      sql`meta || jsonb_build_object('blockReply', jsonb_build_object('id', ${other.runId}::text))`,
    ])
      await expect(
        (async () => fx().db.execute(sql`update messages set meta = ${change} where id = ${result.id}::uuid`))(),
      ).rejects.toThrow();
  });
});

describe("forty-first round: a poll's patience is its own window, whatever stops its result (C)", () => {
  test("a place to go but the delivery refused: retried within its window, then closed heard by nobody", async () => {
    const { pollRetryAt } = await import("../src/blocks");
    const { pollId } = await heldPoll();
    // Every poll result refused where it would be written, its owner's DM included.
    await fx().db.execute(sql`create function refuse_poll_result() returns trigger language plpgsql as $$
      begin if NEW.meta->'notice'->>'kind' = 'poll_result' then raise exception 'refused'; end if; return NEW; end $$`);
    await fx().db.execute(
      sql`create trigger refuse_poll_result before insert on messages for each row execute function refuse_poll_result()`,
    );
    await expect(closePoll(fx().artifactDeps, fx().org.id, pollId)).rejects.toThrow();
    const [open] = await fx().db.select().from(schema.polls).where(eq(schema.polls.artifactId, pollId));
    expect(open?.closedAt).toBeNull();
    const next = await pollRetryAt(fx().db, fx().org.id, pollId);
    expect(next).not.toBeNull();
    expect((next?.getTime() ?? 0) <= (open?.closesAt.getTime() ?? 0) + 2 * 3600_000 + 1000).toBe(true);
    await fx()
      .db.update(schema.polls)
      .set({ closesAt: new Date(Date.now() - 3 * 3600_000) })
      .where(eq(schema.polls.artifactId, pollId));
    expect(await pollRetryAt(fx().db, fx().org.id, pollId)).toBeNull();
    const closed = await closePoll(fx().artifactDeps, fx().org.id, pollId);
    expect(closed?.closedAt).not.toBeNull();
  });
});

describe("forty-first round: a card's producers, one definition (F)", () => {
  test("an answer to a card a reached run folded into its live document carries that run's reach", async () => {
    await personal();
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    const card = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, card.runId, { audience: [fx().owner.id], reached: true });
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "SECRETF?",
      name: "q.json",
      bytes: new TextEncoder().encode("{}"),
    });
    // Its only trace of the run: a compaction folded its changes (`live_docs.folded_run_ids`).
    await fx()
      .db.insert(schema.liveDocs)
      .values({ artifactId: file.id, orgId: fx().org.id, kind: "document", state: "", foldedRunIds: [card.runId] });
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const reader = await runIn(dm.id);
    const { ensurePersonalAudience } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: reader.runId, agentId: fx().agent.id });
    const answer = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx().owner.id },
      body: "SECRETF: Sexta",
      audience: [fx().owner.id],
      meta: { choiceReply: { id: file.id, title: "SECRETF?" } },
    });
    const { readAsRun } = await import("../src/personal-agents/admit");
    await readAsRun(fx().db, fx().org.id, reader.runId, [answer]);
    expect(await heldReached(fx().db, fx().org.id, reader.runId)).not.toBeNull();
  });
});

/** A personal agent's routine reporting to its owner's DM, and one firing's report by a run (`reached` or not). */
async function digest() {
  await personal();
  const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
  const [routine] = await fx()
    .db.insert(schema.routines)
    .values({
      orgId: fx().org.id,
      agentId: fx().agent.id,
      name: "Digest",
      prompt: "x",
      target: { type: "dm" },
      triggerType: "event",
      access: "act",
      createdByUserId: fx().owner.id,
    })
    .returning();
  if (!routine) throw new Error("no routine");
  const report = async (text: string, reached: boolean) => {
    const [fired] = await fx()
      .db.insert(schema.routineRuns)
      .values({ orgId: fx().org.id, routineId: routine.id, at: new Date(), trigger: "event", status: "started" })
      .returning();
    const run = await runIn(dm.id);
    if (reached) await absorb(fx().db, fx().org.id, run.runId, { audience: [fx().owner.id], reached: true });
    else {
      // Its audience taken as it starts, reaching nothing.
      const { ensurePersonalAudience } = await import("../src/personal-agents/reach");
      await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: run.runId, agentId: fx().agent.id });
    }
    const { deliverRoutineReport } = await import("../src/hand-off");
    const brief = {
      routineId: routine.id,
      routineRunId: fired?.id ?? "",
      name: "Digest",
      creatorUserId: fx().owner.id,
      deliverTo: { channelId: dm.id, threadId: null },
      access: "act",
      report: "when_new",
      trigger: "event",
    } as never;
    // In its own transaction, as `hand_off` and the auto report call it.
    return fx().db.transaction((tx) =>
      deliverRoutineReport(tx, {
        run: { id: run.runId, orgId: fx().org.id, agentId: fx().agent.id },
        brief,
        text,
        wake: false,
      }),
    );
  };
  /** Whether a later run in the DM reading the report is reached by it. */
  const readerReached = async (messageId: string) => {
    const reader = await runIn(dm.id);
    const { ensurePersonalAudience } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: reader.runId, agentId: fx().agent.id });
    const [post] = await fx().db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    if (!post) throw new Error("no post");
    const { readAsRun } = await import("../src/personal-agents/admit");
    await readAsRun(fx().db, fx().org.id, reader.runId, [post]);
    return (await heldReached(fx().db, fx().org.id, reader.runId)) !== null;
  };
  return { report, readerReached };
}

describe("forty-third round: a routine's report carries the reach of the runs that wrote it (core M1, R19)", () => {
  test("a reached run's new report: the run that reads it is reached", async () => {
    const { report, readerReached } = await digest();
    const out = await report("SECRETMAIL digest", true);
    expect(out?.added).toBeUndefined();
    expect(await readerReached(out?.message.id ?? "")).toBe(true);
  });

  test("a reached run's words added to today's post: the run that reads it is reached", async () => {
    const { report, readerReached } = await digest();
    const first = await report("Nada novo.", false);
    const added = await report("SECRETMAIL digest", true);
    expect(added?.added).toBe(true);
    expect(added?.message.id).toBe(first?.message.id);
    expect(await readerReached(added?.message.id ?? "")).toBe(true);
  });

  test("an unreached run's report marks nothing (R4)", async () => {
    const { report, readerReached } = await digest();
    const out = await report("Nada novo.", false);
    expect(await readerReached(out?.message.id ?? "")).toBe(false);
  });

  test("the runs a post names are only ever added to", async () => {
    const { report } = await digest();
    const out = await report("Nada novo.", false);
    const id = out?.message.id ?? "";
    await expect(
      (async () => fx().db.execute(sql`update messages set meta = meta - 'producerRunIds' where id = ${id}::uuid`))(),
    ).rejects.toThrow();
    await expect(
      (async () =>
        fx().db.execute(
          sql`update messages set meta = jsonb_set(meta, '{producerRunIds}', jsonb_build_array(gen_random_uuid()::text)) where id = ${id}::uuid`,
        ))(),
    ).rejects.toThrow();
  });
});

describe("forty-third round: a public file held by any of its producers (files L)", () => {
  test("a run reading an everyone's file a reached run folded into is reached", async () => {
    await personal();
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    const writer = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, writer.runId, { audience: [fx().owner.id], reached: true });
    const file = await createFileArtifact(fx().artifactDeps, { type: "person", userId: fx().owner.id }, fx().org.id, {
      title: "Todos",
      name: "todos.md",
      bytes: new TextEncoder().encode("x"),
    });
    await fx().db.update(schema.artifacts).set({ share: "everyone" }).where(eq(schema.artifacts.id, file.id));
    // Its only trace of the reached run: a compaction folded its changes.
    await fx()
      .db.insert(schema.liveDocs)
      .values({ artifactId: file.id, orgId: fx().org.id, kind: "document", state: "", foldedRunIds: [writer.runId] });
    const reader = await runIn(fx().general.id);
    const { ensurePersonalAudience, markReached } = await import("../src/personal-agents/reach");
    await ensurePersonalAudience(fx().db, { orgId: fx().org.id, id: reader.runId, agentId: fx().agent.id });
    await markReached(fx().db, fx().org.id, reader.runId, { artifacts: [file.id] });
    const [row] = await fx().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, reader.runId));
    expect(row?.personalReached).toBe(true);
  });
});

describe("forty-fifth round: an unreached run's routine report opens to who reads its conversation (memory L1, R4)", () => {
  async function opened(reached: boolean) {
    const { openToChannel } = await import("../src/personal-agents/held-text");
    const { report } = await digest();
    const out = await report(reached ? "SECRETMAIL digest" : "Nada novo.", reached);
    const rows = await fx()
      .db.select()
      .from(schema.messages)
      .where(eq(schema.messages.id, out?.message.id ?? ""));
    expect(rows[0]?.audience).not.toBeNull();
    return (await openToChannel(fx().db, fx().org.id, rows)).has(out?.message.id ?? "");
  }
  test("an unreached run's report: open, as a workspace agent's", async () => {
    expect(await opened(false)).toBe(true);
  });
  test("a day post two of its unreached runs wrote: open, as a workspace agent's (forty-seventh round)", async () => {
    const { openToChannel } = await import("../src/personal-agents/held-text");
    const { report } = await digest();
    await report("Nada novo.", false);
    const added = await report("Ainda nada.", false);
    expect(added?.added).toBe(true);
    const rows = await fx()
      .db.select()
      .from(schema.messages)
      .where(eq(schema.messages.id, added?.message.id ?? ""));
    expect(rows[0]?.meta.producerRunIds).toHaveLength(2);
    expect((await openToChannel(fx().db, fx().org.id, rows)).has(added?.message.id ?? "")).toBe(true);
  });

  test("one malformed producer id and it stays held (forty-ninth round)", async () => {
    const { openToChannel } = await import("../src/personal-agents/held-text");
    const { report } = await digest();
    const out = await report("Nada novo.", false);
    const [row] = await fx()
      .db.select()
      .from(schema.messages)
      .where(eq(schema.messages.id, out?.message.id ?? ""));
    if (!row) throw new Error("no post");
    const ids = row.meta.producerRunIds as string[];
    expect((await openToChannel(fx().db, fx().org.id, [row])).has(row.id)).toBe(true);
    const tampered = { ...row, meta: { ...row.meta, producerRunIds: [...ids, "not-a-run"] } };
    expect((await openToChannel(fx().db, fx().org.id, [tampered])).has(row.id)).toBe(false);
  });

  test("a day post one of whose runs reached: kept for who it was checked for", async () => {
    const { openToChannel } = await import("../src/personal-agents/held-text");
    const { report } = await digest();
    await report("Nada novo.", false);
    const added = await report("SECRETMAIL digest", true);
    const rows = await fx()
      .db.select()
      .from(schema.messages)
      .where(eq(schema.messages.id, added?.message.id ?? ""));
    expect((await openToChannel(fx().db, fx().org.id, rows)).has(added?.message.id ?? "")).toBe(false);
  });

  test("a reached run's report: kept for who it was checked for", async () => {
    expect(await opened(true)).toBe(false);
  });
});
