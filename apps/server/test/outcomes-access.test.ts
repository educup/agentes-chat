import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { createAgent, insertMessage } from "@agenteschat/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

test("outcomes quote a conversation only to who reads it; the rest keep kind and polarity", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const [dm] = await t.db
    .insert(schema.channels)
    .values({ orgId, name: "dm-other", kind: "dm", visibility: "private" })
    .returning();
  await t.db.insert(schema.outcomes).values([
    {
      orgId,
      agentId,
      kind: "query",
      polarity: "positive",
      subject: "payroll",
      summary: "salary late",
      source: "tool",
      channelId: dm?.id,
    },
    {
      orgId,
      agentId,
      kind: "deploy",
      polarity: "positive",
      subject: "app",
      summary: "shipped",
      source: "tool",
      channelId,
    },
  ]);
  const res = await owner(`/api/app/organizations/${orgId}/outcomes?agentId=${agentId}`);
  const { outcomes } = (await res.json()) as { outcomes: { kind: string; subject: string; summary: string }[] };
  expect(outcomes.find((o) => o.kind === "query")).toMatchObject({ subject: "", summary: "" });
  expect(outcomes.find((o) => o.kind === "deploy")).toMatchObject({ subject: "app", summary: "shipped" });
});

test("workspace usage viewers only see outcomes from their own personal agents", async () => {
  const admin = browser(t);
  await signUp(admin, "admin@example.com");
  const { orgId, channelId, agentId } = await seedOrg(admin);
  const owner = await joinByInvitation(t, admin, orgId, "owner@example.com");
  const [user] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
  if (!user) throw new Error("Missing invited owner");
  const dot = await createAgent(
    t.db,
    user.id,
    orgId,
    { name: "Dot", handle: "dot", scope: "personal" },
    {
      model: "claude-sonnet-5-5",
    },
  );
  const trigger = await insertMessage(t.db, {
    orgId,
    channelId,
    author: { type: "person", userId: user.id },
    body: "Private outcome fixture",
  });
  const [run] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId: dot.id,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("Missing personal run");
  const base = { orgId, channelId, kind: "query", polarity: "positive", source: "tool" };
  await t.db.insert(schema.outcomes).values([
    { ...base, agentId, subject: "workspace" },
    { ...base, agentId: dot.id, subject: "personal agent" },
    { ...base, runId: run.id, subject: "personal run" },
  ]);
  const path = `/api/app/organizations/${orgId}/outcomes`;
  const workspace = await admin(path);
  expect(workspace.status).toBe(200);
  expect(await workspace.json()).toMatchObject({
    outcomes: [expect.objectContaining({ agentId, subject: "workspace" })],
  });
  const mine = await owner(`${path}?agentId=${dot.id}`);
  expect(mine.status).toBe(200);
  expect(await mine.json()).toMatchObject({
    outcomes: [expect.objectContaining({ agentId: dot.id, subject: "personal agent" })],
  });
});
