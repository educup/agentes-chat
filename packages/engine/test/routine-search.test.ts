import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import {
  agentSearchChannels,
  drainOutbox,
  indexSource,
  insertMessage,
  postPersonMessage,
  reindexOrg,
  removeRoutineSearchInstructions,
  searchVisible,
} from "../src";
import { startRoutineRun } from "../src/routine-room";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine } from "./routine-fixtures";

let f: Fixture;
afterEach(() => f?.close());

test("workspace search finds conversation messages instead of repeated routine instructions", async () => {
  f = await setup();
  const query = "falló la herramienta";
  const prompt = `Busca «${query}» y agrupa cada caso en el informe. Si ${query}, indica cuándo.`;
  const real = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "Ayer falló la herramienta al adjuntar el archivo.",
  });
  const routine = await channelRoutine(f, { prompt });
  const slots = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 0, i + 1)));
  const runs = await f.db
    .insert(schema.routineRuns)
    .values(
      slots.map((at) => ({ orgId: f.org.id, routineId: routine.id, at, trigger: "schedule", status: "starting" })),
    )
    .returning();
  let roomId = "";
  for (const run of runs) {
    const started = await startRoutineRun(f, {
      orgId: f.org.id,
      agentId: f.agent.id,
      body: prompt,
      brain: "model",
      brief: {
        routineId: routine.id,
        routineRunId: run.id,
        name: "Revisión diaria",
        creatorUserId: f.owner.id,
        deliverTo: { channelId: f.general.id, threadId: null },
        access: "act",
        report: "when_new",
        trigger: run.trigger,
        dueAt: run.at.toISOString(),
      },
    });
    if (!started) throw new Error("routine did not start");
    roomId = started.roomId;
  }

  // Older releases wrote the trigger into the conversation's timeline.
  for (const run of runs) {
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: prompt,
      meta: { routineId: routine.id, routineRunId: run.id, routine: { id: routine.id, runId: run.id } },
    });
  }

  const indexJobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(indexJobs.map((job) => job.payload.sourceId)).toEqual([real.id]);
  await drainOutbox(f.db, f.handlers, { skipKinds: Object.keys(f.handlers).filter((kind) => kind !== "search.index") });
  const visibleChannelIds = await agentSearchChannels(f.db, f.org.id, f.agent.id, roomId);
  expect(visibleChannelIds).toEqual(expect.arrayContaining([roomId, f.general.id]));
  const search = { orgId: f.org.id, text: query, visibleChannelIds, limit: 8 };
  const messages = await searchVisible(f, { ...search, kinds: ["message"] });
  expect(messages.map((m) => m.snippet)).toEqual([real.body]);
  expect(messages.map((m) => m.sourceId)).toEqual([real.id]);
  expect((await searchVisible(f, search)).map((m) => m.sourceId)).toEqual([real.id]);
  const byAuthor = await searchVisible(f, { ...search, messages: { authorType: "person" } });
  expect(byAuthor.map((m) => m.sourceId)).toEqual([real.id]);
  expect(await f.db.select().from(schema.searchDocuments)).toHaveLength(1);
});

test("routine search cleanup resumes a failed batch and keeps reports, reminders, and identical messages", async () => {
  f = await setup();
  const home = { orgId: f.org.id, channelId: f.general.id };
  const person = { type: "person", userId: f.owner.id } as const;
  const routine = { id: Bun.randomUUIDv7(), runId: Bun.randomUUIDv7() };
  const legacy = { routine, routineId: routine.id, routineRunId: routine.runId };
  const body = "Falló la herramienta al adjuntar el archivo.";
  const put = async (input: Pick<Parameters<typeof insertMessage>[1], "author" | "meta">) =>
    insertMessage(f.db, { ...home, body, ...input });
  const current = await put({
    author: person,
    meta: {
      routineBrief: {
        routineId: routine.id,
        routineRunId: routine.runId,
        deliverTo: { channelId: f.general.id, threadId: null },
      },
    },
  });
  const older = await put({ author: person, meta: legacy });
  const report = await put({
    author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
    meta: { routine },
  });
  const reminder = await put({ author: person, meta: { ...legacy, reminder: true } });
  const first = await put({ author: person });
  const second = await put({ author: person });
  const index = await f.search.forOrg(f.org.id);
  await index.upsert(
    [current, older, report, reminder, first, second].map((m) => ({
      orgId: m.orgId,
      kind: "message",
      sourceId: m.id,
      body: m.body,
      channelIds: [m.channelId],
      createdAt: m.createdAt,
    })),
  );

  // Force an interruption after the first delete committed but before the second batch can commit.
  await f.db.execute(sql`
    create function interrupt_cleanup() returns trigger language plpgsql as $$
    begin
      if old.source_id = tg_argv[0]::uuid then raise exception 'search row is locked' using errcode = '55P03'; end if;
      return old;
    end;
    $$
  `);
  const [firstInstruction, secondInstruction] = [current.id, older.id].sort();
  await f.db.execute(sql`
    create trigger interrupt_cleanup before delete on search_documents
    for each row execute function interrupt_cleanup(${sql.raw(`'${secondInstruction}'`)})
  `);
  await expect(removeRoutineSearchInstructions(f.db, 1)).rejects.toThrow();
  const [checkpoint] = await f.db.select().from(schema.serverTasks);
  expect(checkpoint?.cursor).toBe(firstInstruction);
  await f.db.execute(sql`drop trigger interrupt_cleanup on search_documents`);

  const expected = [first.id, second.id, report.id, reminder.id].sort();
  await removeRoutineSearchInstructions(f.db, 2);
  await removeRoutineSearchInstructions(f.db, 2);
  const remaining = await f.db.select({ id: schema.searchDocuments.sourceId }).from(schema.searchDocuments);
  expect(remaining.map((m) => m.id).sort()).toEqual(expected);
  // An older build writes after the full scan's cursor has been cleared. Its INSERT omits the marker.
  await index.delete([{ kind: "message", sourceId: first.id }]);
  await f.db.insert(schema.searchDocuments).values(
    [older, first].map((m) => ({
      orgId: m.orgId,
      kind: "message",
      sourceId: m.id,
      channelIds: [m.channelId],
      body: m.body,
      sourceCreatedAt: m.createdAt,
    })),
  );
  expect(
    (await f.db.select().from(schema.searchDocuments))
      .filter((doc) => doc.legacyIndexer)
      .map((doc) => doc.sourceId)
      .sort(),
  ).toEqual([older.id, first.id].sort());
  await removeRoutineSearchInstructions(f.db, 1);
  const afterRollback = await f.db.select().from(schema.searchDocuments);
  expect(afterRollback.map((doc) => doc.sourceId).sort()).toEqual(expected);
  expect(afterRollback.every((doc) => doc.legacyIndexer === null)).toBe(true);

  // Jobs queued by older releases and later full reindexes must never bring either kind back.
  for (const trigger of [current, older]) {
    await indexSource(f, { orgId: f.org.id, kind: "message", sourceId: trigger.id });
  }
  await reindexOrg(f, f.org.id, { kinds: ["message"] });

  const found = await searchVisible(f, {
    ...home,
    text: "falló la herramienta",
    visibleChannelIds: [home.channelId],
    kinds: ["message"],
  });
  expect(found.map((m) => m.sourceId).sort()).toEqual(expected);
  expect(
    await f.db.select().from(schema.serverTasks).where(eq(schema.serverTasks.name, "search-routine-instructions")),
  ).toMatchObject([{ cursor: null }]);
});
