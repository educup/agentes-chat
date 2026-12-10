import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { type Database, eq, schema } from "@agenteschat/db";
import { createBrowserLive, createChannel, insertMessage, openPersonAgentDm, type ToolContext } from "../src";
import { clearCaches } from "../src/cache";
import { heldReached } from "../src/personal-agents/reach";
import { TOO_LONG_FOR_A_CARD } from "../src/tools/types";
import { makePersonal } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

/*
 * ADR 0283 §13, twenty-seventh round, computers and mail: one payload (R8) for a reply's and a forward's card, hash and
 * send, refused on a provider that builds its own and when too long to show whole; the audience lock before a run's row
 * (R9); a hand-over sent to a computer under its lock (R6); an attachment saved only in the owner's DM with the agent.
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

/** A query's text, as far as a test can read it (its chunks and parameters). */
const textOf = (q: unknown) => {
  try {
    return JSON.stringify(q);
  } catch {
    return String(q);
  }
};

/** `db` whose transactions record each statement they run, in order. */
function recorded(db: Database) {
  const seen: string[] = [];
  const proxied = new Proxy(db, {
    get(target, prop) {
      if (prop === "transaction")
        return (fn: (tx: Database) => Promise<unknown>, ...rest: unknown[]) =>
          (target.transaction as (...a: unknown[]) => Promise<unknown>)(
            (tx: Database) =>
              fn(
                new Proxy(tx, {
                  get(t, p) {
                    if (p === "execute")
                      return (q: unknown) => {
                        seen.push(textOf(q));
                        return (t.execute as (x: unknown) => Promise<unknown>)(q);
                      };
                    const v = Reflect.get(t, p, t);
                    return typeof v === "function" ? v.bind(t) : v;
                  },
                }) as Database,
              ),
            ...rest,
          );
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  return { db: proxied, seen };
}

function withAttachment(mail: MailFixture) {
  mail.box.add({
    id: "f1",
    from: { address: "ana@acme.com" },
    subject: "Contrato",
    text: "O texto original do contrato-4210.",
    attachments: [{ id: "att1", filename: "contrato.pdf", contentType: "application/pdf", size: 4 }],
  });
  mail.box.state.attachments.set("f1/att1", {
    filename: "contrato.pdf",
    contentType: "application/pdf",
    data: new TextEncoder().encode("%PDF"),
  });
}

describe("twenty-seventh round: one payload for a forward and a reply (finding 1, R8)", () => {
  test("a forward's card shows the quoted original and its attachments; the approved send is exactly that", async () => {
    const { mail } = await mailbox();
    withAttachment(mail);
    const ctx = await runIn(fx().general.id);
    const asked = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(asked)}`);
    expect(asked.approval.detail).toContain("contrato-4210");
    expect(asked.approval.detail).toContain("contrato.pdf");
    const out = await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(out.isError).toBeFalsy();
    const sent = mail.box.state.sent[0];
    expect(sent?.text).toContain("contrato-4210");
    expect(sent?.resolved?.attachments.map((a) => a.filename)).toEqual(["contrato.pdf"]);
    expect(new TextDecoder().decode(sent?.resolved?.attachments[0]?.data)).toBe("%PDF");
  });

  test("a reply's threading headers are on its card and go out as shown", async () => {
    const { mail } = await mailbox();
    mail.box.add({
      id: "r1",
      from: { address: "ana@acme.com" },
      subject: "Pergunta",
      text: "Pode ser amanhã?",
      messageIdHeader: "<orig-4210@acme.com>",
    } as never);
    const ctx = await runIn(fx().general.id);
    const asked = await invoke(ctx, "mail_support_reply", { message_id: "r1", body: "Pode.", why: WHY });
    if (asked.type !== "approval") throw new Error(`expected an approval, got ${asked.type}`);
    expect(asked.approval.detail).toContain("In-Reply-To: <orig-4210@acme.com>");
    await mail.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
    expect(mail.box.state.sent[0]?.resolved?.inReplyTo).toBe("<orig-4210@acme.com>");
  });

  test("a forward on a provider that builds its own sends nothing where the owner's card is the gate", async () => {
    // Twenty-ninth round (R11): only there; a workspace agent's goes natively, as before (r29 test).
    const { mail } = await mailbox();
    withAttachment(mail);
    mail.box.state.exactSend = false;
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    const dm = await openPersonAgentDm(fx().db, fx().org.id, fx().owner.id, fx().agent.id);
    const ctx = await runIn(dm.id);
    const r = await invoke(ctx, "mail_support_forward", {
      message_id: "f1",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(r.type === "result" && r.output.isError).toBe(true);
    expect(mail.box.state.sent).toEqual([]);
  });
});

describe("twenty-seventh round: a card too long to show whole (finding 2, R8)", () => {
  test("a forward whose quoted original won't fit is refused before any card", async () => {
    const { mail } = await mailbox();
    mail.box.add({ id: "big", from: { address: "ana@acme.com" }, subject: "Longo", text: "x".repeat(260_000) });
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_forward", {
      message_id: "big",
      to: ["boss@acme.com"],
      body: "Segue.",
      why: WHY,
    });
    expect(r.type === "result" && r.output.content).toBe(TOO_LONG_FOR_A_CARD);
    expect(await fx().db.select().from(schema.approvals)).toEqual([]);
  });

  test("a reply-all whose derived recipients pass the limit is refused", async () => {
    const { mail } = await mailbox();
    const cc = Array.from({ length: 60 }, (_, i) => ({ address: `p${i}@acme.com` }));
    mail.box.add({ id: "all", from: { address: "ana@acme.com" }, subject: "Todos", text: "oi", cc } as never);
    const ctx = await runIn(fx().general.id);
    const r = await invoke(ctx, "mail_support_reply", { message_id: "all", body: "Oi.", reply_all: true, why: WHY });
    expect(r.type === "result" && r.output.content).toContain("Too many recipients");
    expect(mail.box.state.sent).toEqual([]);
  });
});

describe("twenty-seventh round: the audience lock before a run's row (finding 3, R9)", () => {
  test("a personal agent's send takes the workspace's audience lock before its run's row", async () => {
    await mailbox({}, true);
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    const ctx = await runIn(fx().general.id);
    const { db, seen } = recorded(fx().db);
    const send = (await (m as MailFixture).tools.list(ctx)).find((t) => t.name === "mail_support_send");
    if (!send) throw new Error("no send tool");
    await send.execute({ to: ["boss@acme.com"], subject: "Oi", body: "oi" }, { ...ctx, db });
    const audience = seen.findIndex((q) => q.includes(`audience:${fx().org.id}`));
    const row = seen.findIndex((q) => q.includes("for share"));
    expect(audience).toBeGreaterThanOrEqual(0);
    expect(row).toBeGreaterThan(audience);
  });

  test("a workspace agent's send takes no audience lock across the provider's call (twenty-ninth round, L3)", async () => {
    await mailbox({}, true);
    const ctx = await runIn(fx().general.id);
    const { db, seen } = recorded(fx().db);
    const send = (await (m as MailFixture).tools.list(ctx)).find((t) => t.name === "mail_support_send");
    if (!send) throw new Error("no send tool");
    await send.execute({ to: ["boss@acme.com"], subject: "Oi", body: "oi" }, { ...ctx, db });
    expect(seen.some((q) => q.includes(`audience:${fx().org.id}`))).toBe(false);
  });
});

describe("twenty-seventh round: a hand-over sent to a computer (finding 4, R6)", () => {
  test("a reconnect's resync decides and sends it under the computer's lock", async () => {
    m = await mailSetup();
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
    const ctx = await runIn(fx().general.id);
    await fx()
      .db.insert(schema.browserHandoffs)
      .values({
        orgId: fx().org.id,
        agentId: fx().agent.id,
        runId: ctx.runId,
        machineId: machine.id,
        kind: "ask",
        instructions: "Entre com o código 4210",
        status: "pending",
        expiresAt: new Date(Date.now() + 600_000),
      });
    const { db, seen } = recorded(fx().db);
    const told: { locked: boolean }[] = [];
    const live = createBrowserLive({
      db,
      pubsub: fx().pubsub,
      hub: {
        call: async () => ({}) as never,
        isLocal: () => true,
        sendBrowserHandoff: () => {
          told.push({ locked: seen.some((q) => q.includes(`personal-computer:${machine.id}`)) });
          return true;
        },
      },
    });
    live.hubHooks.connected(machine.id);
    for (let i = 0; i < 100 && told.length === 0; i++) await Bun.sleep(5);
    expect(told).toEqual([{ locked: true }]);
  });
});

describe("twenty-seventh round: an attachment's save (files L2)", () => {
  test("in a channel only the owner reads, which isn't their DM with the agent, it is refused and writes nothing", async () => {
    const { mail } = await mailbox();
    await makePersonal(fx().db, fx().agent.id, fx().owner.id);
    clearCaches();
    withAttachment(mail);
    const solo = await createChannel(fx().db, fx().owner.id, fx().org.id, { name: "so-eu", visibility: "private" });
    const ctx = await runIn(solo.id);
    const r = await invoke(ctx, "mail_support_attachment", { message_id: "f1", attachment_id: "att1" });
    expect(r.type === "result" && r.output.isError).toBe(true);
    expect(await fx().db.select().from(schema.artifacts).where(eq(schema.artifacts.title, "contrato.pdf"))).toEqual([]);
    // Refused before it read the message (twenty-ninth round, R5): nothing reached it.
    expect(await heldReached(fx().db, fx().org.id, ctx.runId)).toBeNull();
  });
});
