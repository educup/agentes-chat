import { afterEach, describe, expect, test } from "bun:test";
import { channelTopic, MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, schema, sql } from "@agenteschat/db";
import { addChannelMember, createChannel, insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { expireBrowserHandoffs } from "../src/browser/handoff";
import { clearCaches } from "../src/cache";
import { channelActivityForViewers } from "../src/personal-agents/activity";
import { heldMetaOf } from "../src/personal-agents/held-text";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, thirty-third round, computers and mail: a held hand-over card outgrown by its conversation keeps its
 * state for its stored readers and never fails the expiry of the others; a personal agent's reply draft is decided
 * before it reads the message it answers (R15).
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

describe("thirty-third round: a held hand-over card outgrown by its conversation (finding 5)", () => {
  test("expires with the others, its state kept for its stored readers alone", async () => {
    f = await setup();
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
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
    const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notas", visibility: "private" });
    const ctx = await runIn(notes.id);
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    // The card a reached run asked with: held to its owner, who alone read the channel then.
    const card = await insertMessage(fx().db, {
      orgId: fx().org.id,
      channelId: notes.id,
      author: { type: "agent", agentId: fx().agent.id, runId: ctx.runId, hop: 1 },
      body: "Entre com o código 4210",
      meta: { browserHandoff: { id: "pending", status: "pending" } },
    });
    const past = new Date(Date.now() - 60_000);
    const handoff = (values: Partial<typeof schema.browserHandoffs.$inferInsert>) =>
      fx()
        .db.insert(schema.browserHandoffs)
        .values({
          orgId: fx().org.id,
          agentId: fx().agent.id,
          runId: ctx.runId,
          machineId: machine.id,
          kind: "takeover",
          instructions: "",
          status: "pending",
          expiresAt: past,
          ...values,
        });
    await handoff({ id: card.id, kind: "ask", instructions: "Entre com o código 4210" });
    await handoff({ screen: "desktop" });
    // Someone joins the channel: the card's row can't be rewritten for them.
    const carla = await addMember(fx().db, fx().org.id, "member", "carla");
    await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
    const told: unknown[] = [];
    fx().pubsub.subscribe(channelTopic(notes.id), (event) => {
      const e = event as { type?: string; handoff?: { id?: string } };
      if (e.type === "browser.handoff.updated" && e.handoff?.id === card.id) told.push(event);
    });
    expect(await expireBrowserHandoffs({ db: fx().db, pubsub: fx().pubsub })).toBe(2);
    // Thirty-fifth round (R16): told live, through the one projection, only to the readers it was checked for.
    await Bun.sleep(100);
    expect(told.length).toBeGreaterThan(0);
    const project = await channelActivityForViewers(fx().db, fx().org.id, told[0] as never);
    expect(project(carla.id)).toBeNull();
    expect(project(fx().owner.id)).not.toBeNull();
    const rows = await fx().db.select().from(schema.browserHandoffs);
    expect(rows.map((r) => r.status)).toEqual(["expired", "expired"]);
    const held = await heldMetaOf(fx().db, fx().org.id, card.id);
    expect((held?.browserHandoff as { status?: string } | undefined)?.status).toBe("expired");
    // Its row keeps the state alone (allowlisted, thirty-fifth round), never the words asked.
    const [row] = await fx().db.select().from(schema.messages).where(eq(schema.messages.id, card.id));
    expect(JSON.stringify(row?.meta)).not.toContain("4210");
  });
});

describe("thirty-third round: hand-overs expire one by one (finding 5)", () => {
  test("one whose card can't be written leaves the others ended, and is tried again", async () => {
    f = await setup();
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
    // A card whose meta can't take the state (not an object): writing it fails.
    await fx().db.execute(sql`update messages set meta = '"x"'::jsonb where id = ${card.id}::uuid`);
    const past = new Date(Date.now() - 60_000);
    const base = {
      orgId: fx().org.id,
      agentId: fx().agent.id,
      machineId: machine.id,
      instructions: "",
      status: "pending" as const,
      expiresAt: past,
    };
    await fx()
      .db.insert(schema.browserHandoffs)
      .values([
        { ...base, id: card.id, kind: "ask" },
        { ...base, kind: "takeover", screen: "desktop" },
      ]);
    expect(await expireBrowserHandoffs({ db: fx().db, pubsub: fx().pubsub })).toBe(1);
    const rows = await fx().db.select().from(schema.browserHandoffs);
    expect(rows.map((r) => [r.kind, r.status]).sort()).toEqual([
      ["ask", "pending"],
      ["takeover", "expired"],
    ]);
  });
});

describe("thirty-third round: a personal agent's reply draft (finding 6, R15)", () => {
  test("is refused before it reads the message it answers: the run stays unreached", async () => {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read_write", { allowedRecipients: ["@acme.com"] }, true);
    m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const r = await m.tools.invoke(ctx, {
      toolUseId: "tu_d",
      name: "mail_support_draft",
      input: { to: ["ana@acme.com"], subject: "Re: Proposta", body: "Combinado.", in_reply_to: "t1" },
    });
    expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    expect(m.box.state.drafts).toEqual([]);
  });

  test("a new draft, which reads nothing, keeps its parity", async () => {
    m = await mailSetup();
    const account = await imapAccount(m);
    await giveMail(m, account.id, "read_write", { allowedRecipients: ["@acme.com"] }, true);
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const r = await m.tools.invoke(ctx, {
      toolUseId: "tu_n",
      name: "mail_support_draft",
      input: { to: ["ana@acme.com"], subject: "Oi", body: "Oi." },
    });
    expect(r.type === "result" && r.output.isError).toBeFalsy();
  });
});
