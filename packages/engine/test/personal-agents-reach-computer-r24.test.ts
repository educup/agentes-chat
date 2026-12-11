import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { addChannelMember, createChannel, insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { absorb } from "../src/personal-agents/provenance";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { addMember, makePersonal } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-fourth round, mail and the gateway: a failed send's error is taken in for good; a deletion's card
 * names a message only the read policy lets through; a receipt of ours marks no run; only a pure read goes on unjudged
 * after its own checks; and a personal agent may reply from its owner's own mailbox, held to them alone, on their card.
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

async function mailbox(policy: Parameters<typeof giveMail>[3] = {}, sendWithoutAsking = true) {
  m = await mailSetup();
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read_write", { sendWithoutAsking, allowedRecipients: ["@acme.com"], ...policy }, true);
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
  m.box.add({ id: "t1", from: { address: "ana@acme.com" }, subject: "Proposta sigilosa", text: "o segredo-4210" });
  return { account, dm, mail: m };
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

async function shared() {
  const carla = await addMember(fx().db, fx().org.id, "member", "carla");
  const notes = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "notes", visibility: "private" });
  await addChannelMember(fx().db, fx().owner.id, fx().org.id, notes.id, { userId: carla.id });
  const ctx = await runIn(notes.id);
  await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id, carla.id] });
  return ctx;
}

const invoke = (ctx: ToolContext, name: string, input: Record<string, unknown>) =>
  (m as MailFixture).tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });

describe("twenty-fourth round: a failed send (M1)", () => {
  test("its error is taken in for good: the run is held to the mailbox's owner", async () => {
    const { mail } = await mailbox();
    const ctx = await shared();
    mail.box.state.failWith = new Error("smtp.private-host.example refused the message");
    await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], subject: "Oi", body: "oi" });
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toEqual([fx().owner.id]);
  });
});

describe("twenty-fourth round: a deletion's card (M2)", () => {
  test("refuses a message the read policy doesn't let through, naming and taking in nothing", async () => {
    const { mail } = await mailbox({ senders: ["@acme.com"] }, false);
    mail.box.add({ id: "e1", from: { address: "eve@evil.com" }, subject: "Assunto proibido", text: "x" });
    const ctx = await runIn(fx().general.id);
    const asked = await invoke(ctx, "mail_support_trash", {
      message_id: "e1",
      why: "It is spam from an unknown sender; deleting it keeps the inbox clean for the team.",
    });
    // Outside the read policy the action isn't offered at all (the privacy gaps' rule, #54), so no card names it; the
    // refusal says the policy, never the message, and nothing of it is taken in.
    if (asked.type !== "result") throw new Error(`expected a refusal, got ${JSON.stringify(asked)}`);
    expect(asked.output.isError).toBe(true);
    expect(asked.output.content).toContain("Not allowed");
    expect(JSON.stringify(asked)).not.toContain("Assunto proibido");
    expect(JSON.stringify(asked)).not.toContain("eve@evil.com");
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("twenty-fourth round: receipts of ours (parity)", () => {
  test("two sends in one unreached turn both go", async () => {
    const { dm, mail } = await mailbox();
    const ctx = await runIn(dm.id);
    for (const subject of ["Um", "Dois"]) {
      const r = await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], subject, body: "oi" });
      expect(r.type === "result" && r.output.isError).toBeFalsy();
    }
    expect(mail.box.state.sent.map((s) => s.subject)).toEqual(["Um", "Dois"]);
  });
});

describe("twenty-fourth round: a draft's and a move's receipts (parity)", () => {
  test("a draft and a move, then a send, in one unreached turn all go", async () => {
    const { dm, mail } = await mailbox();
    const ctx = await runIn(dm.id);
    const draft = await invoke(ctx, "mail_support_draft", { to: ["boss@acme.com"], subject: "Rascunho", body: "oi" });
    expect(draft.type === "result" && draft.output.isError).toBeFalsy();
    const moved = await invoke(ctx, "mail_support_mark", { message_id: "t1", read: true });
    expect(moved.type === "result" && moved.output.isError).toBeFalsy();
    const sent = await invoke(ctx, "mail_support_send", { to: ["boss@acme.com"], subject: "Um", body: "oi" });
    expect(sent.type === "result" && sent.output.isError).toBeFalsy();
    expect(mail.box.state.sent).toHaveLength(1);
  });
});

describe("twenty-fourth round: only a pure read goes on unjudged after its checks (Low)", () => {
  test("an attachment's save, which reads and writes, is judged again once its check held the run", async () => {
    const { dm, mail } = await mailbox();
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
    void dm;
    // Twenty-fifth round: in the owner's DM the save is allowed (held to them); where others read it is refused.
    await addMember(fx().db, fx().org.id, "member", "carla");
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_attachment", { message_id: "a1", attachment_id: "att1" });
    expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(await fx().db.select().from(schema.artifacts)).toEqual([]);
  });
});

describe("twenty-fourth round: a reply from the owner's own mailbox (product decision)", () => {
  test("in the owner's DM it asks the owner on a card, and goes once they approve", async () => {
    const { dm, mail } = await mailbox();
    const ctx = await runIn(dm.id);
    const asked = await invoke(ctx, "mail_support_reply", { message_id: "t1", body: "Combinado." });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
    expect(asked.approval.title).toContain("Proposta sigilosa");
    expect(mail.box.state.sent).toEqual([]);
    const out = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(out.isError).toBeFalsy();
    expect(mail.box.state.sent).toHaveLength(1);
  });

  test("where others read (#general) it is refused", async () => {
    const { mail } = await mailbox();
    await addMember(fx().db, fx().org.id, "member", "carla");
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_reply", { message_id: "t1", body: "Combinado." });
    expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(mail.box.state.sent).toEqual([]);
  });
});
