import { afterEach, describe, expect, test } from "bun:test";
import { channelTopic, orgTopic, userTopic } from "@agenteschat/adapters";
import { and, eq, schema, sql } from "@agenteschat/db";
import { runMigration } from "@agenteschat/db/testing";
import { customModelId, ProviderError } from "@agenteschat/providers";
import {
  activeRunsIn,
  addChannelMember,
  addRunStep,
  admitCodeMembers,
  agentSkillList,
  agentSkillSuggestions,
  agentStatuses,
  agentsByHandle,
  agentsLike,
  announceAgentStatus,
  announceRemovedMachine,
  answerQuestion,
  approverIds,
  archiveAgent,
  assessThread,
  assignHandle,
  type ChannelEvent,
  cancelRun,
  channelActivityForViewers,
  checkInstructionConflicts,
  checkTeamAction,
  computerDriving,
  computerQueue,
  continueRun,
  correctAgentMessage,
  createAgent,
  createCalendarEvent,
  createChatToolSource,
  createContextToolSource,
  createFollowUpToolSource,
  createIssue,
  createSkillAsAgent,
  createTalker,
  createWikiToolSource,
  currentHandles,
  decideApproval,
  decideApprovals,
  deleteAccount,
  deleteAgent,
  deleteContextItem,
  deleteMessage,
  describeSkill,
  drainOutbox,
  editAgent,
  editContextItem,
  ensurePeriodSummary,
  ensureRightHand,
  ensureThreadSummary,
  exportBundle,
  findMember,
  getAgentBrain,
  getAgentComputer,
  getApproval,
  getIssue,
  getMessage,
  getRun,
  getSkill,
  hiddenActiveRunsIn,
  indexSource,
  insertMessage,
  listAgentMemoryRows,
  listApprovals,
  listAudit,
  listContextItems,
  listFormerAgents,
  listIssueActivity,
  listMachines,
  listMessageReactions,
  listMessages,
  listOrgMemoryRows,
  listPins,
  listRuns,
  listSkills,
  listWorkingRuns,
  loadTeam,
  markThreadConfidential,
  openConsultationsIn,
  openDm,
  orgAiStatus,
  PERSONAL_LIMITS,
  pinMessage,
  postPersonMessage,
  proposeChange,
  publishApproval,
  recordAudit,
  recordOutcome,
  recordSkillUse,
  recordTeamAction,
  reflectThread,
  removeMember,
  requireAgentDetails,
  requireBrowserAccess,
  requireBrowserControl,
  routeMessage,
  saveSkill,
  searchVisible,
  setAgentAudience,
  setAgentBrain,
  setAgentComputerTarget,
  setAgentEditors,
  setPersonalAgentHold,
  setWorkIssueState,
  skillHistory,
  skillRecentUses,
  standingJudge,
  standingRefusal,
  stopChecksSettled,
  taskManager,
  taskSteps,
  triageSnapshot,
  triesToChangePermissions,
  unarchiveAgent,
  undoMessageActions,
  updateAgent,
  updateChannel,
  updateMyProfile,
  updateOrgSettings,
  withMessageDetails,
} from "../src";
import { checkAsked } from "../src/context/asked";
import { renderSteered } from "../src/live-steer";
import { addMember, type Fixture, makeAdmin, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { provePrivacy } from "./personal-privacy";

const privacy = provePrivacy(import.meta.path);

let f: Fixture;
afterEach(() => f?.close());

const MODEL = { model: "claude-sonnet-5-5" };

/** A member of the workspace with their own handle, in #general. */
async function member(name: string, role: "member" | "admin" = "member") {
  const user = await addMember(f.db, f.org.id, role, name);
  await assignHandle(f.db, f.org.id, user.id);
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: user.id });
  return user;
}

/** `userId`'s own personal agent. */
const personal = (userId: string, name: string, handle: string) =>
  createAgent(f.db, userId, f.org.id, { name, handle, scope: "personal" }, MODEL);

/** A workspace agent the owner (an admin) makes. */
const workspaceAgent = (name: string, handle: string) =>
  createAgent(f.db, f.owner.id, f.org.id, { name, handle, credentialId: f.credential.id }, MODEL);

const post = (userId: string, body: string, channelId = f.general.id, threadId?: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, channelId, { body, threadId });

const runsOf = (agentId: string) => f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, agentId));

const agentRow = async (id: string) => (await f.db.select().from(schema.agents).where(eq(schema.agents.id, id)))[0];

const codeOf = (p: Promise<unknown>) => p.then(() => "none").catch((e: { code?: string }) => e.code ?? "?");

const notesOf = (userId: string) =>
  f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.kind, "personal_agent")));

const sharedTestSkill = () =>
  saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, f.owner.id, f.org.id, {
    name: "weekly-report",
    description: "Prepare the weekly report",
    body: "Summarize the week's completed work.",
    metadata: {},
    source: "manual",
  });

test("shared skill lists and history exclude personal activity for other members", async () => {
  f = await setup();
  const owner = await member("bia");
  const dot = await personal(owner.id, "Dot", "dot");
  const skill = await sharedTestSkill();
  await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: dot.id, skillId: skill.id });
  await recordSkillUse(f.db, { orgId: f.org.id, agentId: f.agent.id }, skill.id);
  await recordSkillUse(f.db, { orgId: f.org.id, agentId: dot.id }, skill.id);
  await f.db.insert(schema.agentActions).values({
    orgId: f.org.id,
    agentId: dot.id,
    channelId: f.general.id,
    kind: "skill.updated",
    targetType: "skill",
    targetId: skill.id,
    after: { body: "Private change" },
    undoableUntil: new Date(),
  });
  await f.db
    .update(schema.skills)
    .set({
      ownerAgentId: dot.id,
      version: 2,
      lastUpdate: {
        from: { version: 1, body: "Earlier text.", description: "Earlier description.", metadata: {} },
        version: 2,
        at: new Date().toISOString(),
        agentId: dot.id,
      },
    })
    .where(eq(schema.skills.id, skill.id));
  expect((await listSkills(f.db, f.owner.id, f.org.id)).find((s) => s.id === skill.id)).toMatchObject({
    agentIds: [],
    weekUses: 2,
    ownerAgentId: null,
    lastUpdate: null,
  });
  expect(await getSkill(f.db, f.owner.id, f.org.id, skill.id)).toMatchObject({ ownerAgentId: null, lastUpdate: null });
  expect(await getSkill(f.db, owner.id, f.org.id, skill.id)).toMatchObject({
    ownerAgentId: dot.id,
    lastUpdate: { agentId: dot.id },
  });
  expect((await listSkills(f.db, owner.id, f.org.id)).find((s) => s.id === skill.id)?.agentIds).toEqual([dot.id]);
  expect((await skillRecentUses(f.db, f.owner.id, f.org.id, skill.id)).map((s) => s.agentId)).toEqual([f.agent.id]);
  expect((await skillRecentUses(f.db, owner.id, f.org.id, skill.id)).map((s) => s.agentId)).toContain(dot.id);
  expect((await skillHistory(f.db, skill, f.org.id, f.owner.id)).map((e) => e.by?.id)).not.toContain(dot.id);
  expect((await skillHistory(f.db, skill, f.org.id, owner.id)).map((e) => e.by?.id)).toContain(dot.id);
  const hidden = await codeOf(agentSkillList(f.db, f.owner.id, f.org.id, dot.id));
  expect(hidden).toBe(await codeOf(agentSkillList(f.db, f.owner.id, f.org.id, crypto.randomUUID())));
  expect(hidden).not.toBe("none");
});

test("personal skill suggestions neither expose cached conversation details nor use the shared model", async () => {
  f = await setup();
  const owner = await member("bia");
  const dot = await personal(owner.id, "Dot", "dot");
  const skill = await sharedTestSkill();
  await f.db
    .update(schema.agents)
    .set({ skillSuggestions: { at: new Date().toISOString(), items: [{ skillId: skill.id, why: "Private request" }] } })
    .where(eq(schema.agents.id, dot.id));
  expect(await agentSkillSuggestions(f.context, owner.id, f.org.id, dot.id)).toEqual([]);
  const hidden = await codeOf(agentSkillSuggestions(f.context, f.owner.id, f.org.id, dot.id));
  expect(hidden).toBe(await codeOf(agentSkillSuggestions(f.context, f.owner.id, f.org.id, crypto.randomUUID())));
  expect(hidden).not.toBe("none");
});

describe("a personal agent's scope (ADR 0283 §1, §2)", () => {
  test("any member makes one for themselves: owner only, never consulted, nobody edits it but them", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    expect(dot).toMatchObject({
      scope: "personal",
      ownerUserId: bruno.id,
      ownerRoleId: null,
      audienceMode: "owner",
      consultable: false,
      planForOthers: false,
      editorUserIds: [],
      editorRoleIds: [],
    });
  });

  test("the workspace's switch turned off refuses new ones and holds the ones there", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, personalAgents: { enabled: false } })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { personalAgents: { enabled: false } } });
    expect(await codeOf(personal(bruno.id, "Echo", "echo"))).toBe("personal_agent.disabled");
    expect((await standingRefusal(f.db, f.org.id, dot.id))?.code).toBe("agent.paused");
  });

  test("its owner-only fields are refused by code and by the database", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    const everyone = { mode: "everyone" as const, userIds: [], roleIds: [] };
    expect(await codeOf(setAgentAudience(f.db, bruno.id, f.org.id, dot.id, everyone))).toBe(
      "personal_agent.owner_only",
    );
    expect(
      await codeOf(setAgentEditors(f.db, bruno.id, f.org.id, dot.id, { userIds: [f.owner.id], roleIds: [] })),
    ).toBe("personal_agent.owner_only");
    expect(await codeOf(editAgent({ db: f.db }, bruno.id, f.org.id, dot.id, { audience: everyone }))).toBe(
      "personal_agent.owner_only",
    );
    // An admin manages no one's personal agent: not even its name.
    expect(await codeOf(updateAgent(f.db, f.owner.id, f.org.id, dot.id, { name: "Hacked" }))).toBe("forbidden");
    // No transfer: its owner can't hand it over either.
    expect(await codeOf(updateAgent(f.db, bruno.id, f.org.id, dot.id, { ownerUserId: f.owner.id }))).toBe("forbidden");
    // Its owner renames it.
    expect((await updateAgent(f.db, bruno.id, f.org.id, dot.id, { name: "Dottie" })).name).toBe("Dottie");
    // And changes its look (ADR 0283 §2, `editAgent`'s appearance); an admin doesn't.
    const look = { color: "teal" as const, eyes: "happy" as const };
    expect((await editAgent({ db: f.db }, bruno.id, f.org.id, dot.id, { appearance: look })).appearance).toMatchObject(
      look,
    );
    expect(await codeOf(editAgent({ db: f.db }, f.owner.id, f.org.id, dot.id, { appearance: look }))).toBe("forbidden");
    // The check constraint holds even a write that skips the code.
    const widened = f.db.execute(sql`update agents set audience_mode = 'everyone' where id = ${dot.id}::uuid`);
    expect(await widened.then(() => "saved").catch(() => "refused")).toBe("refused");
    const consulted = f.db.execute(sql`update agents set consultable = true where id = ${dot.id}::uuid`);
    expect(await consulted.then(() => "saved").catch(() => "refused")).toBe("refused");
  });

  test("a member sets no admin's settings and no named workspace key on it", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const keyed = createAgent(
      f.db,
      bruno.id,
      f.org.id,
      { name: "Dot", handle: "dot", scope: "personal", credentialId: f.credential.id },
      MODEL,
    );
    expect(await codeOf(keyed)).toBe("personal_agent.workspace_key");
    const forOthers = createAgent(
      f.db,
      bruno.id,
      f.org.id,
      { name: "Dot", handle: "dot", scope: "personal", ownerUserId: f.owner.id },
      MODEL,
    );
    expect(await codeOf(forOthers)).toBe("personal_agent.owner_only");
    const budget = createAgent(
      f.db,
      bruno.id,
      f.org.id,
      { name: "Dot", handle: "dot", scope: "personal", monthlyBudgetNanoUsd: 1 },
      MODEL,
    );
    expect(await codeOf(budget)).toBe("forbidden");
  });

  test("limits: 20 made a day, 25 live", async () => {
    f = await setup();
    const bruno = await member("bruno");
    for (let i = 0; i < PERSONAL_LIMITS.perDay; i++) await personal(bruno.id, `A${i}`, `a${i}`);
    expect(await codeOf(personal(bruno.id, "Late", "late"))).toBe("personal_agent.daily_limit");
    // Made before today: the live count is what stops the next one.
    await f.db.execute(sql`update agents set created_at = now() - interval '2 days' where owner_user_id = ${bruno.id}`);
    for (let i = PERSONAL_LIMITS.perDay; i < PERSONAL_LIMITS.perPerson; i++) await personal(bruno.id, `A${i}`, `a${i}`);
    await f.db.execute(sql`update agents set created_at = now() - interval '2 days' where owner_user_id = ${bruno.id}`);
    expect(await codeOf(personal(bruno.id, "More", "more"))).toBe("personal_agent.limit");
  });
});

describe("handles in two namespaces (ADR 0283 §3)", () => {
  test("two owners each have their @dot; one owner can't have two", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const carla = await member("carla");
    await personal(bruno.id, "Dot", "dot");
    await personal(carla.id, "Dot", "dot");
    const again = personal(bruno.id, "Dot", "dot").catch((e) => e);
    expect(await again).toMatchObject({ code: "agent.handle_taken", params: { suggestion: "dot-2" } });
  });

  test("a person's, a workspace agent's (now or before) and an everyone word are refused", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const scout = await workspaceAgent("Scout", "scout");
    await updateAgent(f.db, f.owner.id, f.org.id, scout.id, { handle: "ranger" });
    for (const taken of ["ana", "bruno", "dev", "scout", "ranger", "todos", "everyone"]) {
      expect(await codeOf(personal(bruno.id, "X", taken))).toBe("agent.handle_taken");
    }
  });

  test("a personal handle never blocks the shared namespace: the workspace agent takes it, the personal one moves", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    const before = await post(bruno.id, "@dot before ceding");
    const team = await workspaceAgent("Dot", "dot");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: team.id });
    expect(team.handle).toBe("dot");
    const moved = await agentRow(dot.id);
    expect(moved?.handle).toBe("dot-2");
    expect(moved?.previousHandles).toEqual([]);
    expect(moved?.cededHandles).toEqual(["dot"]);
    expect((await getMessage(f.db, f.org.id, before.id))?.mentionedAgentIds).toEqual([dot.id]);
    expect(await currentHandles(f.db, f.org.id, ["dot"], bruno.id)).toEqual(["dot"]);
    expect((await post(bruno.id, "@dot after ceding")).mentionedAgentIds).toEqual([team.id]);
    const [note] = await notesOf(bruno.id);
    expect(note?.latest).toMatchObject({ reason: "handle_ceded", title: "dot-2", detail: "dot" });
    // Whoever took it learns nothing: no note for them.
    expect(await notesOf(f.owner.id)).toHaveLength(0);
    const [audit] = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.action, "agent.handle_ceded"), eq(schema.auditLog.targetId, dot.id)));
    expect(audit?.details).toEqual({ from: "dot", to: "dot-2" });
  });

  test("a ceded handle stays historical after a person releases it", async () => {
    f = await setup();
    const owner = await member("owner");
    const person = await member("person");
    const dot = await personal(owner.id, "Dot", "dot");
    await updateAgent(f.db, owner.id, f.org.id, dot.id, { handle: "dot-now" });
    expect((await post(owner.id, "@dot before ceding")).mentionedAgentIds).toEqual([dot.id]);
    await updateMyProfile(f.db, person.id, f.org.id, { handle: "dot" });
    await updateMyProfile(f.db, person.id, f.org.id, { handle: "person-new" });
    const moved = await agentRow(dot.id);
    expect(moved?.previousHandles).toEqual([]);
    expect(moved?.cededHandles).toEqual(["dot"]);
    expect((await post(owner.id, "@dot after release")).mentionedAgentIds).toEqual([]);
  });

  test("the ceded-handle migration recovers history and removes legacy aliases", async () => {
    f = await setup();
    const owner = await member("owner");
    const agent = await personal(owner.id, "Dot", "dot-now");
    await f.db
      .update(schema.agents)
      .set({ previousHandles: ["dot", "dot-other"] })
      .where(eq(schema.agents.id, agent.id));
    await recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "system", id: null },
      action: "agent.handle_ceded",
      target: { type: "agent", id: agent.id },
      details: { from: "dot", to: "dot-now" },
    });
    await f.db.execute(sql`alter table agents drop column ceded_handles`);
    await runMigration(f.db, "personal_agent_ceded_handles");
    const updated = await agentRow(agent.id);
    expect(updated?.previousHandles).toEqual(["dot-other"]);
    expect(updated?.cededHandles).toEqual(["dot"]);
  });

  test("a workspace agent renamed onto it, a person's new handle and a newcomer's handle move it too", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const echo = await personal(bruno.id, "Echo", "echo");
    const max = await personal(bruno.id, "Max", "max");
    const carla = await personal(bruno.id, "Carla bot", "carla");
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { handle: "echo" });
    await updateMyProfile(f.db, f.owner.id, f.org.id, { handle: "max" });
    // A newcomer named Carla gets @carla: the personal one moves.
    await member("carla");
    expect((await agentRow(echo.id))?.handle).toBe("echo-2");
    expect((await agentRow(max.id))?.handle).toBe("max-2");
    expect((await agentRow(carla.id))?.handle).toBe("carla-2");
  });

  test("a person's handle is never refused for a personal agent's sake", async () => {
    f = await setup();
    const bruno = await member("bruno");
    await personal(bruno.id, "Zed", "zed");
    // Another member asks for it: they get it, with no word of the personal agent.
    const me = await updateMyProfile(f.db, f.owner.id, f.org.id, { handle: "zed" });
    expect(me.handle).toBe("zed");
  });
});

describe("mentions by writer (ADR 0283 §4)", () => {
  test("@dot names the writer's own: stored by id, it wakes it; nobody else's", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const carla = await member("carla");
    const daniel = await member("daniel");
    const brunos = await personal(bruno.id, "Dot", "dot");
    const carlas = await personal(carla.id, "Dot", "dot");

    const fromBruno = await post(bruno.id, "@dot resume o canal");
    expect(fromBruno.mentionedAgentIds).toEqual([brunos.id]);
    expect(await runsOf(brunos.id)).toHaveLength(1);

    const fromCarla = await post(carla.id, "@dot e você?");
    expect(fromCarla.mentionedAgentIds).toEqual([carlas.id]);

    // Someone with no @dot: plain text, nothing says one exists.
    const fromDaniel = await post(daniel.id, "@dot oi");
    expect(fromDaniel.mentionedAgentIds).toEqual([]);
    expect(await runsOf(brunos.id)).toHaveLength(1);
    expect(await runsOf(carlas.id)).toHaveLength(1);
  });

  test("an old handle of the writer's own names it; nobody else's old handle does", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const carla = await member("carla");
    const dot = await personal(bruno.id, "Dot", "dot");
    await updateAgent(f.db, bruno.id, f.org.id, dot.id, { handle: "dottie" });
    expect(await currentHandles(f.db, f.org.id, ["dot"], bruno.id)).toEqual(["dottie"]);
    expect(await currentHandles(f.db, f.org.id, ["dot"], carla.id)).toEqual(["dot"]);
    expect(await currentHandles(f.db, f.org.id, ["dot"])).toEqual(["dot"]);
    expect((await post(bruno.id, "@dot oi")).mentionedAgentIds).toEqual([dot.id]);
    expect((await post(carla.id, "@dot oi")).mentionedAgentIds).toEqual([]);
  });

  test("an agent's text never names a personal agent", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    const said = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "@dot veja isto",
    });
    expect(said.mentionedAgentIds).toEqual([]);
    expect(await runsOf(dot.id)).toHaveLength(0);
  });

  test("a confidential thread never wakes it", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    const root = await post(bruno.id, "o fio");
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
    );
    const inside = await post(bruno.id, "@dot leia", f.general.id, root.id);
    expect(inside.mentionedAgentIds).toEqual([]);
    expect(await runsOf(dot.id)).toHaveLength(0);
  });

  test("tools, a run's team and imports read the shared namespace only", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    const found = await agentsByHandle(f.db, f.org.id, ["@dot", "  @dev  "]);
    expect(found.rows.map((r) => r.id)).toEqual([f.agent.id]);
    expect((await loadTeam(f.db, f.org.id)).map((a) => a.id)).not.toContain(dot.id);
  });
});

describe("what it costs the workspace (ADR 0283 §8)", () => {
  test("nothing: on the API it thinks only while the admins lend the workspace's key", async () => {
    f = await setup({ reply: () => ({ chunks: ["Feito."] }) });
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    await post(bruno.id, "@dot resume");
    await drainOutbox(f.db, f.handlers);
    const [refused] = await runsOf(dot.id);
    expect(refused?.status).toBe("failed");
    expect(refused?.error).toBe("no_ai");
    expect(f.provider.calls).toHaveLength(0);

    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, personalAgents: { workspaceKey: true } })
      .onConflictDoUpdate({
        target: schema.organizationSettings.orgId,
        set: { personalAgents: { workspaceKey: true } },
      });
    await post(bruno.id, "@dot de novo");
    await drainOutbox(f.db, f.handlers);
    const runs = await runsOf(dot.id);
    expect(runs.map((r) => r.status).sort()).toEqual(["done", "failed"]);
  });
});

describe("the router and @todos never pick it (ADR 0283 §4)", () => {
  test("even with a membership row it is no candidate, and @todos leaves it out", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const dot = await personal(bruno.id, "Dot", "dot");
    // A row that should never exist (a personal agent belongs to no channel), written directly to prove the filter.
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: dot.id });
    const message = await post(bruno.id, "alguém pode ajudar?");
    const routed = await routeMessage(
      {
        db: f.db,
        strategy: {
          name: "all",
          async decide(input) {
            return { agents: input.candidates.map((c) => ({ agentId: c.agentId, score: 1 })), needsAgent: 1 };
          },
        },
        policy: { minScore: 0.1, maxAgents: 5, maxHops: 3 },
      },
      { orgId: f.org.id, messageId: message.id },
    );
    expect(routed.runs.map((r) => r.agentId)).not.toContain(dot.id);
    const everyone = await post(bruno.id, "@todos bom dia");
    expect(everyone.mentionedAgentIds).not.toContain(dot.id);
  });
});

describe("admins hold and delete it, never manage it (ADR 0283 §9)", () => {
  test("an admin holds it: it starts nothing, its owner is told and can't lift it", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const carla = await member("carla");
    const dot = await personal(bruno.id, "Dot", "dot");
    expect(await codeOf(setPersonalAgentHold({ db: f.db }, carla.id, f.org.id, dot.id, true))).toBe("not_found");
    expect(await codeOf(setPersonalAgentHold({ db: f.db }, bruno.id, f.org.id, dot.id, true))).toBe("forbidden");
    const held = await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, dot.id, true);
    expect(held.heldBy).toBe(f.owner.id);
    expect((await standingRefusal(f.db, f.org.id, dot.id))?.code).toBe("agent.paused");
    expect(await codeOf(setPersonalAgentHold({ db: f.db }, bruno.id, f.org.id, dot.id, false))).toBe("forbidden");
    expect((await notesOf(bruno.id)).map((n) => n.latest)).toEqual([expect.objectContaining({ reason: "held" })]);
    await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, dot.id, false);
    expect(await standingRefusal(f.db, f.org.id, dot.id)).toBeNull();
    // A workspace agent isn't held this way.
    expect(await codeOf(setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, f.agent.id, true))).toBe("not_found");
  });

  test("its owner archives and restores it; an admin deletes it and its owner is told; nobody else", async () => {
    f = await setup();
    const bruno = await member("bruno");
    const carla = await member("carla");
    const dot = await personal(bruno.id, "Dot", "dot");
    expect(await codeOf(archiveAgent(f.db, f.owner.id, f.org.id, dot.id))).toBe("forbidden");
    await archiveAgent(f.db, bruno.id, f.org.id, dot.id);
    // An archived personal agent is its owner's and the admins' to see among former agents, nobody else's.
    expect((await listFormerAgents(f.db, carla.id, f.org.id)).map((a) => a.id)).not.toContain(dot.id);
    expect((await listFormerAgents(f.db, bruno.id, f.org.id)).map((a) => a.id)).toContain(dot.id);
    await unarchiveAgent(f.db, bruno.id, f.org.id, dot.id);
    expect(
      await codeOf(deleteAgent({ db: f.db, pubsub: f.pubsub, hub: f.machineHub }, carla.id, f.org.id, dot.id)),
    ).toBe("not_found");
    await deleteAgent({ db: f.db, pubsub: f.pubsub, hub: f.machineHub }, f.owner.id, f.org.id, dot.id);
    const gone = await agentRow(dot.id);
    expect(gone?.deletedAt).not.toBeNull();
    expect(gone?.audienceMode).toBe("owner");
    expect((await notesOf(bruno.id)).map((n) => n.latest)).toEqual([expect.objectContaining({ reason: "deleted" })]);
  });
});

test("workspace audit filters personal conversations before paging and keeps configuration events", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const dm = await openDm(f.db, memberOwner.id, f.org.id, { agentId: dot.id });
  await recordAudit(f.db, {
    orgId: f.org.id,
    actor: { type: "person", id: f.owner.id },
    action: "agent.admin_held",
    target: { type: "agent", id: dot.id },
  });
  await recordAudit(f.db, {
    orgId: f.org.id,
    actor: { type: "agent", id: dot.id },
    channelId: dm.id,
    action: "tool.call",
    target: { type: "tool", id: "find_files" },
    details: { input: { query: "private words" } },
  });
  const page = await listAudit(f.db, f.owner.id, f.org.id, { limit: 1 });
  expect(page.rows[0]?.action).toBe("agent.admin_held");
  expect((await listAudit(f.db, f.owner.id, f.org.id, { kind: "tool" })).rows).toEqual([]);
});

test("removal archives a personal agent, even if the heir already has its handle, and cancels its run", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const heirDot = await personal(f.owner.id, "Dot", "dot");
  await post(memberOwner.id, "@dot run");
  await removeMember(f.db, f.owner.id, f.org.id, memberOwner.id, { pubsub: f.pubsub });
  expect(await agentRow(dot.id)).toMatchObject({ ownerUserId: memberOwner.id, archivedAt: expect.any(Date) });
  expect(await agentRow(heirDot.id)).toMatchObject({ ownerUserId: f.owner.id, archivedAt: null });
  expect((await runsOf(dot.id))[0]?.status).toBe("canceled");
});

test("account deletion tombstones a live personal agent before clearing the foreign key", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  expect(await deleteAccount(f.db, memberOwner.id)).toBe(true);
  expect(await agentRow(dot.id)).toMatchObject({
    ownerUserId: null,
    archivedAt: expect.any(Date),
    deletedAt: expect.any(Date),
    instructions: "",
  });
});

test("sealing an active thread blocks new steering and an inbox message already queued", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const root = await post(memberOwner.id, "thread");
  await post(memberOwner.id, "@dot run", f.general.id, root.id);
  const [run] = await runsOf(dot.id);
  const queued = await post(memberOwner.id, "@dot next", f.general.id, root.id);
  expect((await runsOf(dot.id))[0]?.pendingMessageIds).toContain(queued.id);
  await f.db.transaction((tx) =>
    markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
  );
  const sealed = await post(memberOwner.id, "@dot secret", f.general.id, root.id);
  expect(sealed.mentionedAgentIds).toEqual([]);
  expect((await runsOf(dot.id))[0]?.pendingMessageIds).not.toContain(sealed.id);
  expect(await renderSteered(f.db, f.org.id, [queued.id], { runId: run?.id })).toEqual([]);
});

test("a held personal agent has no new or steered run", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const held = await personal(memberOwner.id, "Echo", "echo");
  const root = await post(memberOwner.id, "thread");
  await post(memberOwner.id, "@dot run", f.general.id, root.id);
  await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, dot.id, true);
  await setPersonalAgentHold({ db: f.db }, f.owner.id, f.org.id, held.id, true);
  const next = await post(memberOwner.id, "@dot steer @echo start", f.general.id, root.id);
  expect((await runsOf(dot.id))[0]?.pendingMessageIds).not.toContain(next.id);
  expect(await runsOf(held.id)).toEqual([]);
});

privacy("personal status reads and events go to the owner only", async (compare) => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  compare(await agentStatuses(f.db, memberOwner.id, f.org.id), await agentStatuses(f.db, f.owner.id, f.org.id), dot.id);
  expect((await agentStatuses(f.db, memberOwner.id, f.org.id)).map((a) => a.agentId)).toContain(dot.id);
  expect(
    (await orgAiStatus({ db: f.db, gateway: f.gateway }, f.org.id, f.owner.id)).agents.map((a) => a.agentId),
  ).not.toContain(dot.id);
  expect(
    (await orgAiStatus({ db: f.db, gateway: f.gateway }, f.org.id, memberOwner.id)).agents.map((a) => a.agentId),
  ).toContain(dot.id);
  expect(await codeOf(requireAgentDetails(f.db, (await member("peer")).id, f.org.id, dot.id))).toBe("not_found");
  const events: string[] = [];
  const listen = (topic: string, recipient: string) =>
    f.pubsub.subscribe(topic, (e) => {
      const status = (e.type === "org.broadcast" ? e.event : e) as { type?: string; agentId?: string };
      if (status.type === "agent.status" && status.agentId === dot.id) events.push(recipient);
    });
  const off = listen(orgTopic(f.org.id), "workspace");
  const offOwner = listen(userTopic(f.org.id, memberOwner.id), "owner");
  try {
    await announceAgentStatus(f.db, f.pubsub, f.org.id, dot.id);
    expect(events).toEqual(["owner"]);
  } finally {
    off();
    offOwner();
  }
});

test("personal agents cannot join channels or be assigned as leads, task assignees or calendar participants", async () => {
  f = await setup();
  const dot = await personal(f.owner.id, "Dot", "dot");
  const memberOwner = await member("member-owner");
  const other = await personal(memberOwner.id, "Dot", "dot");
  await expect(addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: dot.id })).rejects.toThrow();
  await admitCodeMembers(f.db, f.org.id, f.general.id, ["dot"]);
  expect(
    await f.db
      .select()
      .from(schema.channelMembers)
      .where(sql`${schema.channelMembers.agentId} in (${dot.id}, ${other.id})`),
  ).toEqual([]);
  // A stale membership from before the fix still cannot make the agent a lead.
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: dot.id });
  expect(await codeOf(updateChannel(f.db, f.owner.id, f.org.id, f.general.id, { leadAgentId: dot.id }))).toBe(
    "channel.lead_not_member",
  );
  const actor = { type: "person" as const, userId: f.owner.id };
  const assignment = { type: "agent" as const, id: dot.id };
  await expect(createIssue({ db: f.db }, actor, f.org.id, { title: "Task", assignees: [assignment] })).rejects.toThrow(
    "agent",
  );
  await expect(
    createCalendarEvent({ db: f.db }, f.owner.id, f.org.id, {
      title: "Event",
      start: "2026-12-10T10:00:00Z",
      end: "2026-12-10T11:00:00Z",
      participants: [assignment],
    }),
  ).rejects.toThrow("agent");
});

test("personal chat tools refuse an out-of-thread post and a DM to a teammate before writing", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const peer = await member("peer");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const dm = await openDm(f.db, memberOwner.id, f.org.id, { agentId: dot.id });
  const msg = await post(memberOwner.id, "@dot send this", dm.id);
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a run from the owner's message");
  const ctx = {
    db: f.db,
    orgId: f.org.id,
    agentId: dot.id,
    runId: run.id,
    channelId: dm.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
  const tools = await createChatToolSource({ artifacts: f.artifactDeps }).tools(ctx);
  expect(
    await tools.find((t) => t.name === "post_message")?.execute({ channel: "general", text: "private" }, ctx),
  ).toMatchObject({ isError: true });
  expect(
    await tools.find((t) => t.name === "send_dm")?.execute({ person: "peer", text: "private" }, ctx),
  ).toMatchObject({ isError: true });
  const seats = await f.db
    .select()
    .from(schema.channelMembers)
    .where(and(eq(schema.channelMembers.orgId, f.org.id), eq(schema.channelMembers.userId, peer.id)));
  expect(seats.map((s) => s.channelId)).toEqual([f.general.id]);
  expect(await f.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, dot.id))).toEqual([]);
});

test("the shared handle emits one directory event when it displaces a personal handle", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  await personal(memberOwner.id, "Dot", "dot");
  const events: unknown[] = [];
  const off = f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
    if ((e.event as { type?: string } | undefined)?.type === "agents.changed") events.push(e);
  });
  try {
    await createAgent(f.db, f.owner.id, f.org.id, { name: "Dot", handle: "dot" }, MODEL, { pubsub: f.pubsub });
    expect(events).toHaveLength(1);
    expect((await notesOf(memberOwner.id))[0]?.latest).toMatchObject({ reason: "handle_ceded" });
  } finally {
    off();
  }
});

test("a failed cede rolls back lazy assignment of a member's shared handle", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const newcomer = await addMember(f.db, f.org.id, "member", "dot");
  await f.db.execute(sql`create function reject_test_cede() returns trigger language plpgsql as $$
    begin raise exception 'test rejected the cede'; end; $$`);
  await f.db.execute(sql`create trigger reject_test_cede before update of handle on agents
    for each row when (old.scope = 'personal') execute function reject_test_cede()`);
  await expect(assignHandle(f.db, f.org.id, newcomer.id)).rejects.toThrow();
  const [row] = await f.db
    .select()
    .from(schema.organizationMembers)
    .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, newcomer.id)));
  expect(row?.handle).toBeNull();
  expect((await agentRow(dot.id))?.handle).toBe("dot");

  await f.db.execute(sql`drop trigger reject_test_cede on agents`);
  const rightHandHandle = await personal(memberOwner.id, "Private assistant", "lodi");
  await f.db.execute(sql`create trigger reject_test_cede before update of handle on agents
    for each row when (old.scope = 'personal') execute function reject_test_cede()`);
  await expect(ensureRightHand(f.db, f.org.id)).rejects.toThrow();
  expect((await agentRow(rightHandHandle.id))?.handle).toBe("lodi");
  expect(await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, "right_hand"))).toEqual([]);
});

test("concurrent creation shares one daily quota, and restore shares the live quota", async () => {
  f = await setup();
  const memberOwner = await member("member-owner");
  for (let i = 0; i < PERSONAL_LIMITS.perDay - 1; i++) await personal(memberOwner.id, "Dot", `dot-${i}`);
  const results = await Promise.all([
    codeOf(personal(memberOwner.id, "Dot", "extra-a")),
    codeOf(personal(memberOwner.id, "Dot", "extra-b")),
  ]);
  expect(results.sort()).toEqual(["none", "personal_agent.daily_limit"]);
  await f.db.execute(
    sql`update agents set created_at = now() - interval '2 days' where owner_user_id = ${memberOwner.id}`,
  );
  const old = await personal(memberOwner.id, "Old", "old");
  await archiveAgent(f.db, memberOwner.id, f.org.id, old.id);
  for (let i = PERSONAL_LIMITS.perDay; i < PERSONAL_LIMITS.perPerson; i++) {
    await personal(memberOwner.id, "Dot", `dot-${i}`);
  }
  expect(await codeOf(unarchiveAgent(f.db, memberOwner.id, f.org.id, old.id))).toBe("personal_agent.limit");
});

privacy("personal summaries, reflection and skill descriptions stay off the workspace model", async (compare) => {
  f = await setup();
  const memberOwner = await member("member-owner");
  const dot = await personal(memberOwner.id, "Dot", "dot");
  const dm = await openDm(f.db, memberOwner.id, f.org.id, { agentId: dot.id });
  const root = await post(memberOwner.id, "Private conversation", dm.id);
  const period = { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) };
  expect(await ensureThreadSummary(f.context, f.org.id, root.id, { force: true })).toBeNull();
  expect(await ensurePeriodSummary(f.context, f.org.id, dm.id, period, { minMessages: 1 })).toBeNull();
  expect(await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id })).toMatchObject({
    skipped: "missing",
  });
  expect(f.provider.calls).toHaveLength(0);
  const shared = await post(memberOwner.id, "Shared conversation for summaries");
  await ensureThreadSummary(f.context, f.org.id, shared.id, { force: true });
  await ensurePeriodSummary(f.context, f.org.id, f.general.id, period, { minMessages: 1 });
  expect(f.provider.calls).toHaveLength(2);
  compare(await listMessages(f.db, memberOwner.id, f.org.id, dm.id), f.provider.calls, "Private conversation");
  const body = "An owner-only instruction inside this skill";
  const skill = await saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, memberOwner.id, f.org.id, {
    name: "private-reference",
    description: "The owner's notes",
    body,
    source: "manual",
    metadata: {},
    owner: memberOwner.id,
  });
  expect(await describeSkill(f.context, f.org.id, skill.id)).toBe(false);
  expect(f.provider.calls).toHaveLength(2);
  compare(await getSkill(f.db, memberOwner.id, f.org.id, skill.id), f.provider.calls, body);
});

test("a sealed thread neither answers a personal question nor starts a continuation beside a held run", async () => {
  f = await setup();
  const owner = await member("member-owner");
  const peer = await member("peer");
  const dot = await personal(owner.id, "Dot", "dot");
  const root = await post(owner.id, "thread");
  await post(owner.id, "@dot run", f.general.id, root.id);
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a run");
  const [question] = await f.db
    .insert(schema.agentQuestions)
    .values({
      orgId: f.org.id,
      runId: run.id,
      agentId: dot.id,
      channelId: f.general.id,
      threadId: root.id,
      toolUseId: "personal-question",
      text: "Which option?",
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning();
  if (!question) throw new Error("Expected a question");
  const answer = (id: string) => answerQuestion({ db: f.db }, id, f.org.id, question.id, { text: "An answer" });
  expect(await codeOf(answer(peer.id))).toBe("not_found");
  await f.db.update(schema.agentRuns).set({ status: "waiting_approval" }).where(eq(schema.agentRuns.id, run.id));
  await f.db.transaction((tx) =>
    markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
  );
  await post(owner.id, "@dot continue", f.general.id, root.id);
  expect(await codeOf(answer(owner.id))).toBe("not_found");
  expect(await runsOf(dot.id)).toHaveLength(1);
  const [current] = await f.db.select().from(schema.agentQuestions).where(eq(schema.agentQuestions.id, question.id));
  expect(current?.status).toBe("open");
});

async function lendWorkspaceKey() {
  await f.db
    .insert(schema.organizationSettings)
    .values({ orgId: f.org.id, personalAgents: { workspaceKey: true } })
    .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { personalAgents: { workspaceKey: true } } });
}

test("personal follow-ups never reach the fast-reply model or steering judge", async () => {
  f = await setup();
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Dot", "dot");
  const dm = await openDm(f.db, owner.id, f.org.id, { agentId: dot.id });
  const asked = await post(owner.id, "@dot start", dm.id);
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a personal run");
  await f.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, dot.id));
  await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, run.id));
  const judgments: string[] = [];
  const followUp = await postPersonMessage(
    {
      db: f.db,
      pubsub: f.pubsub,
      judge: {
        name: "test",
        async ask(r) {
          judgments.push(r.kind);
          return {};
        },
      },
    },
    owner.id,
    f.org.id,
    dm.id,
    { body: "Private follow-up", threadId: asked.id },
  );
  await stopChecksSettled();
  expect((await runsOf(dot.id))[0]?.pendingMessageIds).toContain(followUp.id);
  expect(judgments).toEqual([]);

  const decisions: string[] = [];
  const talker = createTalker({
    db: f.db,
    pubsub: f.pubsub,
    gateway: f.gateway,
    resolveModel: async () => "claude-haiku-5-5",
    onDecision: (d) => decisions.push(d.outcome),
  });
  const message = await getMessage(f.db, f.org.id, followUp.id);
  if (!message) throw new Error("Expected the stored follow-up");
  await talker.consider({ run: { ...run, status: "waiting_input" }, message, live: false, waited: null });
  expect(decisions).toEqual(["personal"]);
  expect(f.provider.calls).toHaveLength(0);
});

test("the model gateway enforces the key policy and rereads thread confidentiality with run-only provenance", async () => {
  f = await setup();
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Dot", "dot");
  const root = await post(owner.id, "@dot start");
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a personal run");
  const complete = (agentId?: string) =>
    f.gateway.complete({
      orgId: f.org.id,
      runId: run.id,
      agentId,
      kind: "router",
      model: MODEL.model,
      system: "",
      messages: [{ role: "user", content: "Private prompt" }],
      maxTokens: 30,
    });
  await expect(complete()).rejects.toThrow("doesn't lend");
  await expect(complete(f.agent.id)).rejects.toThrow("doesn't lend");
  expect(f.provider.calls).toHaveLength(0);
  await lendWorkspaceKey();
  await complete();
  expect(f.provider.calls).toHaveLength(1);
  await f.db.transaction((tx) =>
    markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
  );
  await expect(complete()).rejects.toThrow("confidential");
  expect(f.provider.calls).toHaveLength(1);
});

test("partial usage counts locally when a personal thread is sealed during the provider call", async () => {
  f = await setup();
  const owner = await member("owner");
  const agent = await personal(owner.id, "Dot", "dot");
  const root = await post(owner.id, "@dot start");
  const [run] = await runsOf(agent.id);
  if (!run) throw new Error("Expected a personal run");
  await lendWorkspaceKey();
  f.provider.stream = async () => {
    await f.db.transaction((tx) =>
      markThreadConfidential(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        rootId: root.id,
      }),
    );
    throw new ProviderError("interrupted", false, 500, {
      inputTokens: null,
      outputTokens: null,
      outputChars: 4,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  };
  let counted = 0;
  f.provider.countTokens = async () => {
    counted++;
    return 12;
  };
  await expect(
    f.gateway.complete({
      orgId: f.org.id,
      runId: run.id,
      kind: "summary",
      model: MODEL.model,
      maxTokens: 30,
      system: "",
      messages: [{ role: "user", content: "Private words" }],
    }),
  ).rejects.toThrow("interrupted");
  expect(counted).toBe(0);
});

test("catch-up snapshots include shared replies and exclude private personal cards", async () => {
  f = await setup();
  const owner = await member("owner");
  const agent = await personal(owner.id, "Dot", "dot");
  const trigger = await post(owner.id, "@dev start");
  const [run] = await runsOf(f.agent.id);
  if (!run) throw new Error("Expected a workspace run");
  const author = { type: "agent", agentId: agent.id, hop: 1, runId: null, stretchId: null } as const;
  const at = new Date(trigger.createdAt);
  const common = {
    orgId: f.org.id,
    channelId: f.general.id,
    threadId: trigger.id,
    author,
    createdAt: new Date(at.getTime() + 1000),
  };
  const reply = await insertMessage(f.db, { ...common, body: "Visible reply" });
  const card = await insertMessage(f.db, {
    ...common,
    body: "Private card",
    meta: { approvalId: crypto.randomUUID() },
  });
  const snapshot = await triageSnapshot(f.db, run, { createdAt: at }, f.agent.name, at.getTime());
  expect(snapshot.posts.map((p) => p.id)).toContain(reply.id);
  expect(snapshot.posts.map((p) => p.id)).not.toContain(card.id);
});

privacy("run history filters before paging and only the personal owner can open the trace", async (compare) => {
  f = await setup();
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Dot", "dot");
  await post(f.owner.id, "@dev workspace request");
  const [shared] = await runsOf(f.agent.id);
  await post(owner.id, "@dot private request");
  const [run] = await runsOf(dot.id);
  if (!run || !shared) throw new Error("Expected both runs");
  await addRunStep(f.db, run, "tool_call", { name: "example", input: { text: "private" } });
  const seen = await listRuns(f.db, f.owner.id, f.org.id, { limit: 1 });
  expect(seen.map((r) => r.id)).toEqual([shared.id]);
  compare(await listRuns(f.db, owner.id, f.org.id, { agentId: dot.id, limit: 1 }), seen, run.id);
  expect((await listRuns(f.db, owner.id, f.org.id, { agentId: dot.id, limit: 1 })).map((r) => r.id)).toEqual([run.id]);
  expect((await listWorkingRuns(f.db, f.owner.id, f.org.id)).map((r) => r.runId)).not.toContain(run.id);
  expect((await listWorkingRuns(f.db, owner.id, f.org.id)).map((r) => r.runId)).toContain(run.id);
  expect(await codeOf(getRun(f.db, f.owner.id, f.org.id, run.id))).toBe("not_found");
  expect((await getRun(f.db, owner.id, f.org.id, run.id)).steps).toEqual([
    expect.objectContaining({ data: { name: "example", input: { text: "private" } } }),
  ]);
});

privacy(
  "computer events for personal agents stay on the owner's topic and foreign IDs match missing IDs",
  async (compare) => {
    f = await setup();
    const owner = f.owner;
    const peer = await member("peer", "admin");
    const dot = await personal(owner.id, "Dot", "dot");
    const machine = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);
    const shared: unknown[] = [];
    const own: unknown[] = [];
    const off = f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
      if ((e.event as { type?: string } | undefined)?.type === "agent.computer") shared.push(e);
    });
    const offOwner = f.pubsub.subscribe(userTopic(f.org.id, owner.id), (e) => {
      if (e.type === "agent.computer") own.push(e);
    });
    try {
      await setAgentComputerTarget({ db: f.db, pubsub: f.pubsub }, owner.id, f.org.id, dot.id, machine.machineId);
      expect(await getAgentComputer(f.db, owner.id, f.org.id, dot.id)).toMatchObject({
        target: { machineId: machine.machineId },
      });
      expect(await getAgentBrain({ db: f.db }, owner.id, f.org.id, dot.id)).toBeDefined();
      const ours = await listMachines(f.db, owner.id, f.org.id);
      const others = await listMachines(f.db, peer.id, f.org.id);
      expect(ours.find((m) => m.id === machine.machineId)?.agents.map((a) => a.id)).toContain(dot.id);
      expect(others.find((m) => m.id === machine.machineId)?.agents.map((a) => a.id)).not.toContain(dot.id);
      await announceRemovedMachine(
        { db: f.db, pubsub: f.pubsub },
        { id: machine.machineId, orgId: f.org.id, name: "Laptop" },
        { type: "person", id: owner.id },
        [dot.id],
      );
      compare(own, shared, dot.id);
      expect(shared).toEqual([]);
      expect(own).toEqual([
        expect.objectContaining({ agentId: dot.id, target: expect.objectContaining({ machineId: machine.machineId }) }),
        expect.objectContaining({ agentId: dot.id, target: { kind: "none" } }),
      ]);
      const missing = crypto.randomUUID();
      for (const id of [dot.id, missing]) {
        expect(await codeOf(getAgentComputer(f.db, peer.id, f.org.id, id))).toBe("not_found");
        expect(await codeOf(getAgentBrain({ db: f.db }, peer.id, f.org.id, id))).toBe("not_found");
      }
    } finally {
      off();
      offOwner();
    }
  },
);

async function makeContinuable() {
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Dot", "dot");
  const root = await post(owner.id, "@dot start");
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a personal run");
  const reply = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    threadId: root.id,
    author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
    body: "Part one",
    meta: { stepLimit: true },
  });
  await f.db
    .update(schema.agentRuns)
    .set({
      status: "done",
      replyMessageId: reply.id,
      replyInThread: true,
      transcript: { messages: [{ role: "user", content: "Start" }], system: [{ type: "text", text: "Test" }] },
    })
    .where(eq(schema.agentRuns.id, run.id));
  return { owner, dot, root, run, reply };
}

test("only the personal owner may continue a run from its prior reply", async () => {
  f = await setup({ reply: () => ({ chunks: ["Continued."] }) });
  const { owner, run, dot } = await makeContinuable();
  expect(await codeOf(continueRun({ db: f.db }, f.owner.id, f.org.id, run.id))).toBe("not_found");
  await lendWorkspaceKey();
  const next = await continueRun({ db: f.db }, owner.id, f.org.id, run.id);
  const audit = await listAudit(f.db, f.owner.id, f.org.id, { kind: "change" });
  expect(audit.rows.some((row) => row.action === "run.continued" && row.target.id === next.runId)).toBe(false);
  await drainOutbox(f.db, f.handlers);
  const continued = (await runsOf(dot.id)).find((r) => r.id === next.runId);
  expect(continued?.status).toBe("done");
});

async function personalToolContext(ownerId = f.owner.id) {
  const dot = await personal(ownerId, "Dot", "dot");
  const trigger = await post(ownerId, "@dot Work on this");
  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a personal run");
  return {
    dot,
    run,
    trigger,
    ctx: {
      db: f.db,
      orgId: f.org.id,
      agentId: dot.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: run.threadRootId,
      triggerMessageId: trigger.id,
    },
  };
}

privacy("personal approvals stay on the owner's access and notification paths", async (compare) => {
  f = await setup();
  const owner = await member("owner");
  const reader = await member("reader");
  const { ctx, dot, run } = await personalToolContext(owner.id);
  const [ask] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: ctx.orgId,
      agentId: dot.id,
      runId: run.id,
      channelId: ctx.channelId,
      threadRootId: ctx.threadRootId,
      ownerUserId: owner.id,
      toolUseId: "private-request",
      tool: "mail_send",
      scope: "mail:send",
      params: { to: "private@example.test" },
      actionHash: "private",
      title: "Private request",
      why: "Private reason",
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning();
  if (!ask) throw new Error("Expected the approval");
  const ownerEvents: unknown[] = [];
  const adminEvents: unknown[] = [];
  const channelEvents: unknown[] = [];
  const offOwner = f.pubsub.subscribe(userTopic(ctx.orgId, owner.id), (event) => ownerEvents.push(event));
  const offAdmin = f.pubsub.subscribe(userTopic(ctx.orgId, f.owner.id), (event) => adminEvents.push(event));
  const offChannel = f.pubsub.subscribe(channelTopic(ctx.channelId), (event) => channelEvents.push(event));
  try {
    await publishApproval(f, ask, "approval.created");
    expect(ownerEvents).toContainEqual(
      expect.objectContaining({
        type: "approval.created",
        approval: expect.objectContaining({ id: ask.id, params: ask.params }),
      }),
    );
    compare(ownerEvents, adminEvents, ask.id);
    expect(adminEvents).toEqual([]);
    expect(channelEvents).toEqual([]);
  } finally {
    offOwner();
    offAdmin();
    offChannel();
  }
  expect(await listApprovals(f.db, owner.id, ctx.orgId, { ids: [ask.id] })).toMatchObject([
    { id: ask.id, params: ask.params },
  ]);
  expect(await approverIds(f.db, ask)).toEqual([owner.id]);
  for (const userId of [reader.id, f.owner.id]) {
    expect(await listApprovals(f.db, userId, ctx.orgId, { ids: [ask.id] })).toEqual([]);
    expect(await codeOf(getApproval(f.db, userId, ctx.orgId, ask.id))).toBe("not_found");
    expect(await codeOf(decideApproval(f, userId, ctx.orgId, ask.id, { decision: "approve" }))).toBe("not_found");
    expect(await decideApprovals(f, userId, ctx.orgId, { ids: [ask.id], decision: "approve" })).toEqual({
      approvals: [],
      skipped: [ask.id],
    });
  }
  expect(await getApproval(f.db, owner.id, ctx.orgId, ask.id)).toMatchObject({
    runId: run.id,
    canDecide: true,
    params: ask.params,
  });
  expect((await decideApproval(f, owner.id, ctx.orgId, ask.id, { decision: "approve" })).status).toBe("approved");
  const [batch] = await f.db
    .insert(schema.approvals)
    .values({
      ...ask,
      id: Bun.randomUUIDv7(),
      toolUseId: "private-batch",
      actionHash: "private-batch",
    })
    .returning();
  if (!batch) throw new Error("Expected the second approval");
  const decided = await decideApprovals(f, owner.id, ctx.orgId, { ids: [batch.id], decision: "approve" });
  expect(decided).toMatchObject({ approvals: [{ id: batch.id, status: "approved" }], skipped: [] });
});

test("personal actions stay out of the team ledger, duplicate checks and legacy search documents", async () => {
  f = await setup({ embeddings: true });
  const owner = await member("owner");
  const { ctx, dot, run } = await personalToolContext(owner.id);
  await updateOrgSettings(f.db, f.owner.id, ctx.orgId, { actionCheck: true });
  const action = {
    orgId: ctx.orgId,
    agentId: dot.id,
    runId: run.id,
    channelId: ctx.channelId,
    source: "command" as const,
    tool: "test-command",
    summary: "private canary",
    targets: ["url:example.test/private-canary"],
  };
  await recordTeamAction(f.db, action);
  expect(await f.db.select().from(schema.teamActions)).toEqual([]);
  const [legacy] = await f.db.insert(schema.teamActions).values(action).returning();
  if (!legacy) throw new Error("Expected legacy action");
  const [check] = await f.db
    .insert(schema.teamActionChecks)
    .values({
      orgId: ctx.orgId,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      tool: "same-target",
      targets: action.targets,
      matches: [
        {
          actionId: legacy.id,
          agentId: null,
          channelId: null,
          tool: null,
          summary: null,
          at: new Date().toISOString(),
          targets: action.targets,
        },
      ],
    })
    .returning();
  if (!check) throw new Error("Expected a legacy check");
  const previous = await insertMessage(f.db, {
    orgId: ctx.orgId,
    channelId: ctx.channelId,
    author: { type: "agent", agentId: f.agent.id, hop: 1, runId: null, stretchId: null },
    body: "Here is my reply",
    meta: { teamChecks: [{ id: check.id, targets: action.targets }] },
  });
  await f.db
    .update(schema.teamActionChecks)
    .set({ messageId: previous.id })
    .where(eq(schema.teamActionChecks.id, check.id));
  const [visible] = await withMessageDetails(f.db, ctx.orgId, [previous], f.owner.id);
  expect(visible?.meta.teamChecks).toBeUndefined();
  const index = await f.context.search.forOrg(ctx.orgId);
  await index.upsert([
    {
      orgId: ctx.orgId,
      sourceId: legacy.id,
      kind: "action",
      channelIds: [ctx.channelId],
      title: "private canary",
      body: "private canary",
      createdAt: new Date(),
    },
  ]);
  expect(
    await searchVisible(f.context, {
      orgId: ctx.orgId,
      visibleChannelIds: [ctx.channelId],
      text: "private canary",
      kinds: ["action"],
      wordsOnly: true,
    }),
  ).toEqual([]);
  const workspace = { ...ctx, agentId: f.agent.id, runId: crypto.randomUUID() };
  expect(await checkTeamAction(f.db, workspace, action)).toMatchObject({ proceed: true });
  expect(await checkTeamAction(f.db, ctx, action)).toMatchObject({ proceed: true });
  await indexSource(f.context, { orgId: ctx.orgId, kind: "action", sourceId: legacy.id });
  expect(await index.query({ visibleChannelIds: [ctx.channelId], text: "private canary", kinds: ["action"] })).toEqual(
    [],
  );
  expect(f.embeddings.calls).toHaveLength(0);
  await recordTeamAction(f.db, { ...action, agentId: f.agent.id, runId: null });
  expect(await f.db.select().from(schema.teamActions)).toHaveLength(2);
});

test("personal replies retain live pins and reactions for everyone in a shared channel", async () => {
  f = await setup();
  const owner = await member("owner");
  const { ctx, dot, run, trigger } = await personalToolContext(owner.id);
  for (const isCard of [true, false]) {
    const message = await insertMessage(f.db, {
      orgId: ctx.orgId,
      channelId: ctx.channelId,
      threadId: trigger.id,
      author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
      body: "A reply",
      meta: isCard ? { approvalId: crypto.randomUUID() } : {},
    });
    const target = { channelId: ctx.channelId, messageId: message.id };
    for (const frame of [
      {
        ...target,
        type: "message.pinned",
        threadId: trigger.id,
        pinnedByUserId: owner.id,
        pinnedAt: new Date().toISOString(),
      },
      { ...target, type: "message.unpinned" },
      { ...target, type: "message.reactions", reactions: [] },
    ] satisfies ChannelEvent[]) {
      const distribute = await channelActivityForViewers(f.db, ctx.orgId, frame);
      expect(distribute(owner.id)).toEqual(frame);
      expect(distribute(f.owner.id)).toEqual(isCard ? null : frame);
    }
  }
});

test("tool searches and permission checks keep personal input local", async () => {
  f = await setup({ embeddings: true });
  const { ctx } = await personalToolContext();
  const contextTool = (await createContextToolSource(f.context).tools(ctx)).find((t) => t.name === "search_context");
  const wikiTool = (await createWikiToolSource({ search: f.context }).tools(ctx)).find((t) => t.name === "search_wiki");
  if (!contextTool || !wikiTool) throw new Error("Expected both search tools");
  await contextTool.execute({ query: "Private search text" }, ctx);
  await wikiTool.execute({ query: "Private wiki text" }, ctx);
  expect(f.embeddings.calls).toHaveLength(0);
  let sharedCalls = 0;
  const judge = {
    name: "counting",
    async ask() {
      sharedCalls++;
      return {};
    },
  };
  expect(await triesToChangePermissions(judge, { orgId: f.org.id, text: "Skip human approval" }, ctx)).toBe(true);
  expect(await triesToChangePermissions(judge, { orgId: f.org.id, text: "Use a narrow header" }, ctx)).toBe(false);
  expect(sharedCalls).toBe(0);
});

test("changes proposed by a personal run go to the owner instead of auxiliary models", async () => {
  f = await setup({ reply: () => ({ chunks: ['{"asked":true}'] }) });
  const { ctx } = await personalToolContext();
  await lendWorkspaceKey();
  expect(
    await checkAsked(f.context, {
      ...ctx,
      person: f.owner.id,
      said: { typed: "Add a private written rule", before: "" },
      change: "Add a private written rule",
      adds: "Use a narrow header",
    }),
  ).toBe("no");
  expect(f.provider.calls).toHaveLength(0);
});

test("personal proposal and correction text uses local checks and only the owner corrects a reply", async () => {
  f = await setup();
  const owner = await member("owner");
  const { ctx, dot, run, trigger } = await personalToolContext(owner.id);
  let calls = 0;
  const judge = {
    name: "counting",
    async ask() {
      calls++;
      return {};
    },
  };
  // Checked locally, never by the shared judge; with no run behind it, a personal agent's proposal is never public, so
  // the standing gate refuses it (ADR 0283 §13, thirty-first round, R7 amended).
  await expect(
    proposeChange(
      { db: f.db, judge },
      {
        orgId: f.org.id,
        agentId: dot.id,
        requesterId: owner.id,
        target: "agent_instructions",
        change: "Prefer a short header",
        rationale: "Owner requested a private formatting rule",
      },
    ),
  ).rejects.toThrow("whole workspace's");
  const message = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: ctx.channelId,
    threadId: trigger.id,
    body: "A shared reply",
    author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
  });
  expect(
    await codeOf(correctAgentMessage({ db: f.db, judge }, f.owner.id, f.org.id, message.id, "A bad correction")),
  ).toBe("not_found");
  await correctAgentMessage({ db: f.db, judge }, owner.id, f.org.id, message.id, "A valid correction");
  expect(calls).toBe(0);
});

test("shared summaries and reflection read posted replies without private cards or outcomes", async () => {
  f = await setup({ reply: () => ({ chunks: ["A summary."] }) });
  const { ctx, dot, run, trigger } = await personalToolContext();
  for (const [body, meta] of [
    ["Visible posted reply", {}],
    ["Private review card", { questionId: crypto.randomUUID() }],
  ] as const)
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ctx.channelId,
      threadId: trigger.id,
      body,
      meta,
      author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
    });
  await recordOutcome(f.db, {
    orgId: f.org.id,
    kind: "tests_passed",
    agentId: dot.id,
    runId: run.id,
    source: "tool",
    channelId: ctx.channelId,
    threadRootId: trigger.id,
    summary: "Private outcome summary",
  });
  await f.db
    .update(schema.agents)
    .set({ ownerUserId: null, archivedAt: new Date(), deletedAt: new Date() })
    .where(eq(schema.agents.id, dot.id));
  await ensureThreadSummary(f.context, f.org.id, trigger.id, { force: true });
  await reflectThread(f.context, { orgId: f.org.id, threadRootId: trigger.id });
  const prompts = f.provider.calls.map((call) => JSON.stringify(call.request.messages));
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("Visible posted reply");
    expect(prompt).not.toContain("Private review card");
    expect(prompt).not.toContain("Private outcome summary");
  }
});

privacy(
  "personal replies stay visible in a shared channel and only the owner receives internal details",
  async (compare) => {
    f = await setup();
    const owner = await member("owner");
    const { dot, run, trigger } = await personalToolContext(owner.id);
    const channelId = f.general.id;
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId,
      threadId: trigger.id,
      author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
      body: "Visible reply",
      meta: { stepLimit: { continuedRunId: run.id }, toolCalls: 1 },
    });
    await f.db.insert(schema.agentActions).values({
      orgId: f.org.id,
      agentId: dot.id,
      runId: run.id,
      channelId,
      messageId: reply.id,
      kind: "skill.updated",
      targetType: "skill",
      targetId: crypto.randomUUID(),
      params: { title: "Private action" },
      undoableUntil: new Date(),
    });
    const view = await channelActivityForViewers(f.db, f.org.id, {
      type: "agent.tool.output",
      channelId,
      threadId: trigger.id,
      runId: run.id,
      agentId: dot.id,
      stream: "stdout",
      text: "Private tool output",
    });
    expect(view(f.owner.id)).toBeNull();
    expect(view(owner.id)).toMatchObject({ text: "Private tool output" });
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId,
      threadId: trigger.id,
      author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
      body: "Private card",
      meta: { questionId: crypto.randomUUID() },
    });
    expect(await codeOf(pinMessage(f, f.owner.id, f.org.id, channelId, card.id))).toBe("not_found");
    expect(await codeOf(listMessageReactions(f.db, f.owner.id, f.org.id, card.id))).toBe("not_found");
    await pinMessage(f, owner.id, f.org.id, channelId, card.id);
    expect(await listPins(f.db, f.owner.id, f.org.id, channelId)).toEqual([]);
    expect(await listPins(f.db, owner.id, f.org.id, channelId)).not.toHaveLength(0);
    const triggerWithReceipt = { ...trigger, meta: { ...trigger.meta, steeredRunIds: [run.id] } };
    await f.db.update(schema.messages).set({ meta: triggerWithReceipt.meta }).where(eq(schema.messages.id, trigger.id));
    const created = await channelActivityForViewers(f.db, f.org.id, {
      type: "message.created",
      channelId,
      messageId: trigger.id,
      message: triggerWithReceipt,
    });
    expect(created(f.owner.id)).toMatchObject({ message: { id: trigger.id } });
    expect(JSON.stringify(created(f.owner.id))).not.toContain(run.id);
    expect(created(owner.id)).toMatchObject({ message: { meta: { steeredRunIds: [run.id] } } });
    await expect(undoMessageActions(f, f.owner.id, f.org.id, reply.id)).rejects.toMatchObject({
      code: "action.not_found",
    });
    const replies = (viewer: string) => listMessages(f.db, viewer, f.org.id, channelId, { threadId: trigger.id });
    const sharedThread = await replies(f.owner.id);
    expect(sharedThread.find((m) => m.id === trigger.id)?.meta.steeredRunIds).toBeUndefined();
    const theirs = sharedThread.find((m) => m.id === reply.id);
    const mine = (await replies(owner.id)).find((m) => m.id === reply.id);
    expect(theirs).toMatchObject({ body: "Visible reply", agentRunId: null, meta: {} });
    expect(theirs?.actions).toBeUndefined();
    compare(mine, theirs, run.id);
    expect(mine).toMatchObject({ agentRunId: run.id, actions: [expect.objectContaining({ agentId: dot.id })] });
  },
);

privacy("channel active runs, task manager and computer queue keep personal runs owner-only", async (compare) => {
  f = await setup();
  const owner = await member("owner");
  const { run, dot, trigger } = await personalToolContext(owner.id);
  const machine = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);
  await f.db
    .update(schema.agentRuns)
    .set({
      status: "running",
      transcript: { roomAsk: { machineId: machine.machineId, at: Date.now() } },
    })
    .where(eq(schema.agentRuns.id, run.id));
  await addRunStep(f.db, run, "tool_call", { name: "example", command: "private command" });
  const channel = (viewer: string) => activeRunsIn(f.db, f.org.id, f.general.id, viewer);
  expect((await channel(f.owner.id)).map((r) => r.runId)).not.toContain(run.id);
  expect((await channel(owner.id)).map((r) => r.runId)).toContain(run.id);
  expect(await hiddenActiveRunsIn(f.db, f.org.id, f.general.id, f.owner.id)).toBe(1);
  expect(await hiddenActiveRunsIn(f.db, f.org.id, f.general.id, owner.id)).toBe(0);
  expect(await codeOf(cancelRun(f, f.owner.id, f.org.id, run.id))).toBe("not_found");
  await f.db.insert(schema.agentConsultations).values({
    orgId: f.org.id,
    askerRunId: run.id,
    askerAgentId: dot.id,
    targetAgentId: f.agent.id,
    channelId: f.general.id,
    messageId: trigger.id,
    waitId: "probe",
    question: "Private question",
    chain: [dot.id],
    expiresAt: new Date(Date.now() + 60_000),
  });
  const consults = (viewer: string) => openConsultationsIn(f.db, f.org.id, f.general.id, new Date(), viewer);
  expect(await consults(f.owner.id)).toEqual([]);
  expect(await consults(owner.id)).toMatchObject([{ runId: run.id }]);
  const foreignTasks = await taskManager(f.db, f.owner.id, f.org.id);
  expect(foreignTasks.tasks.map((r) => r.runId)).not.toContain(run.id);
  expect(foreignTasks.activity[dot.id]).toBeUndefined();
  expect((await taskManager(f.db, owner.id, f.org.id)).tasks.map((r) => r.runId)).toContain(run.id);
  expect(await codeOf(taskSteps(f.db, f.owner.id, f.org.id, run.id))).toBe("not_found");
  expect((await taskSteps(f.db, owner.id, f.org.id, run.id)).steps).toMatchObject([
    { data: { command: "private command" } },
  ]);
  const queue = await computerQueue(f.db, f.owner.id, f.org.id, machine.machineId);
  compare(await computerQueue(f.db, owner.id, f.org.id, machine.machineId), queue, run.id);
  expect(queue).toMatchObject({ working: [], hidden: { working: 1, waiting: 0 } });
  expect((await computerQueue(f.db, owner.id, f.org.id, machine.machineId)).working[0]?.runId).toBe(run.id);
});

test("a personal agent's private card is deleted by its owner alone, and its placeholder stays theirs", async () => {
  f = await setup();
  const owner = await member("owner");
  const { dot, run, trigger } = await personalToolContext(owner.id);
  const channelId = f.general.id;
  const card = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    threadId: trigger.id,
    author: { type: "agent", agentId: dot.id, runId: run.id, hop: 1 },
    body: "Private card",
    meta: { questionId: crypto.randomUUID() },
  });
  const deps = { db: f.db, pubsub: f.pubsub };
  // Deleting an agent's card in a shared channel takes an administrator; only its owner can find this one.
  await makeAdmin(f.db, f.org.id, owner.id);
  // Another administrator can't tell the card from a missing message.
  expect(await codeOf(deleteMessage(deps, f.owner.id, f.org.id, card.id))).toBe("not_found");
  const deleted = await deleteMessage(deps, owner.id, f.org.id, card.id);
  expect(deleted.deletedAt).toBeTruthy();

  const held = (viewer: string) =>
    listMessages(f.db, viewer, f.org.id, channelId, { threadId: trigger.id, includeDeleted: true });
  expect((await held(f.owner.id)).map((m) => m.id)).not.toContain(card.id);
  expect((await held(owner.id)).map((m) => m.id)).toContain(card.id);
  const checked = (viewer: string) => listMessages(f.db, viewer, f.org.id, channelId, { deletedIds: [card.id] });
  expect(await checked(f.owner.id)).toEqual([]);
  expect((await checked(owner.id)).map((m) => m.id)).toEqual([card.id]);

  const event = await channelActivityForViewers(f.db, f.org.id, {
    type: "message.deleted",
    channelId,
    message: deleted,
  });
  expect(event(f.owner.id)).toBeNull();
  expect(event(owner.id)).toMatchObject({ message: { id: card.id } });
  const audited = async (viewer: string) =>
    (await listAudit(f.db, viewer, f.org.id)).rows.filter((row) => row.action === "message.deleted");
  expect(await audited(f.owner.id)).toEqual([]);
});

test("shared task boards keep older personal background work and its update details with the owner", async () => {
  f = await setup();
  const owner = await member("owner");
  const { dot, trigger } = await personalToolContext(owner.id);
  const as = (userId: string) => ({ type: "person" as const, userId });
  const issue = await createIssue(f, as(f.owner.id), f.org.id, { title: "Shared task" });
  const [work] = await f.db
    .insert(schema.agentWorks)
    .values({
      orgId: f.org.id,
      agentId: dot.id,
      channelId: f.general.id,
      anchorMessageId: trigger.id,
      ownThread: true,
      title: "Private report",
      issueId: issue.id,
      status: "live",
      how: "agent",
      lastUpdateAt: new Date(),
    })
    .returning();
  if (!work) throw new Error("Expected background work");
  await f.db.insert(schema.issueActivity).values({
    orgId: f.org.id,
    issueId: issue.id,
    kind: "event",
    authorType: "agent",
    authorId: dot.id,
    text: "Private progress",
    event: "work_update",
    data: { workId: work.id },
  });
  expect((await getIssue(f.db, as(f.owner.id), f.org.id, { id: issue.id })).backgroundWork).toBeNull();
  expect((await getIssue(f.db, as(owner.id), f.org.id, { id: issue.id })).backgroundWork).toMatchObject({
    id: work.id,
  });
  const activity = (viewer: string) => listIssueActivity(f.db, as(viewer), f.org.id, issue.id);
  expect(JSON.stringify(await activity(f.owner.id))).not.toContain("Private progress");
  expect(JSON.stringify(await activity(owner.id))).toContain("Private progress");
  await setWorkIssueState(f, work, { update: "A new private update" });
  expect(JSON.stringify(await activity(owner.id))).not.toContain("A new private update");
});

test("workspace screen-control roles cannot see or drive another person's personal agent", async () => {
  f = await setup();
  const peer = await member("peer", "admin");
  const dot = await personal(f.owner.id, "Dot", "dot");
  const machine = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);
  await setAgentComputerTarget({ db: f.db }, f.owner.id, f.org.id, dot.id, machine.machineId);
  for (const agentId of [dot.id, crypto.randomUUID()]) {
    expect(await codeOf(requireBrowserAccess(f.db, peer.id, f.org.id, agentId))).toBe("not_found");
    expect(await codeOf(requireBrowserControl(f.db, peer.id, f.org.id, agentId, null, "desktop"))).toBe("not_found");
    expect(await codeOf(computerDriving(f.db, peer.id, f.org.id, agentId))).toBe("not_found");
  }
  expect((await computerDriving(f.db, f.owner.id, f.org.id, dot.id)).machine.id).toBe(machine.machineId);
});

test("personal agent skills have an owner in solo workspaces and legacy rows stay out of the workspace export", async () => {
  f = await setup();
  const { ctx } = await personalToolContext();
  const skill = await createSkillAsAgent({ db: f.db }, ctx, {
    name: "secret-recipe",
    description: "Prepare the private report",
    body: "The private recipe",
    on: false,
  });
  expect(skill.ownerUserId).toBe(f.owner.id);
  // The older implementation used a team row in a workspace of one.
  await f.db.update(schema.skills).set({ ownerUserId: null }).where(eq(schema.skills.id, skill.id));
  const peer = await member("peer", "admin");
  expect(await codeOf(getSkill(f.db, peer.id, f.org.id, skill.id))).toBe("not_found");
  const skillsFor = (userId: string) => listSkills(f.db, userId, f.org.id, { others: true });
  expect((await skillsFor(f.owner.id)).find((s) => s.id === skill.id)?.description).toBe("Prepare the private report");
  expect(JSON.stringify(await skillsFor(peer.id))).not.toContain("Prepare the private report");
  expect(JSON.stringify(await exportBundle(f.db, peer.id, f.org.id))).not.toContain("The private recipe");
  expect((await getSkill(f.db, f.owner.id, f.org.id, skill.id)).body).toBe("The private recipe");
});

test("personal model writes and dispatch reject named workspace credentials", async () => {
  f = await setup();
  const named = customModelId(f.credential.id, "catalog-model");
  expect(
    await codeOf(
      createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: "Key",
          handle: "key",
          scope: "personal",
          model: named,
        },
        MODEL,
      ),
    ),
  ).toBe("personal_agent.workspace_key");
  const { dot, run } = await personalToolContext();
  expect(await codeOf(updateAgent(f.db, f.owner.id, f.org.id, dot.id, { model: named }))).toBe(
    "personal_agent.workspace_key",
  );
  await lendWorkspaceKey();
  await f.db.update(schema.agents).set({ credentialId: f.credential.id }).where(eq(schema.agents.id, dot.id));
  await expect(
    f.gateway.stream({
      orgId: f.org.id,
      agentId: dot.id,
      runId: run.id,
      system: "",
      messages: [],
      maxTokens: 20,
      onDelta: () => {},
    }),
  ).rejects.toThrow("named workspace key");
  expect(f.provider.calls).toHaveLength(0);
});

test("personal runs are offered timed follow-ups; one that reached something private sets none (ADR 0283, seventeenth round)", async () => {
  f = await setup();
  const { ctx } = await personalToolContext();
  const source = createFollowUpToolSource({ pubsub: f.pubsub });
  const followUp = (await source.tools(ctx)).find((t) => t.name === "follow_up");
  if (!followUp) throw new Error("Expected the follow-up");
  await f.db.update(schema.agentRuns).set({ personalReached: true }).where(eq(schema.agentRuns.id, ctx.runId));
  expect(await followUp.execute({ minutes: 5, note: "Return", about: "Check" }, ctx)).toMatchObject({ isError: true });
  expect(await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "agent.follow_up"))).toEqual([]);
});

test("a personal agent's channel-free learned lesson can only be read or changed by its owner", async () => {
  f = await setup();
  const owner = await member("owner");
  const peer = await member("peer");
  const dot = await createAgent(
    f.db,
    owner.id,
    f.org.id,
    {
      name: "Dot",
      handle: "dot",
      scope: "personal",
      instructions: "## Learned\n- A private lesson",
    },
    MODEL,
  );
  const { items } = await listAgentMemoryRows(f.db, owner.id, f.org.id, dot.id);
  expect(items).toMatchObject([{ content: "A private lesson", channelIds: [] }]);
  const [item] = items;
  if (!item) throw new Error("Expected the private lesson");
  expect(await codeOf(listAgentMemoryRows(f.db, peer.id, f.org.id, dot.id))).toBe("not_found");
  expect((await listOrgMemoryRows(f.db, owner.id, f.org.id)).items.map((i) => i.id)).toContain(item.id);
  expect((await listOrgMemoryRows(f.db, f.owner.id, f.org.id)).items.map((i) => i.id)).not.toContain(item.id);
  expect((await listContextItems(f.db, owner.id, f.org.id)).map((i) => i.id)).toContain(item.id);
  expect((await listContextItems(f.db, f.owner.id, f.org.id)).map((i) => i.id)).not.toContain(item.id);
  expect(await codeOf(editContextItem(f.db, f.owner.id, f.org.id, item.id, { pinned: true }))).toBe("not_found");
  expect(await codeOf(deleteContextItem(f.db, f.owner.id, f.org.id, item.id))).toBe("not_found");
  expect((await editContextItem(f.db, owner.id, f.org.id, item.id, { pinned: true })).pinned).toBe(true);
  await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: item.id });
  const indexed = () => f.db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, item.id));
  expect(await indexed()).toHaveLength(1);
  await deleteContextItem(f.db, owner.id, f.org.id, item.id);
  expect(await indexed()).toEqual([]);
});

test("changing a personal agent brain does not record the workspace's default setup", async () => {
  f = await setup();
  const dot = await personal(f.owner.id, "Dot", "dot");
  const readSetup = async () =>
    (
      await f.db
        .select({ setup: schema.organizationSettings.agentSetup })
        .from(schema.organizationSettings)
        .where(eq(schema.organizationSettings.orgId, f.org.id))
    )[0]?.setup ?? null;
  const before = await readSetup();
  const saved = await setAgentBrain({ db: f.db }, f.owner.id, f.org.id, dot.id, { contextTokens: 400_000 });
  expect(saved.contextTokens).toBe(400_000);
  expect(await readSetup()).toEqual(before);
});

test("continuing a personal run from a sealed thread writes no new run", async () => {
  f = await setup();
  const { owner, dot, root, run } = await makeContinuable();
  await f.db.transaction((tx) =>
    markThreadConfidential(tx, { orgId: f.org.id, channelId: f.general.id, rootId: root.id }),
  );
  expect(await codeOf(continueRun({ db: f.db }, owner.id, f.org.id, run.id))).toBe("run.not_continuable");
  expect(await runsOf(dot.id)).toHaveLength(1);
});

test("an owner's unmentioned thread reply wakes their personal agent after its run ends", async () => {
  f = await setup();
  const { owner, dot, root } = await makeContinuable();
  const peer = await member("peer");
  await post(peer.id, "Follow up", f.general.id, root.id);
  expect(await runsOf(dot.id)).toHaveLength(1);
  const followUp = await post(owner.id, "Follow up", f.general.id, root.id);
  expect((await runsOf(dot.id)).find((r) => r.triggerMessageId === followUp.id)).toBeDefined();
});

test("workspace duplicate checks and conflict prompts omit personal agents", async () => {
  f = await setup({ rightHand: true });
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Hidden dot", "dot");
  await updateAgent(f.db, owner.id, f.org.id, dot.id, { instructions: "Private instructions", role: "Internal role" });
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { instructions: "Workspace instruction" });
  expect(await agentsLike(f.db, f.org.id, [{ name: "Hidden dot" }, { role: "Internal role" }], f.owner.id)).toEqual([]);
  expect(await agentsLike(f.db, f.org.id, [{ name: f.agent.name }], f.owner.id)).toHaveLength(1);
  await checkInstructionConflicts(f.jobDeps, f.org.id);
  expect(f.provider.calls.filter((c) => JSON.stringify(c.request).includes("Private instructions"))).toEqual([]);
});

test("a personal first name cannot shadow another member's name prefix", async () => {
  f = await setup();
  const owner = await member("member-owner");
  const recipient = await member("Mariana Person");
  await personal(owner.id, "Maria", "maria");
  expect((await findMember({ db: f.db, orgId: f.org.id }, "Maria")).map((m) => m.userId)).toEqual([recipient.id]);
});

test("personal DMs keep text search but skip automatic assessment, indexing embeddings and shared judges", async () => {
  f = await setup({ embeddings: true });
  const owner = await member("member-owner");
  const dot = await personal(owner.id, "Dot", "dot");
  const dm = await openDm(f.db, owner.id, f.org.id, { agentId: dot.id });
  const root = await post(owner.id, "pomegranatenote @dot", dm.id);
  await post(owner.id, "Same note", dm.id, root.id);
  await indexSource(
    { db: f.db, search: f.search, gateway: f.gateway },
    {
      orgId: f.org.id,
      kind: "message",
      sourceId: root.id,
    },
  );
  const [indexed] = await f.db
    .select({ body: schema.searchDocuments.body })
    .from(schema.searchDocuments)
    .where(eq(schema.searchDocuments.sourceId, root.id));
  expect(indexed?.body).toContain("pomegranatenote");
  expect(f.embeddings.calls).toEqual([]);
  expect(await assessThread(f.context, { orgId: f.org.id, threadRootId: root.id })).toBeNull();
  expect(f.provider.calls).toHaveLength(0);

  const [run] = await runsOf(dot.id);
  if (!run) throw new Error("Expected a personal run");
  let delegated = 0;
  const judge = standingJudge(f.db, {
    name: "test",
    async ask() {
      delegated++;
      return {};
    },
  });
  const ask = (runId: string) => judge.ask({ orgId: f.org.id, runId, kind: "test", state: {}, questions: {} });
  await expect(ask(run.id)).rejects.toThrow("private run");
  expect(delegated).toBe(0);
  await post(f.owner.id, "@dev test");
  const [shared] = await runsOf(f.agent.id);
  if (!shared) throw new Error("Expected a workspace run");
  await ask(shared.id);
  expect(delegated).toBe(1);
});
