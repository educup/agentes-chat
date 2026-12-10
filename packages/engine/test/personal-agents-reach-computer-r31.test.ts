import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { createChannel, insertMessage, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { forwardedCache } from "../src/mail/tools";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { makePersonal } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, thirty-first round, mail: a personal agent's reply or forward outside its owner's DM is refused before
 * it reads the original (R5), a plain send keeps its parity (R4); a forward whose attachments were let go between its
 * check and its card makes no card.
 */

let m: MailFixture | undefined;
afterEach(async () => {
  await m?.f.close();
  m = undefined;
});
const fx = () => {
  if (!m) throw new Error("no fixture");
  return m.f;
};

async function mailbox(options: Parameters<typeof mailSetup>[0] = {}, sendWithoutAsking = false) {
  m = await mailSetup(options);
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read_write", { sendWithoutAsking, allowedRecipients: ["@acme.com"] }, true);
  m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
  return m;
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
  return ctx;
}

const invoke = (ctx: ToolContext, name: string, input: Record<string, unknown>) =>
  (m as MailFixture).tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });

const WHY = "The customer asked for this and it answers their question; sending closes it.";

describe("thirty-first round: a personal agent's reply outside its owner's DM (files L1, R5)", () => {
  test("is refused before it reads the original: the run stays unreached, and no card", async () => {
    const mail = await mailbox();
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const solo = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "so-eu", visibility: "private" });
    const ctx = await runIn(solo.id);
    for (const [name, input] of [
      ["mail_support_reply", { message_id: "t1", body: "Combinado.", why: WHY }],
      ["mail_support_forward", { message_id: "t1", to: ["boss@acme.com"], body: "Segue.", why: WHY }],
    ] as const) {
      const r = await invoke(ctx, name, input);
      expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    }
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
    expect(mail.box.state.sent).toEqual([]);
  });

  test("a plain send there keeps its parity: it goes", async () => {
    const mail = await mailbox({}, true);
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const solo = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "so-eu", visibility: "private" });
    const ctx = await runIn(solo.id);
    const r = await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], subject: "Oi", body: "oi" });
    expect(r.type === "result" && r.output.isError).toBeFalsy();
    expect(mail.box.state.sent).toHaveLength(1);
  });
});

describe("thirty-first round: attachments let go between the check and the card (files L3)", () => {
  test("no card is made, rather than one that could never send", async () => {
    const real = forwardedCache();
    let reads = 0;
    // Its check plans the forward twice (its recipients, then its card's length); let go of it after that.
    const cache = {
      ...real,
      keep: real.keep,
      get: (key: string) => (++reads > 2 ? null : real.get(key)),
    } as ReturnType<typeof forwardedCache>;
    const mail = await mailbox({ forwardedCache: cache });
    mail.box.add({
      id: "f1",
      from: { address: "ana@acme.com" },
      subject: "Contrato",
      text: "O contrato.",
      attachments: [{ id: "att1", filename: "contrato.pdf", contentType: "application/pdf", size: 4 }],
    });
    mail.box.state.attachments.set("f1/att1", {
      filename: "contrato.pdf",
      contentType: "application/pdf",
      data: new TextEncoder().encode("%PDF"),
    });
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(r.type === "result" && r.output.content).toContain("no longer at hand");
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
  });
});
