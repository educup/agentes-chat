import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { createChannel, insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { forwardedCache } from "../src/mail/tools";
import { PERSONAL_WORKSPACE_REFUSAL, recordPersonalWorkspace } from "../src/personal-agents/computer";
import { heldReached } from "../src/personal-agents/reach";
import { BOUNDED_TOOL_REFUSAL } from "../src/personal-agents/tool-policy";
import { withSandbox } from "../src/sandbox";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-ninth round, computers and mail: a provider that builds its own reply or forward is refused only
 * where the card is the privacy gate (R11), and reads no attachment for a card it won't send; an attachment's type is
 * on the card and in its hash; one read short of whole sends nothing; the forwards kept are bounded; an attachment's
 * save refused before it reads marks nothing (R5); a named computer holding someone's workspace refuses first.
 */

let m: MailFixture | undefined;
let f: Fixture | undefined;
afterEach(async () => {
  await m?.f.close();
  await f?.close();
  m = undefined;
  f = undefined;
});
const fx = () => {
  const out = m?.f ?? f;
  if (!out) throw new Error("no fixture");
  return out;
};

async function mailbox(policy: Parameters<typeof giveMail>[3] = {}, sendWithoutAsking = false) {
  m = await mailSetup();
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read_write", { sendWithoutAsking, allowedRecipients: ["@acme.com"], ...policy }, true);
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

/** A message with one attachment; `fetched` lists every read of an attachment's bytes. */
function withAttachment(mail: MailFixture, contentType = "application/pdf") {
  mail.box.add({
    id: "f1",
    from: { address: "ana@acme.com" },
    subject: "Contrato",
    text: "O texto original do contrato-4210.",
    attachments: [{ id: "att1", filename: "contrato.pdf", contentType, size: 4 }],
  });
  const files = mail.box.state.attachments;
  files.set("f1/att1", { filename: "contrato.pdf", contentType, data: new TextEncoder().encode("%PDF") });
  const fetched: string[] = [];
  const real = files.get.bind(files);
  files.get = (key: string) => {
    fetched.push(key);
    return real(key);
  };
  return fetched;
}

async function personalDm() {
  await makePersonal(fx().db, fx().agent.id, fx().owner.id);
  clearCaches();
  return openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
}

describe("twenty-ninth round: a provider that builds its own (finding 1, R11)", () => {
  test("a workspace agent's approved forward and reply go natively, as before", async () => {
    const { mail } = await mailbox();
    withAttachment(mail);
    mail.box.add({ id: "r1", from: { address: "ana@acme.com" }, subject: "Pergunta", text: "Pode ser amanhã?" });
    mail.box.state.exactSend = false;
    const ctx = await runIn(fx().general.id);
    for (const [name, input] of [
      ["mail_support_forward", { message_id: "f1", to: ["boss@acme.com"], body: "Segue.", why: WHY }],
      ["mail_support_reply", { message_id: "r1", body: "Pode.", why: WHY }],
    ] as const) {
      const asked = await invoke(ctx, name, input);
      if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
      const out = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
      expect(out.isError).toBeFalsy();
    }
    expect(mail.box.state.sent.map((s) => [s.forwardOf ?? null, s.inReplyTo ?? null, s.text, s.resolved])).toEqual([
      ["f1", null, "Segue.", undefined],
      [null, "r1", "Pode.", undefined],
    ]);
  });

  test("where the owner's card is the gate, it is refused before any card", async () => {
    const { mail } = await mailbox();
    const fetched = withAttachment(mail);
    mail.box.state.exactSend = false;
    const dm = await personalDm();
    const ctx = await runIn(dm.id);
    const r = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(r.type === "result" && r.output.content).toContain("can't send exactly");
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
    // Refused before any attachment was read (finding 2).
    expect(fetched).toEqual([]);
    expect(mail.box.state.sent).toEqual([]);
  });
});

describe("twenty-ninth round: a native forward reads no attachment for its card (finding 2)", () => {
  test("its card is made without fetching one", async () => {
    const { mail } = await mailbox();
    const fetched = withAttachment(mail);
    mail.box.state.exactSend = false;
    const ctx = await runIn(fx().general.id);
    const asked = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(asked.type).toBe("approval");
    expect(fetched).toEqual([]);
  });
});

describe("twenty-ninth round: an attachment's type (finding 3, R8)", () => {
  test("is on the card, goes as shown, and a change of it alone sends nothing", async () => {
    const { mail } = await mailbox();
    withAttachment(mail);
    const ctx = await runIn(fx().general.id);
    const asked = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${asked.type}`);
    expect(asked.approval.detail).toContain('"contentType":"application/pdf"');
    const sent = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(sent.isError).toBeFalsy();
    expect(mail.box.state.sent[0]?.resolved?.attachments[0]?.contentType).toBe("application/pdf");
    // The same forward asked again, then sent from another run, which reads it again: now of another type, so not what
    // was approved.
    const again = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    if (again.type !== "approval") throw new Error(`expected an approval, got ${again.type}`);
    const file = mail.box.state.attachments.get("f1/att1");
    if (!file) throw new Error("no file");
    mail.box.state.attachments.set("f1/att1", { ...file, contentType: "text/html" });
    const other = await runIn(fx().general.id);
    const changed = await mail.tools.executeApproved(other, { ...again.approval, status: "approved" });
    expect(changed.isError).toBe(true);
    expect(changed.content).toContain("changed since it was approved");
    expect(mail.box.state.sent).toHaveLength(1);
  });
});

describe("twenty-ninth round: an attachment read short of whole (finding 4)", () => {
  test("its forward is refused before any card", async () => {
    const { mail } = await mailbox();
    withAttachment(mail);
    const files = mail.box.state.attachments;
    files.get = () => {
      throw new Error("Attachment is too large");
    };
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(r.type === "result" && r.output.content).toContain("could not be read whole");
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
  });
});

describe("twenty-ninth round: the forwards kept (finding 5)", () => {
  const file = (size: number) => ({
    filename: "a",
    contentType: "text/plain",
    size,
    sha256: "",
    data: new Uint8Array(size),
  });

  test("are bounded in number and in bytes, the oldest dropped first", () => {
    const cache = forwardedCache({ entries: 2, bytes: 10, ttlMs: 60_000 });
    cache.keep("a", [file(4)]);
    cache.keep("b", [file(4)]);
    cache.keep("c", [file(4)]);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBeNull();
    cache.keep("d", [file(8)]);
    expect(cache.bytes).toBeLessThanOrEqual(10);
    expect(cache.get("d")).not.toBeNull();
    cache.keep("huge", [file(11)]);
    expect(cache.get("huge")).toBeNull();
  });
});

describe("twenty-ninth round: an attachment's save refused before it reads (finding 6, R5)", () => {
  test("outside the owner's DM it marks nothing and writes nothing", async () => {
    const { mail } = await mailbox();
    await personalDm();
    withAttachment(mail);
    const solo = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "so-eu", visibility: "private" });
    const ctx = await runIn(solo.id);
    const r = await invoke(ctx, "mail_support_attachment", { message_id: "f1", attachment_id: "att1" });
    expect(r.type === "result" && r.output.content).toBe(BOUNDED_TOOL_REFUSAL);
    expect(await fx().db.select().from(schema.artifacts).where(eq(schema.artifacts.title, "contrato.pdf"))).toEqual([]);
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});

describe("twenty-ninth round: a computer named for a sandbox call (finding 7)", () => {
  test("holding someone else's workspace, it refuses before any access request", async () => {
    f = await setup({ machines: true });
    const sam = await addMember(fx().db, fx().org.id, "member", "sam");
    const mac = await pairMachine({ db: fx().db, pubsub: fx().pubsub }, sam.id, fx().org.id, { name: "Sam Mac" });
    await recordPersonalWorkspace(fx().db, {
      orgId: fx().org.id,
      machineId: mac.machineId,
      owner: sam.id,
      agentId: "",
    });
    const ctx = await runIn(fx().general.id);
    const hub = fx().machineHub;
    if (!hub) throw new Error("no hub");
    const sandbox = { db: fx().db, machines: { hub }, publicUrl: "http://localhost:3000" };
    const ran = await withSandbox(sandbox, ctx, async () => "ran", { computer: "Sam Mac" }).catch((e: Error) => e);
    expect(ran instanceof Error && ran.message).toBe(PERSONAL_WORKSPACE_REFUSAL);
    expect(await fx().db.select().from(schema.deviceAccessRequests)).toEqual([]);
  });
});

describe("forty-first round: the owner's card only for a mailbox that is the owner's alone (computers L, G)", () => {
  /** The owner's run in their DM with their personal agent, held to them alone, and the send it asks for. */
  async function heldSend() {
    const { mail, account } = await mailbox();
    const dm = await personalDm();
    const ctx = await runIn(dm.id);
    const { absorb } = await import("../src/personal-agents/provenance");
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    const send = () =>
      invoke(ctx, "mail_support_send", { to: ["ana@acme.com"], subject: "Oi", body: "SECRETG-41", why: WHY });
    return { mail, account, ctx, send };
  }
  /** A workspace agent given the mailbox too (an organization's mailbox, ADR 0038). */
  async function shareWithWorkspaceAgent(accountId: string) {
    const { createAgent } = await import("../src/agents");
    const support = await createAgent(
      fx().db,
      fx().owner.id,
      fx().org.id,
      { name: "Suporte", handle: "suporte" },
      { model: "claude-sonnet-5-5" },
    );
    await fx().db.insert(schema.agentScopes).values({
      orgId: fx().org.id,
      agentId: support.id,
      connectionId: accountId,
      scope: "mail:read",
      grantedByUserId: fx().owner.id,
    });
    clearCaches();
  }

  test("its owner's own mailbox: asked on their card, sent once approved", async () => {
    const { mail, ctx, send } = await heldSend();
    const asked = await send();
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
    const out = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(out.isError).toBeFalsy();
    expect(mail.box.state.sent).toHaveLength(1);
  });

  test("a mailbox a workspace agent reads too: refused as held, before any card", async () => {
    const { mail, account, send } = await heldSend();
    await shareWithWorkspaceAgent(account.id);
    const asked = await send();
    expect(asked.type).not.toBe("approval");
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
    expect(mail.box.state.sent).toEqual([]);
  });

  test("given to a workspace agent after its card was made: the approved send goes nowhere", async () => {
    const { mail, account, ctx, send } = await heldSend();
    const asked = await send();
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
    await shareWithWorkspaceAgent(account.id);
    const out = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(out.isError).toBe(true);
    expect(mail.box.state.sent).toEqual([]);
  });
});

describe("forty-third round: the same mailbox connected in another workspace (computers L2)", () => {
  test("given to a workspace agent there, a held send on the owner's card is refused before any card", async () => {
    const { mail, account } = await mailbox();
    const dm = await personalDm();
    const ctx = await runIn(dm.id);
    const { absorb } = await import("../src/personal-agents/provenance");
    await absorb(fx().db, fx().org.id, ctx.runId, { audience: [fx().owner.id], reached: true });
    // Bia connects the same address in her own workspace and gives it to its support agent.
    const { addUser } = await import("./fixtures");
    const { createOrganization } = await import("../src/organizations");
    const { createAgent } = await import("../src/agents");
    const bia = await addUser(fx().db, "bia");
    const { organization: other } = await createOrganization(fx().db, bia.id, { name: "Outra" });
    const [theirs] = await fx()
      .db.insert(schema.mailAccounts)
      .values({
        orgId: other.id,
        provider: "imap",
        via: "imap",
        address: account.address.toUpperCase(),
        status: "active",
        createdByUserId: bia.id,
      })
      .returning();
    const support = await createAgent(
      fx().db,
      bia.id,
      other.id,
      { name: "Suporte", handle: "suporte" },
      {
        model: "claude-sonnet-5-5",
      },
    );
    await fx()
      .db.insert(schema.agentScopes)
      .values({
        orgId: other.id,
        agentId: support.id,
        connectionId: theirs?.id ?? "",
        scope: "mail:read",
        grantedByUserId: bia.id,
      });
    clearCaches();
    const asked = await invoke(ctx, "mail_support_send", {
      to: ["ana@acme.com"],
      subject: "Oi",
      body: "SECRETG-43",
      why: WHY,
    });
    expect(asked.type).not.toBe("approval");
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
    expect(mail.box.state.sent).toEqual([]);
  });
});
