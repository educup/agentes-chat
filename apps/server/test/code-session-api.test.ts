import { afterEach, expect, test } from "bun:test";
import {
  MACHINE_PROTOCOL_VERSION,
  type ServerFrame,
  TERMINAL_GROUP_PROTOCOL,
  WORKTREE_SAVE_PROTOCOL,
} from "@agenteschat/adapters";
import { and, eq, schema, sql } from "@agenteschat/db";
import {
  CODE_SESSION_CONVERSATIONS_MAX,
  CODE_SESSION_DEVICES_MAX,
  type CodeSessionRow,
  tellCodeSessionOrigin,
} from "@agenteschat/engine";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  pairComputer,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

/**
 * The code session routes of ADR 0215: a session's phones (§18), its terminals on its computer (§4), more
 * conversations (§16), the link a milestone notice opens (§11), and what only the session's own read carries.
 */

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const RUNNER = {
  hostname: "box",
  os: "linux",
  arch: "x64",
  version: "0.9.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/srv/agentes",
};

type Request = Extract<ServerFrame, { type: "request" }>;
type Answer = (frame: Request) => unknown;

/** Every request a runner here gets: whatever `answer` says, an error it throws as `{ code, message }`, else `{}`. */
function fakeRunner(server: TestServer, answer: Answer = () => ({})) {
  const hub = server.engine.machineHub;
  const asked: Request[] = [];
  const reply = (frame: unknown) => hub.message(conn, JSON.stringify(frame));
  const conn = hub.open({
    send(text: string) {
      const frame = JSON.parse(text) as ServerFrame;
      if (frame.type !== "request") return;
      asked.push(frame);
      setTimeout(() => {
        try {
          void reply({ type: "result", id: frame.id, ok: true, data: answer(frame) ?? {} });
        } catch (error) {
          const { code, message } = error as { code: string; message: string };
          void reply({ type: "result", id: frame.id, ok: false, error: { code, message } });
        }
      }, 1);
    },
    close() {},
  });
  return {
    asked,
    hello: (token: string, extra: Record<string, unknown> = {}) =>
      reply({ type: "hello", token, ...RUNNER, exec: true, ...extra }),
    disconnect: () => hub.close(conn),
  };
}

const userIdOf = async (email: string) =>
  (await (t as TestServer).db.select().from(schema.users).where(eq(schema.users.email, email)))[0]?.id ?? "";

/** The owner's workspace with @dev, and Bia and Ana, two members. */
async function world() {
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  t = server;
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const org = await seedOrg(owner);
  const bia = await joinByInvitation(server, owner, org.orgId, "bia@example.com");
  const ana = await joinByInvitation(server, owner, org.orgId, "ana@example.com");
  const ids = {
    owner: await userIdOf("owner@example.com"),
    bia: await userIdOf("bia@example.com"),
    ana: await userIdOf("ana@example.com"),
  };
  const api = (b: Browser) => (path: string, init?: Parameters<Browser>[1]) =>
    b(`/api/app/organizations/${org.orgId}${path}`, init);
  return { server, owner, bia, ana, ids, org, api };
}
type World = Awaited<ReturnType<typeof world>>;

/** A computer `who` pairs, the agent moved onto it, its runner connected. */
async function computerOf(w: World, who: Browser, answer?: Answer) {
  const paired = await pairComputer(w.server, w.api(who), { ...RUNNER, exec: true }, { name: "Box" });
  await w.server.db
    .update(schema.agents)
    .set({ machineId: paired.machineId })
    .where(eq(schema.agents.id, w.org.agentId));
  const runner = fakeRunner(w.server, answer);
  await runner.hello(paired.token);
  return { ...paired, runner };
}

/**
 * A code session of @dev as `createCodeSession` writes it: its conversation (`members` and the agent), its root, its
 * worktree ready on `machineId` unless said.
 */
async function codeSession(
  w: World,
  machineId: string | null,
  options: { members?: string[]; createdBy?: string; from?: { channelId: string; messageId: string } } = {},
) {
  const id = crypto.randomUUID();
  const createdBy = options.createdBy ?? w.ids.owner;
  const members = options.members ?? [w.ids.owner];
  const { orgId, agentId } = w.org;
  return w.server.db.transaction(async (tx) => {
    const [channel] = await tx
      .insert(schema.channels)
      .values({ orgId, name: `code-${id.slice(-8)}`, kind: "code", visibility: "private", createdByUserId: createdBy })
      .returning({ id: schema.channels.id });
    const channelId = channel?.id ?? "";
    const from = options.from ? { ...options.from, threadId: null } : undefined;
    const [root] = await tx
      .insert(schema.messages)
      .values({
        orgId,
        channelId,
        authorType: "person",
        authorUserId: createdBy,
        body: "Code session: Fix the countdown",
        meta: {
          codeSession: { sessionId: id, repo: "acme/rockets", title: "Fix the countdown", ...(from ? { from } : {}) },
        },
      })
      .returning({ id: schema.messages.id });
    await tx
      .insert(schema.channelMembers)
      .values([
        ...members.map((userId) => ({ orgId, channelId, userId })),
        { orgId, channelId, agentId, autoReply: true },
      ]);
    await tx.insert(schema.codeSessions).values({
      id,
      orgId,
      channelId,
      rootMessageId: root?.id ?? "",
      agentId,
      machineId,
      repo: "acme/rockets",
      repoDir: "repos/acme/rockets",
      title: "Fix the countdown",
      branch: "agentes/dev/fix-the-countdown-1a2b",
      worktreePath: ".worktrees/c-1a2b3c4d",
      worktreeState: "ready",
      createdBy,
    });
    return { id, channelId, rootId: root?.id ?? "" };
  });
}

const setSession = (id: string, values: Partial<typeof schema.codeSessions.$inferInsert>) =>
  (t as TestServer).db.update(schema.codeSessions).set(values).where(eq(schema.codeSessions.id, id));

/** A phone on `machineId`, `owner`'s and only theirs to use unless said. */
async function phone(w: World, machineId: string, ownerUserId: string, n: number) {
  const [row] = await w.server.db
    .insert(schema.machinePhones)
    .values({
      orgId: w.org.orgId,
      machineId,
      platform: "android",
      serial: `R5CT000${n}`,
      name: `Pixel ${n}`,
      model: "Pixel 8",
      osVersion: "15",
      ownerUserId,
      lastSeenAt: new Date(),
    })
    .returning({ id: schema.machinePhones.id });
  return row?.id ?? "";
}

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; params?: Record<string, unknown> } }).error;

interface DeviceView {
  phoneId: string;
  addedBy: { type: string; id: string };
  at: string;
  watch: boolean;
}

test("a session's phones: who adds one, what each reader may watch, the codes with the cap, and taking one out", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const s = await codeSession(w, box.machineId, { members: [w.ids.owner, w.ids.bia] });
  const owner = w.api(w.owner);
  const bia = w.api(w.bia);
  const phones = [];
  for (let n = 1; n <= 5; n++) phones.push(await phone(w, box.machineId, w.ids.owner, n));
  const [first, second, third, fourth, fifth] = phones as [string, string, string, string, string];
  const add = (as: typeof owner, phoneId: string) =>
    as(`/code-sessions/${s.id}/devices`, { method: "POST", json: { phoneId } });
  const devicesOf = async (res: Response) => ((await res.json()) as { devices: DeviceView[] }).devices;

  // Bia may use none of the owner's phones, and the session isn't allowed one yet.
  const refused = await add(bia, first);
  expect(refused.status).toBe(403);
  expect((await errorOf(refused)).code).toBe("code_session.device_not_allowed");

  // Its owner adds it: it shows, and the session may use it, so Bia watches it there too.
  const added = await add(owner, first);
  expect(added.status).toBe(200);
  expect(await devicesOf(added)).toEqual([
    { phoneId: first, addedBy: { type: "person", id: w.ids.owner }, at: expect.any(String), watch: true },
  ]);
  const seen = await devicesOf(await bia(`/code-sessions/${s.id}`));
  expect(seen).toMatchObject([{ phoneId: first, watch: true }]);
  // Added again: nothing changes.
  expect(await devicesOf(await add(owner, first))).toHaveLength(1);
  // A phone of no workspace, or one removed from it, is gone.
  const unknown = await add(owner, crypto.randomUUID());
  expect(unknown.status).toBe(404);
  expect((await errorOf(unknown)).code).toBe("code_session.device_gone");
  await w.server.db
    .update(schema.machinePhones)
    .set({ deletedAt: new Date() })
    .where(eq(schema.machinePhones.id, fifth));
  expect((await errorOf(await add(owner, fifth))).code).toBe("code_session.device_gone");

  // At most four: a fifth is refused with the cap.
  for (const id of [second, third, fourth]) expect((await add(owner, id)).status).toBe(200);
  const sixth = await phone(w, box.machineId, w.ids.owner, 6);
  const full = await add(owner, sixth);
  expect(full.status).toBe(409);
  expect(await errorOf(full)).toMatchObject({
    code: "code_session.devices_full",
    params: { max: CODE_SESSION_DEVICES_MAX },
  });
  expect(CODE_SESSION_DEVICES_MAX).toBe(4);

  // Taking one out: it leaves the list; again, or a phone it never showed, changes nothing.
  const remove = (as: typeof owner, phoneId: string) =>
    as(`/code-sessions/${s.id}/devices/${phoneId}`, { method: "DELETE" });
  const out = await remove(owner, first);
  expect(out.status).toBe(200);
  expect((await devicesOf(out)).map((d) => d.phoneId)).toEqual([second, third, fourth]);
  expect((await remove(owner, first)).status).toBe(200);
  const never = await remove(bia, sixth);
  expect(never.status).toBe(200);
  expect((await devicesOf(never)).map((d) => d.phoneId)).toEqual([second, third, fourth]);
  // Taken out by its owner, the session's permission for it ended: Bia can't put it back.
  expect((await errorOf(await add(bia, first))).code).toBe("code_session.device_not_allowed");
  // Room again for the sixth.
  expect((await add(owner, sixth)).status).toBe(200);
  const stored = await w.server.db
    .select({ devices: schema.codeSessions.devices })
    .from(schema.codeSessions)
    .where(eq(schema.codeSessions.id, s.id));
  expect(stored[0]?.devices.find((d) => d.phoneId === first)?.removed).toMatchObject({ by: w.ids.owner });

  // Someone who doesn't read the session, a forged origin, a bad body.
  expect((await add(w.api(w.ana), second)).status).toBe(403);
  expect(
    (
      await owner(`/code-sessions/${s.id}/devices`, {
        method: "POST",
        json: { phoneId: second },
        origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  expect((await owner(`/code-sessions/${s.id}/devices`, { method: "POST", json: { phoneId: "pixel" } })).status).toBe(
    400,
  );
  expect((await owner(`/code-sessions/${s.id}/devices/pixel`, { method: "DELETE" })).status).toBe(400);
});

/** Three terminals of the session on Bia's computer: the owner's, Bia's and one opened without a name. */
const LISTED = (ids: { owner: string; bia: string }) => ({
  terminals: [
    { id: "bbbbbbbbbbbb", label: "2", keep: `${ids.bia}.tab-0002`, openedAt: 2_000, watched: false },
    { id: "aaaaaaaaaaaa", label: "1", keep: `${ids.owner}.tab-0001`, openedAt: 1_000, watched: true },
    { id: "cccccccccccc", label: "3", keep: null, openedAt: 3_000, watched: false },
  ],
  max: 3,
  computer: { open: 5, max: 10 },
});

/** A session on a computer Bia paired (she drives it; the owner, an admin, doesn't), its runner answering `ends`. */
async function terminalsWorld() {
  const w = await world();
  const ends: boolean[] = [];
  const box = await computerOf(w, w.bia, (frame) => {
    if (frame.op === "terminal.list") return LISTED(w.ids);
    if (frame.op === "terminal.end") return { ended: ends.shift() ?? true };
    return {};
  });
  const s = await codeSession(w, box.machineId, { members: [w.ids.owner, w.ids.bia, w.ids.ana] });
  const asked = (op: string) => box.runner.asked.filter((r) => r.op === op);
  const end = (as: Browser, id: string) => w.api(as)(`/code-sessions/${s.id}/terminals/${id}`, { method: "DELETE" });
  const systemMode = (on: boolean) =>
    w.server.db
      .update(schema.machines)
      .set({
        executors: on
          ? sql`coalesce(${schema.machines.executors}, '{}'::jsonb) || '{"mode":"system"}'::jsonb`
          : sql`${schema.machines.executors} - 'mode'`,
      })
      .where(eq(schema.machines.id, box.machineId));
  return { w, ends, box, s, asked, end, systemMode };
}

test("a session's terminals: listed for who may drive its computer, each with who opened it; refused before the computer", async () => {
  const { w, box, s, asked, end, systemMode } = await terminalsWorld();
  const bia = w.api(w.bia);

  const res = await bia(`/code-sessions/${s.id}/terminals`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    supported: true,
    open: 3,
    max: 3,
    computer: { open: 5, max: 10 },
    terminals: [
      {
        id: "aaaaaaaaaaaa",
        n: 1,
        mine: false,
        keep: null,
        by: { id: w.ids.owner, name: "owner" },
        watched: true,
        openedAt: new Date(1_000).toISOString(),
      },
      {
        id: "bbbbbbbbbbbb",
        n: 2,
        mine: true,
        keep: "tab-0002",
        by: { id: w.ids.bia, name: "bia" },
        watched: false,
        openedAt: new Date(2_000).toISOString(),
      },
      {
        id: "cccccccccccc",
        n: 3,
        mine: false,
        keep: null,
        by: null,
        watched: false,
        openedAt: new Date(3_000).toISOString(),
      },
    ],
  });
  // In the session's own group, as the agent.
  expect(asked("terminal.list")[0]).toMatchObject({
    op: "terminal.list",
    group: s.id,
    agent: { id: w.org.agentId, handle: "dev" },
  });
  // Only who connected the computer drives it (ADR 0058 §4): the owner, an admin, isn't shown them here.
  expect((await w.api(w.owner)(`/code-sessions/${s.id}/terminals`)).status).toBe(403);

  // Bia may not close the owner's; one that isn't open, or an id that isn't one, is gone. Nothing is ended.
  const notYours = await end(w.bia, "aaaaaaaaaaaa");
  expect(notYours.status).toBe(403);
  expect((await errorOf(notYours)).code).toBe("code_session.terminal_not_yours");
  expect((await errorOf(await end(w.bia, "dddddddddddd"))).code).toBe("code_session.terminal_gone");
  expect((await end(w.bia, "not-an-id")).status).toBe(404);
  // Where admins drive the computer (system mode), a member who may not drive it is refused before anything is asked.
  await systemMode(true);
  expect((await end(w.bia, "bbbbbbbbbbbb")).status).toBe(403);
  expect((await bia(`/code-sessions/${s.id}/terminals`)).status).toBe(403);
  await systemMode(false);
  expect(asked("terminal.end")).toEqual([]);

  // Someone who doesn't read the session.
  await w.server.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, s.channelId), eq(schema.channelMembers.userId, w.ids.ana)));
  expect((await w.api(w.ana)(`/code-sessions/${s.id}/terminals`)).status).toBe(403);

  // The computer out of reach: offline, for the list and a close.
  box.runner.disconnect();
  await Bun.sleep(20);
  const offline = await bia(`/code-sessions/${s.id}/terminals`);
  expect(offline.status).toBe(409);
  expect((await errorOf(offline)).code).toBe("code_session.offline");
  expect((await errorOf(await end(w.bia, "bbbbbbbbbbbb"))).code).toBe("code_session.offline");
});

test("closing a session's terminal: its opener, who opened the session or an admin; the computer ends it in the session's group", async () => {
  const { w, ends, s, asked, end, systemMode } = await terminalsWorld();
  // Bia closes her own: the computer is asked to end that one, in the session's group.
  const closedOwn = await end(w.bia, "bbbbbbbbbbbb");
  expect(closedOwn.status).toBe(204);
  const [first] = asked("terminal.end");
  expect(first).toMatchObject({
    op: "terminal.end",
    group: s.id,
    agent: { id: w.org.agentId },
    terminalId: "bbbbbbbbbbbb",
  });

  // Who opened the session closes any of its terminals, without a list first; one that had already ended is gone.
  await setSession(s.id, { createdBy: w.ids.bia });
  const lists = asked("terminal.list").length;
  expect((await end(w.bia, "aaaaaaaaaaaa")).status).toBe(204);
  ends.push(false);
  const ended = await end(w.bia, "cccccccccccc");
  expect(ended.status).toBe(404);
  expect((await errorOf(ended)).code).toBe("code_session.terminal_gone");
  expect(asked("terminal.list")).toHaveLength(lists);
  await setSession(s.id, { createdBy: w.ids.owner });

  // Where admins drive the computer (system mode), an admin closes any.
  await systemMode(true);
  expect((await end(w.owner, "bbbbbbbbbbbb")).status).toBe(204);
  expect(asked("terminal.end")).toHaveLength(4);
});

test("a session's terminals where they can't be listed: an older computer, or the agent on another computer", async () => {
  const w = await world();
  const box = await computerOf(w, w.bia);
  const s = await codeSession(w, box.machineId, { members: [w.ids.owner, w.ids.bia] });
  const bia = w.api(w.bia);
  const none = { supported: false, open: 0, max: 0, computer: { open: 0, max: 0 }, terminals: [] };
  const machine = eq(schema.machines.id, box.machineId);
  await w.server.db
    .update(schema.machines)
    .set({ protocol: TERMINAL_GROUP_PROTOCOL - 1 })
    .where(machine);
  expect(await (await bia(`/code-sessions/${s.id}/terminals`)).json()).toEqual(none);
  // Nothing of the session's is open there: closing one says so.
  expect((await errorOf(await bia(`/code-sessions/${s.id}/terminals/aaaaaaaaaaaa`, { method: "DELETE" }))).code).toBe(
    "code_session.terminal_gone",
  );
  await w.server.db.update(schema.machines).set({ protocol: TERMINAL_GROUP_PROTOCOL }).where(machine);
  // The agent moved to another computer since, or has none now.
  const other = await pairComputer(w.server, w.api(w.bia), { ...RUNNER, exec: true }, { name: "Other" });
  const agent = eq(schema.agents.id, w.org.agentId);
  await w.server.db.update(schema.agents).set({ machineId: other.machineId }).where(agent);
  expect(await (await bia(`/code-sessions/${s.id}/terminals`)).json()).toEqual(none);
  await w.server.db.update(schema.agents).set({ machineId: null }).where(agent);
  expect(await (await bia(`/code-sessions/${s.id}/terminals`)).json()).toEqual(none);
  expect(box.runner.asked.filter((r) => r.op.startsWith("terminal."))).toEqual([]);
});

test("more conversations: numbered from 2 while the worktree is ready, at most the cap, listed on the session's read", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const s = await codeSession(w, box.machineId, { members: [w.ids.owner, w.ids.bia] });
  const owner = w.api(w.owner);
  const open = (as: typeof owner) => as(`/code-sessions/${s.id}/conversations`, { method: "POST", json: {} });

  const second = await open(owner);
  expect(second.status).toBe(201);
  const two = (await second.json()) as { rootId: string; n: number };
  expect(two).toEqual({ rootId: expect.any(String), n: 2 });
  const three = (await (await open(w.api(w.bia))).json()) as { rootId: string; n: number };
  expect(three.n).toBe(3);
  const [root] = await w.server.db.select().from(schema.messages).where(eq(schema.messages.id, two.rootId));
  expect(root).toMatchObject({ channelId: s.channelId, threadId: null, authorUserId: w.ids.owner });
  expect(root?.meta).toMatchObject({ codeSession: { sessionId: s.id, conversation: 2 } });

  const view = (await (await owner(`/code-sessions/${s.id}`)).json()) as {
    conversations: { rootId: string; n: number; createdBy: string | null; createdAt: string; work: string }[];
  };
  const unnamed = { title: null, firstLine: null, closed: false };
  expect(view.conversations).toEqual([
    { rootId: s.rootId, n: 1, createdBy: w.ids.owner, createdAt: expect.any(String), work: "idle", ...unnamed },
    { rootId: two.rootId, n: 2, createdBy: w.ids.owner, createdAt: expect.any(String), work: "idle", ...unnamed },
    { rootId: three.rootId, n: 3, createdBy: w.ids.bia, createdAt: expect.any(String), work: "idle", ...unnamed },
  ]);

  // At the cap; a worktree not ready; someone who doesn't read the session.
  await setSession(s.id, { conversations: CODE_SESSION_CONVERSATIONS_MAX });
  const capped = await open(owner);
  expect(capped.status).toBe(409);
  expect(await errorOf(capped)).toMatchObject({
    code: "code_session.too_many_conversations",
    params: { max: CODE_SESSION_CONVERSATIONS_MAX },
  });
  await setSession(s.id, { conversations: 3, worktreeState: "preparing" });
  const preparing = await open(owner);
  expect(preparing.status).toBe(409);
  expect((await errorOf(preparing)).code).toBe("code_session.not_ready");
  await setSession(s.id, { worktreeState: "ready" });
  expect((await open(w.api(w.ana))).status).toBe(403);
  expect((await open(owner)).status).toBe(201);
  // A closed session has none to open.
  await setSession(s.id, { archivedAt: new Date() });
  expect((await open(owner)).status).toBe(404);
});

test("a conversation named and closed by whoever posts in the session; the main one never closes", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const s = await codeSession(w, box.machineId, { members: [w.ids.owner, w.ids.bia] });
  const owner = w.api(w.owner);
  const two = (await (await owner(`/code-sessions/${s.id}/conversations`, { method: "POST", json: {} })).json()) as {
    rootId: string;
  };
  const at = (rootId: string, tail = "") => `/code-sessions/${s.id}/conversations/${rootId}${tail}`;
  const read = async () =>
    (
      (await (await owner(`/code-sessions/${s.id}`)).json()) as {
        conversations: { title: string | null; closed: boolean }[];
      }
    ).conversations;

  expect((await w.api(w.bia)(at(two.rootId), { method: "PATCH", json: { title: "Login colors" } })).status).toBe(204);
  expect((await read()).map((c) => c.title)).toEqual([null, "Login colors"]);
  const long = await owner(at(two.rootId), { method: "PATCH", json: { title: "x".repeat(81) } });
  expect(long.status).toBe(400);
  expect((await errorOf(long)).code).toBe("thread.title_too_long");

  const main = await owner(at(s.rootId, "/close"), { method: "POST", json: {} });
  expect(main.status).toBe(409);
  expect((await errorOf(main)).code).toBe("code_session.main_conversation");
  expect((await owner(at(two.rootId, "/close"), { method: "POST", json: {} })).status).toBe(204);
  expect((await read()).map((c) => c.closed)).toEqual([false, true]);
  expect((await owner(at(two.rootId, "/open"), { method: "POST", json: {} })).status).toBe(204);
  expect((await read()).map((c) => c.closed)).toEqual([false, false]);
  // Someone who doesn't read the session; a root that isn't one of its conversations.
  expect((await w.api(w.ana)(at(two.rootId, "/close"), { method: "POST", json: {} })).status).toBe(403);
  expect((await owner(at(crypto.randomUUID()), { method: "PATCH", json: { title: "x" } })).status).toBe(404);
});

test("the agent's commands: the session's, oldest first, for whoever reads it", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const s = await codeSession(w, box.machineId);
  const owner = w.api(w.owner);
  const [trigger] = await w.server.db
    .insert(schema.messages)
    .values({
      orgId: w.org.orgId,
      channelId: s.channelId,
      threadId: s.rootId,
      authorType: "person",
      authorUserId: w.ids.owner,
      body: "test it",
    })
    .returning({ id: schema.messages.id });
  const [run] = await w.server.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.org.orgId,
      agentId: w.org.agentId,
      channelId: s.channelId,
      threadRootId: s.rootId,
      triggerMessageId: trigger?.id ?? "",
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning({ id: schema.agentRuns.id });
  await w.server.db.insert(schema.agentRunSteps).values([
    {
      orgId: w.org.orgId,
      runId: run?.id ?? "",
      seq: 0,
      kind: "context",
      data: {
        cliTool: {
          id: "c1",
          name: "Bash",
          verb: "run",
          target: "bun test",
          ok: true,
          output: "4 pass",
          meta: { passed: 4 },
        },
      },
    },
    {
      orgId: w.org.orgId,
      runId: run?.id ?? "",
      seq: 1,
      kind: "context",
      data: { cliTool: { id: "c2", name: "Read", verb: "read", target: "a.ts", ok: true } },
    },
  ]);
  const res = await owner(`/code-sessions/${s.id}/commands`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    commands: [
      {
        id: "c1",
        runId: run?.id,
        threadId: s.rootId,
        command: "bun test",
        ok: true,
        meta: { passed: 4 },
        output: "4 pass",
        at: expect.any(String),
      },
    ],
  });
  expect((await w.api(w.ana)(`/code-sessions/${s.id}/commands`)).status).toBe(403);
});

test("the link a milestone notice opens: the session as it stands now, for who reads that conversation", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const [asked] = await w.server.db
    .insert(schema.messages)
    .values({
      orgId: w.org.orgId,
      channelId: w.org.channelId,
      authorType: "person",
      authorUserId: w.ids.owner,
      body: "@dev fix the countdown",
    })
    .returning({ id: schema.messages.id });
  const s = await codeSession(w, box.machineId, {
    from: { channelId: w.org.channelId, messageId: asked?.id ?? "" },
  });
  const rowOf = async () =>
    (await w.server.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, s.id)))[0] as CodeSessionRow;
  const tell = async (milestone: "pr_opened" | "pr_merged" | "closed") =>
    tellCodeSessionOrigin({ db: w.server.db, pubsub: w.server.adapters.pubsub }, await rowOf(), milestone, {
      number: 12,
      url: "https://github.com/acme/rockets/pull/12",
    });
  expect(await tell("pr_opened")).toBe(true);
  const [notice] = await w.server.db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.channelId, w.org.channelId),
        sql`${schema.messages.meta}->'notice'->>'kind' = 'code_session'`,
      ),
    );
  const noticeId = notice?.id ?? "";
  const link = async (as: Browser, messageId = noticeId) => w.api(as)(`/code-sessions/links/${messageId}`);
  const owner = async () => {
    const res = await link(w.owner);
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  // Before `{sessionId}`: `links` isn't a session's id.
  expect(await owner()).toEqual({
    sessionId: s.id,
    title: "Fix the countdown",
    repo: "acme/rockets",
    local: false,
    agentId: w.org.agentId,
    state: "open",
    pr: null,
    stat: { files: 0, added: 0, removed: 0, at: null },
    member: true,
  });
  await setSession(s.id, { prNumber: 12, prUrl: "https://github.com/acme/rockets/pull/12", files: 2, added: 9 });
  expect(await owner()).toMatchObject({
    state: "pr",
    pr: { number: 12, url: "https://github.com/acme/rockets/pull/12" },
    stat: { files: 2, added: 9, removed: 0 },
  });
  expect(await tell("pr_merged")).toBe(true);
  expect(await owner()).toMatchObject({ state: "merged" });

  // Bia reads #general but isn't in the session: its card opens nothing for her.
  const forBia = await link(w.bia);
  expect(forBia.status).toBe(200);
  expect(await forBia.json()).toMatchObject({ sessionId: s.id, member: false });
  // Someone who doesn't read that conversation, any other message, and an unknown one: not found.
  await w.server.db
    .delete(schema.channelMembers)
    .where(and(eq(schema.channelMembers.channelId, w.org.channelId), eq(schema.channelMembers.userId, w.ids.ana)));
  expect((await link(w.ana)).status).toBe(404);
  expect((await link(w.owner, asked?.id)).status).toBe(404);
  expect((await link(w.owner, s.rootId)).status).toBe(404);
  expect((await link(w.owner, crypto.randomUUID())).status).toBe(404);

  // Closed: said so, and it opens for nobody.
  await setSession(s.id, { prNumber: null, prUrl: null, archivedAt: new Date() });
  expect(await owner()).toMatchObject({ state: "closed", member: false, pr: null });
});

test("the session's own read carries its phones, its writer, its conversations and whether a close keeps work; the list doesn't", async () => {
  const w = await world();
  const box = await computerOf(w, w.owner);
  const s = await codeSession(w, box.machineId);
  const owner = w.api(w.owner);
  await setSession(s.id, { baseFrom: "remote", baseBranch: "main" });
  const one = (await (await owner(`/code-sessions/${s.id}`)).json()) as Record<string, unknown>;
  expect(one).toMatchObject({
    id: s.id,
    baseBranch: "main",
    baseFrom: "remote",
    devices: [],
    writer: null,
    conversations: [{ rootId: s.rootId, n: 1 }],
    savesOnClose: true,
  });
  const list = (await (await owner("/code-sessions")).json()) as { sessions: Record<string, unknown>[] };
  const listed = list.sessions.find((x) => x.id === s.id);
  expect(listed).toMatchObject({ id: s.id, baseFrom: "remote" });
  for (const field of ["devices", "writer", "conversations", "savesOnClose"]) expect(listed).not.toHaveProperty(field);

  // A run of the session holds its write: the read says which conversation, and whether it waits on someone.
  const [run] = await w.server.db
    .insert(schema.agentRuns)
    .values({
      orgId: w.org.orgId,
      agentId: w.org.agentId,
      channelId: s.channelId,
      threadRootId: s.rootId,
      triggerMessageId: s.rootId,
      trigger: "mention",
      hop: 1,
      status: "waiting_approval",
    })
    .returning({ id: schema.agentRuns.id });
  await setSession(s.id, { writerRunId: run?.id ?? "" });
  expect(((await (await owner(`/code-sessions/${s.id}`)).json()) as { writer: unknown }).writer).toEqual({
    kind: "conversation",
    n: 1,
    threadId: s.rootId,
    waits: "approval",
    runId: run?.id,
  });
  // An older computer doesn't keep what wasn't committed.
  await w.server.db
    .update(schema.machines)
    .set({ protocol: WORKTREE_SAVE_PROTOCOL - 1 })
    .where(eq(schema.machines.id, box.machineId));
  expect(((await (await owner(`/code-sessions/${s.id}`)).json()) as { savesOnClose: boolean }).savesOnClose).toBe(
    false,
  );
});
