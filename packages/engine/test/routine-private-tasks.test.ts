import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema } from "@agenteschat/db";
import { createIssue, getIssue, grantScopes, openDm, takeOverRoutine, updateRoutine } from "../src";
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
      background: run.background,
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
  expect(await call(second, "update_issue", { issue: "#1", title: "Changed", status: "done" })).toMatchObject({
    content: "Failed: Issue not found",
    isError: true,
  });
  expect(await getIssue(db, person(owner.id), org.id, { number: 1 })).toMatchObject({
    title: "Survey follow-up",
    status: "todo",
  });
  await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, second.id));

  const sharedRoutine = await channelRoutine(f, { name: "Team survey" });
  const shared = await agentRunRow(f, (await fire(f, sharedRoutine.id, new Date())).agentRunId);
  expect(await call(shared, "list_issues", { issue: "#1" })).toMatchObject({ isError: true });
  expect(await call(shared, "list_issues", { query: "Survey" })).toMatchObject({ content: "No issues." });
});

test.each(["queued", "running"] as const)("a %s routine loses creator-only access on takeover", async (status) => {
  f = await setup({ issueTools: true });
  const { db, org, owner } = f;
  const creator = await addMember(db, org.id, "admin", "Taylor");
  const task = await createIssue(routineDeps(f), person(creator.id), org.id, {
    title: "Personal records",
    audience: only(creator.id),
  });
  const routine = await channelRoutine(f, { target: { type: "dm" } }, creator.id);
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  await db.update(schema.agentRuns).set({ status }).where(eq(schema.agentRuns.id, run.id));
  const input = { issue: `#${task.number}` };
  expect(await call(run, "list_issues", input)).toMatchObject({ content: expect.stringContaining(task.title) });
  await takeOverRoutine(routineDeps(f), owner.id, org.id, routine.id);
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
  expect(await call(run, "list_issues", { query: task.title })).toMatchObject({ content: "No issues." });
});

test("a queued routine rechecks its live destination and the agent's audience and standing", async () => {
  f = await setup({ issueTools: true });
  const { db, org, agent, owner, general } = f;
  const creator = await addMember(db, org.id, "admin", "Sam");
  const task = await createIssue(routineDeps(f), person(creator.id), org.id, {
    title: "Personal schedule",
    audience: only(creator.id),
  });
  const routine = await channelRoutine(f, { target: { type: "dm" } }, creator.id);
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  const input = { issue: `#${task.number}` };
  expect(await call(run, "list_issues", input)).toMatchObject({ content: expect.stringContaining(task.title) });

  await db.update(schema.agents).set({ audienceMode: "people" }).where(eq(schema.agents.id, agent.id));
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
  await db.update(schema.agents).set({ audienceMode: agent.audienceMode }).where(eq(schema.agents.id, agent.id));
  await db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, agent.id));
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
  await db.update(schema.agents).set({ archivedAt: null }).where(eq(schema.agents.id, agent.id));

  await db
    .insert(schema.channelMembers)
    .values({ orgId: org.id, channelId: general.id, userId: creator.id })
    .onConflictDoNothing();
  await updateRoutine(routineDeps(f), owner.id, org.id, routine.id, {
    target: { type: "channel", channelId: general.id },
  });
  expect(await call(run, "list_issues", input)).toMatchObject({ isError: true });
});

test("private routine search counts only visible matches toward its result limit", async () => {
  f = await setup({ issueTools: true });
  const { db, org, owner } = f;
  const other = await addMember(db, org.id, "member", "Drew");
  const title = "Visible inventory match";
  await createIssue(routineDeps(f), person(owner.id), org.id, { title, audience: only(owner.id) });
  await db.insert(schema.issues).values(
    Array.from({ length: 105 }, (_, i) => ({
      orgId: org.id,
      number: i + 2,
      title: `Hidden inventory match ${i}`,
      createdByType: "person" as const,
      createdById: other.id,
      restricted: true,
      audienceUserIds: [other.id],
      updatedAt: new Date(Date.now() + 60_000),
    })),
  );
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  const { result: found, queries } = await countQueries(() => call(run, "list_issues", { query: "inventory match" }));
  expect(found.content).toContain(title);
  expect(found.content).not.toContain("Hidden inventory");
  expect(queries).toBeLessThan(60);
});

test("a comment under the private routine grant doesn't admit the agent or start an assigned task", async () => {
  f = await setup({ issueTools: true });
  const { db, org, owner, agent } = f;
  await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "issues:write" }]);
  const task = await createIssue(routineDeps(f), person(owner.id), org.id, {
    title: "Private assignment",
    audience: only(owner.id),
    assignees: [{ type: "agent", id: agent.id }],
  });
  expect(task.conversation).toBeNull();
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  const note = "The task is on the board.";
  expect(await call(run, "comment_issue", { issue: `#${task.number}`, text: note })).toMatchObject({
    content: `Commented on #${task.number}.`,
  });
  const [stored] = await db.select().from(schema.issues).where(eq(schema.issues.id, task.id));
  expect(stored?.status).toBe("todo");
  expect((await agentRunRow(f, run.id)).issueId).toBeNull();
  if (!stored?.conversationChannelId) throw new Error("the task's conversation is missing");
  const members = await db
    .select()
    .from(schema.channelMembers)
    .where(eq(schema.channelMembers.channelId, stored.conversationChannelId));
  expect(members.some((member) => member.agentId === agent.id)).toBe(false);
  const [message] = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.channelId, stored.conversationChannelId), eq(schema.messages.body, note)));
  expect(message?.meta).toMatchObject({ routineScopedComment: true });
});

test("a task detail names a prerequisite only when the routine can read it", async () => {
  f = await setup({ issueTools: true });
  const { org, owner } = f;
  const other = await addMember(f.db, org.id, "member", "Lee");
  const create = (title: string, userId: string, afterIssueId?: string) =>
    createIssue(routineDeps(f), person(owner.id), org.id, { title, audience: only(userId), afterIssueId });
  const hidden = await create("Hidden prerequisite", other.id);
  const visible = await create("Visible prerequisite", owner.id);
  const task = await create("Inventory follow-up", owner.id, hidden.id);
  const own = await create("Another inventory follow-up", owner.id, visible.id);
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);

  const hiddenDetail = await call(run, "list_issues", { issue: `#${task.number}` });
  expect(hiddenDetail.content).toContain(task.title);
  expect(hiddenDetail.content).not.toContain(`Comes after #${hidden.number}`);
  const visibleDetail = await call(run, "list_issues", { issue: `#${own.number}` });
  expect(visibleDetail.content).toContain(`Comes after #${visible.number}`);
});

test("a queued routine can read a private task only while its creator and agent still share the report DM", async () => {
  f = await setup({ issueTools: true });
  const { db, org, agent } = f;
  const creator = await addMember(db, org.id, "admin", "Morgan");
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
