import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import { createAgent, insertMessage } from "../src";
import { cleanDeletedMessage, deleteMessage } from "../src/message-deletion";
import { absorb } from "../src/personal-agents/provenance";
import { ensurePersonalAudience } from "../src/personal-agents/reach";
import { recordRunMessageSources } from "../src/run-message-sources";
import { addMember, type Fixture, makePersonal, setup } from "./fixtures";

/*
 * ADR 0283 phases 2 and 4 integrated into `next` beside the privacy gaps' fixes (#54): message deletion and run-message
 * provenance (`agent_runs.context_message_ids`, the redaction triggers) work on the same messages and runs as phase 2's
 * held store, gate and `agent_runs` triggers. Neither side refuses the other's writes, and a deletion leaves no word.
 */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

/** Bruno's personal agent Pia, with a run in #general held to everyone who reads there. */
async function world() {
  f = await setup();
  const bruno = await addMember(f.db, f.org.id, "member", "bruno");
  const pia = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Pia", handle: "pia", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await makePersonal(f.db, pia.id, bruno.id);
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: bruno.id },
    body: "@pia what did we decide?",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: pia.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: { messages: ["the words it read"] },
    })
    .returning();
  if (!run) throw new Error("no run");
  await ensurePersonalAudience(f.db, run);
  return { f, bruno, pia, run, trigger };
}

test("a personal run's held reply is deleted whole: the gate lets the deletion through and no word stays held", async () => {
  const { f, pia, run } = await world();
  // The run's reply, held to who reads #general (the gate), its words kept out of band, naming its run.
  const reply = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    threadId: run.threadRootId,
    author: { type: "agent", agentId: pia.id, runId: run.id, hop: 1 },
    body: "HELDWORDS we decided to ship",
    meta: { producerRunIds: [run.id] },
  });
  const [stored] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
  expect(stored?.audience).not.toBeNull();
  const [kept] = await f.db.select().from(schema.messageHeldText).where(eq(schema.messageHeldText.messageId, reply.id));
  expect(kept?.body).toContain("HELDWORDS");
  // An administrator deletes it (#54): the meta guards (fixed paths, `producerRunIds` only added to) let a deletion
  // through, and its held words go with it.
  await deleteMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, reply.id);
  await cleanDeletedMessage({ db: f.db }, f.org.id, { id: reply.id, files: [] });
  const [gone] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
  expect(gone?.deletedAt).not.toBeNull();
  expect(
    await f.db.select().from(schema.messageHeldText).where(eq(schema.messageHeldText.messageId, reply.id)),
  ).toEqual([]);
  expect(JSON.stringify(gone)).not.toContain("HELDWORDS");
});

test("a personal run that read a deleted message is redacted by #54's triggers, phase 2's run triggers untouched", async () => {
  const { f, bruno, run } = await world();
  // It read a message (#54's provenance), reached something private (phase 2), and ended.
  const source = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: bruno.id },
    body: "the plan is X",
  });
  await recordRunMessageSources(f.db, { orgId: f.org.id, runId: run.id }, [source.id]);
  await absorb(f.db, f.org.id, run.id, { reached: true });
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
  const [before] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
  // What it read is deleted: the run's context goes (#54's `agent_runs_redact_context`), and phase 2's triggers on
  // the same row (its audience, its taint, its agent fixed) neither refuse it nor change what the run holds.
  await deleteMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, source.id);
  await cleanDeletedMessage({ db: f.db }, f.org.id, { id: source.id, files: [] });
  const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
  expect(after?.contextRedactedAt).not.toBeNull();
  expect(after?.transcript).toBeNull();
  expect(after?.personalReached).toBe(true);
  expect(after?.personalAudience).toEqual(before?.personalAudience ?? null);
});

test("a held no-internet line keeps its outage's key and ids on its row, so its end finds it (upstream sync)", async () => {
  const { f } = await world();
  const machineId = crypto.randomUUID();
  const since = new Date().toISOString();
  const kept = (await f.db.execute(
    sql`select held_meta_redacted(${JSON.stringify({
      noInternet: {
        cause: "lent_offline",
        key: `lent:${machineId}:${since}`,
        computerId: machineId,
        agentId: machineId,
        backAt: since,
      },
      note: "words stay out",
    })}::jsonb) as m`,
  )) as unknown as { rows?: { m: Record<string, unknown> }[] } | { m: Record<string, unknown> }[];
  const row = Array.isArray(kept) ? kept[0] : kept.rows?.[0];
  expect(row?.m).toEqual({
    noInternet: {
      cause: "lent_offline",
      key: `lent:${machineId}:${since}`,
      computerId: machineId,
      agentId: machineId,
      backAt: since,
    },
  });
});
