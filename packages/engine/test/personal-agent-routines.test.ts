import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { createAgent, createChannel, createRoutine, listRoutines, updateRoutine } from "../src";
import { PERSONAL_LIMITS } from "../src/personal-agents/manage";
import { ownerDmKey } from "../src/personal-agents/reach";
import { routineBriefOf } from "../src/routine-brief";
import { addMember, type Fixture, setup } from "./fixtures";
import { agentRunRow, channelRoutine, fire, routineDeps, routineRow } from "./routine-fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function scenario() {
  const w = await setup();
  fixture = w;
  const owner = await addMember(w.db, w.org.id, "member", "Taylor");
  const agent = await createAgent(
    w.db,
    owner.id,
    w.org.id,
    {
      name: "Robin",
      handle: "robin",
      scope: "personal",
    },
    { model: "claude-sonnet-5-5" },
  );
  return { w, owner, agent };
}

test("only the owner manages a personal agent's chat routines and shared sources require permission", async () => {
  const { w, owner, agent } = await scenario();
  await w.db.insert(schema.channelMembers).values({ orgId: w.org.id, channelId: w.general.id, userId: owner.id });
  await w.db
    .update(schema.agents)
    .set({ reach: { channels: { mode: "some", ids: [w.general.id] }, dms: { mode: "mentioned" } } })
    .where(eq(schema.agents.id, agent.id));
  const deps = routineDeps(w);
  for (const event of ["chat.message", "chat.reaction"] as const) {
    const routine = await createRoutine(deps, owner.id, w.org.id, {
      agentId: agent.id,
      name: event,
      prompt: "Summarize the update.",
      target: { type: "dm" },
      trigger: {
        type: "event",
        event,
        chat: { channelIds: [w.general.id], ...(event === "chat.reaction" ? { emojis: ["👍"] } : {}) },
      },
    });
    expect(routine.trigger).toMatchObject({ event });
    expect(await listRoutines(w.db, w.owner.id, w.org.id)).toEqual([]);
    await expect(updateRoutine(deps, w.owner.id, w.org.id, routine.id, { name: "Outside edit" })).rejects.toThrow();
    expect(await updateRoutine(deps, owner.id, w.org.id, routine.id, { name: "Owner edit" })).toMatchObject({
      name: "Owner edit",
    });
  }
  await expect(
    createRoutine(deps, owner.id, w.org.id, {
      agentId: agent.id,
      prompt: "Summarize the message.",
      target: { type: "dm" },
      trigger: { type: "event", event: "telegram.message" },
    }),
  ).rejects.toMatchObject({ code: "personal_agent.shared_source" });
});

test("a scheduled report moves to the owner's DM after the owner leaves its channel", async () => {
  const { w, owner, agent } = await scenario();
  const channel = await createChannel(w.db, w.owner.id, w.org.id, {
    name: "project",
    visibility: "private",
    members: [{ userId: owner.id }],
  });
  const routine = await channelRoutine(
    w,
    { agentId: agent.id, target: { type: "channel", channelId: channel.id } },
    owner.id,
  );
  await w.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, channel.id), eq(schema.channelMembers.userId, owner.id)));
  const fired = await fire(w, routine.id, new Date(), "schedule");
  expect(fired.agentRunId).toBeString();
  const run = await agentRunRow(w, fired.agentRunId);
  if (!run.triggerMessageId) throw new Error("Expected a routine brief");
  const [briefMessage] = await w.db.select().from(schema.messages).where(eq(schema.messages.id, run.triggerMessageId));
  const [dm] = await w.db
    .select()
    .from(schema.channels)
    .where(eq(schema.channels.dmKey, ownerDmKey(owner.id, agent.id)));
  expect(dm?.id).toBeString();
  expect(routineBriefOf(briefMessage?.meta ?? {})).toMatchObject({
    deliverTo: { channelId: dm?.id, threadId: null },
    movedFromChannelId: channel.id,
  });
});

test("concurrent routine creation respects the owner's cap across agents", async () => {
  const { w, owner, agent } = await scenario();
  const another = await createAgent(
    w.db,
    owner.id,
    w.org.id,
    {
      name: "Finch",
      handle: "finch",
      scope: "personal",
    },
    { model: "claude-sonnet-5-5" },
  );
  const input = { agentId: agent.id, target: { type: "dm" as const } };
  const first = await channelRoutine(w, input, owner.id);
  const { id: _id, ...row } = await routineRow(w, first.id);
  await w.db.insert(schema.routines).values(
    Array.from({ length: PERSONAL_LIMITS.routines - 2 }, (_, i) => ({
      ...row,
      name: `Routine ${i + 2}`,
    })),
  );
  const next = { ...input, agentId: another.id };
  const results = await Promise.allSettled([channelRoutine(w, next, owner.id), channelRoutine(w, next, owner.id)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: { code: "personal_agent.routine_limit" },
  });
});
