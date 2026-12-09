import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { createIssue, getIssue, grantScopes, openDm } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { agentRunRow, channelRoutine, fire, routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });
const only = (...userIds: string[]) => ({ mode: "people" as const, userIds });

async function call(run: Awaited<ReturnType<typeof agentRunRow>>, name: string, input: Record<string, unknown>) {
  const outcome = await f.tools?.invoke(
    {
      db: f.db,
      orgId: run.orgId,
      agentId: run.agentId,
      channelId: run.channelId,
      runId: run.id,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    },
    { toolUseId: crypto.randomUUID(), name, input },
  );
  if (outcome?.type !== "result") throw new Error(`expected tool result, got ${outcome?.type}`);
  return outcome.output;
}

test("a DM routine finds and comments on its earlier private task and finds the creator's own private tasks", async () => {
  f = await setup({ issueTools: true });
  const { db, org, owner, agent } = f;
  await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "issues:write" }]);
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  const first = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  expect(await call(first, "create_issue", { title: "Survey follow-up", visible_to: "requester" })).toMatchObject({
    content: expect.stringContaining("Created #1"),
  });
  const stored = await getIssue(db, person(owner.id), org.id, { number: 1 });
  expect(stored.audience).toEqual({ ...only(owner.id), channelId: null });
  await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, first.id));

  const other = await addMember(db, org.id, "member", "Robin");
  for (const [title, audience] of [
    ["Survey creator notes", only(owner.id)],
    ["Survey unrelated", only(other.id)],
    ["Survey shared private notes", only(owner.id, other.id)],
  ] as const) {
    await createIssue(routineDeps(f), person(owner.id), org.id, { title, audience });
  }

  const second = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  expect(await call(second, "list_issues", { issue: "#1" })).toMatchObject({
    content: expect.stringContaining("Survey follow-up"),
  });
  const result = await call(second, "list_issues", { query: "Survey" });
  expect(result.content).toContain("Survey follow-up");
  expect(result.content).toContain("Survey creator notes");
  expect(result.content).not.toContain("Survey unrelated");
  expect(result.content).not.toContain("Survey shared private notes");
  expect(await call(second, "comment_issue", { issue: "#1", text: "Already tracked." })).toMatchObject({
    content: "Commented on #1.",
  });
  await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, second.id));

  const sharedRoutine = await channelRoutine(f, { name: "Team survey" });
  const shared = await agentRunRow(f, (await fire(f, sharedRoutine.id, new Date())).agentRunId);
  expect(await call(shared, "list_issues", { issue: "#1" })).toMatchObject({ isError: true });
  expect(await call(shared, "list_issues", { query: "Survey" })).toMatchObject({ content: "No issues." });
});

test("a queued routine can read a private task only while its creator and agent still share the report DM", async () => {
  f = await setup({ issueTools: true });
  const { db, org, agent } = f;
  const creator = await addMember(db, org.id, "member", "Morgan");
  const another = await addMember(db, org.id, "member", "Casey");
  const task = await createIssue(routineDeps(f), person(creator.id), org.id, {
    title: "Private inventory",
    audience: only(creator.id),
  });
  const dm = await openDm(db, creator.id, org.id, { agentId: agent.id });
  const routine = await channelRoutine(f, { target: { type: "dm" } }, creator.id);
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  const input = { issue: `#${task.number}` };
  expect(run.status).toBe("queued");
  expect(await call(run, "list_issues", input)).toMatchObject({ content: expect.stringContaining(task.title) });

  const [added] = await db
    .insert(schema.channelMembers)
    .values({ orgId: org.id, channelId: dm.id, userId: another.id })
    .returning({ id: schema.channelMembers.id });
  if (!added) throw new Error("missing extra DM member");
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
  await db.delete(schema.channelMembers).where(eq(schema.channelMembers.id, added.id));

  await db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, dm.id), eq(schema.channelMembers.agentId, agent.id)));
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
  await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: dm.id, agentId: agent.id });

  await db
    .delete(schema.organizationMembers)
    .where(and(eq(schema.organizationMembers.orgId, org.id), eq(schema.organizationMembers.userId, creator.id)));
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
});
