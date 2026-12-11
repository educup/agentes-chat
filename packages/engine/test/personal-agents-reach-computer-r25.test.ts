import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { fileHasHeldProducer } from "../src/personal-agents/admit";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { makePersonal } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-fifth round, mail: a card shows the whole message and its approved send goes out only as shown;
 * a card names only what its own run took in; the owner's exception is their DM with the agent; a personal agent's
 * deletion card takes nothing in; an attachment is saved in the owner's DM, held to them; a send's audit carries its run.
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

async function mailbox(policy: Parameters<typeof giveMail>[3] = {}, sendWithoutAsking = false, personal = false) {
  m = await mailSetup();
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read_write", { sendWithoutAsking, allowedRecipients: ["@acme.com"], ...policy }, true);
  if (personal) {
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
  }
  m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
  return { account, mail: m };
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

describe("twenty-fifth round: the whole message on the card (M1)", () => {
  test("every Bcc and every word is shown, and the send goes out only as shown", async () => {
    const { mail } = await mailbox();
    const ctx = await runIn(fx().general.id);
    const bcc = Array.from({ length: 40 }, (_, i) => `pessoa-${i}@acme.com`);
    const body = `${"Linha do texto. ".repeat(200)}FIM-4210`;
    const asked = await invoke(ctx, "mail_support_send", {
      to: ["boss@acme.com"],
      bcc,
      subject: "Oi",
      body,
      why: WHY,
    });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${asked.type}`);
    for (const address of bcc) expect(asked.approval.detail).toContain(address);
    expect(asked.approval.detail).toContain("FIM-4210");
    // A card that doesn't match what the send resolves to now sends nothing.
    const changed = asked.approval.detail?.replace(/Message-Hash: [0-9a-f]+/, `Message-Hash: ${"0".repeat(64)}`);
    const refused = await mail.tools.executeApproved(ctx, {
      ...asked.approval,
      detail: changed ?? "",
      status: "approved",
    });
    expect(refused.isError).toBe(true);
    expect(mail.box.state.sent).toEqual([]);
    // The same send asked again and approved as shown goes out with every Bcc.
    const again = await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], bcc, subject: "Oi", body, why: WHY });
    if (again.type !== "approval") throw new Error(`expected an approval, got ${again.type}`);
    const sent = await mail.tools.executeApproved(ctx, { ...again.approval, status: "approved" });
    expect(sent.isError).toBeFalsy();
    expect(mail.box.state.sent[0]?.bcc).toEqual(bcc);
  });
});

describe("twenty-fifth round: a deletion's card names only its own run's read (M2)", () => {
  test("another run's authorized read of the message names nothing on it", async () => {
    const { account, mail } = await mailbox();
    void mail;
    const first = await runIn(fx().general.id);
    const read = await invoke(first, "mail_support_read", { message_id: "t1" });
    expect(read.type === "result" && read.output.isError).toBeFalsy();
    // The agent's policy no longer lets it read that sender: its next run's card can't name the message.
    await giveMail(
      fx() && (m as MailFixture),
      account.id,
      "read_write",
      {
        allowedRecipients: ["@acme.com"],
        senders: ["@other.example"],
      },
      true,
    );
    const second = await runIn(fx().general.id);
    const asked = await invoke(second, "mail_support_trash", { message_id: "t1", why: WHY });
    // Outside the policy now, the action isn't offered (#54): nothing names it, the earlier run's read included.
    if (asked.type !== "result") throw new Error(`expected a refusal, got ${asked.type}`);
    expect(asked.output.isError).toBe(true);
    expect(JSON.stringify(asked)).not.toContain("Proposta sigilosa");
  });
});

describe("twenty-fifth round: the owner's exception is their DM with the agent (M3)", () => {
  test("a #general nobody else is in doesn't count: the reply is refused", async () => {
    const { mail } = await mailbox({}, true, true);
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_reply", { message_id: "t1", body: "Combinado." });
    expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(mail.box.state.sent).toEqual([]);
  });
});

describe("twenty-fifth round: a personal agent's deletion card (parity)", () => {
  test("names the message by its id, taking nothing in", async () => {
    await mailbox({}, false, true);
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const asked = await invoke(ctx, "mail_support_trash", { message_id: "t1", why: WHY });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
    expect(asked.approval.title).not.toContain("Proposta sigilosa");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("twenty-fifth round: an attachment in the owner's DM", () => {
  test("is saved by their personal agent, held to them", async () => {
    const { mail } = await mailbox({}, false, true);
    mail.box.add({
      id: "a1",
      from: { address: "ana@acme.com" },
      subject: "Anexo",
      attachments: [{ id: "att1", filename: "nota.txt", contentType: "text/plain", size: 2 }],
    });
    mail.box.state.attachments.set("a1/att1", {
      filename: "nota.txt",
      contentType: "text/plain",
      data: new TextEncoder().encode("oi"),
    });
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const r = await invoke(ctx, "mail_support_attachment", { message_id: "a1", attachment_id: "att1" });
    if (r.type !== "result") throw new Error("expected a result");
    expect(r.output.isError).toBeFalsy();
    const id = (r.output.data?.artifact as { id: string } | undefined)?.id ?? "";
    expect(await fileHasHeldProducer(fx().db, id)).toBe(true);
  });
});

describe("twenty-fifth round: a send's audit (Low)", () => {
  test("carries its run at the top, where the log redacts by it", async () => {
    await mailbox({}, true);
    const ctx = await runIn(fx().general.id);
    await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], subject: "Oi", body: "oi" });
    const [row] = await fx()
      .db.select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, fx().org.id), eq(schema.auditLog.action, "mail.sent")));
    expect(row?.runId).toBe(ctx.runId);
    expect((row?.details as Record<string, unknown> | undefined)?.runId).toBeUndefined();
  });
});
