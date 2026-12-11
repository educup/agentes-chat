import { afterEach, expect, test } from "bun:test";
import { BROWSER_PICTURE, BROWSER_PICTURE_PROTOCOL, type MachineRequest } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  BROWSER_SCOPE,
  type BrowserLiveDeps,
  type BrowserLiveMessage,
  createBrowserLive,
  desktopPicture,
  desktopStatus,
  ForbiddenError,
  grantScopes,
  keepAgentPicture,
  type MachineCaller,
  MachineRequestError,
  type MachineStatus,
  markThreadConfidential,
  postPersonMessage,
  pruneAgentPictures,
  startTakeover,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

// The agent's computer opens for a person, and keeps its last picture (ADR 0040 §22).

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

const PICTURE = { data: Buffer.from("a page").toString("base64"), width: 640, height: 400 };

/** An agent on a person's Mac: a browser, no screens. `status` changes what the computer says of itself. */
async function onMac(answer: (r: MachineRequest) => unknown = () => undefined) {
  f = await setup({ machines: true });
  const mac = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "MacBook" });
  await f.db.update(schema.agents).set({ machineId: mac.machineId }).where(eq(schema.agents.id, f.agent.id));
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: BROWSER_SCOPE }]);
  const status: Partial<MachineStatus> = { online: true, protocol: BROWSER_PICTURE_PROTOCOL };
  const calls: string[] = [];
  const woken: string[] = [];
  const hub = {
    isLocal: () => true,
    status: async (id: string) =>
      ({
        id,
        orgId: f.org.id,
        name: "MacBook",
        kind: "person",
        executors: { browser: { available: true } },
        access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
        ...status,
      }) as unknown as MachineStatus,
    call: async (_id: string, r: MachineRequest) => {
      calls.push(r.op === "browser.act" ? `act:${r.command}` : r.op);
      const answered = answer(r);
      if (answered !== undefined) return answered;
      if (r.op === "browser.picture") return { picture: PICTURE };
      return r.op === "browser.act" ? { success: true, data: {} } : {};
    },
    wake: async (id: string) => void woken.push(id),
  } as unknown as BrowserLiveDeps["hub"] & MachineCaller;
  const at = { orgId: f.org.id, agentId: f.agent.id, machineId: mac.machineId };
  return {
    hub,
    status,
    calls,
    woken,
    at,
    keep: () => keepAgentPicture(f.db, hub, at),
    ask: (userId: string) => desktopPicture({ db: f.db, hub }, userId, f.org.id, f.agent.id),
    rows: () => f.db.select().from(schema.agentPictures),
  };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
};

test("a closed browser opens for whoever opened the agent's computer, and stays closed for a card", async () => {
  let open = false;
  const t = await onMac((r) => {
    if (r.op === "browser.stream.start" && !open) throw new MachineRequestError("browser_closed", "isn't open");
    if (r.op === "browser.act") open = true;
    return undefined;
  });
  const live = createBrowserLive({ db: f.db, pubsub: f.pubsub, hub: t.hub, stopDelayMs: 1 });
  const watch = async (opens: boolean) => {
    const got: BrowserLiveMessage[] = [];
    const viewer = { userId: f.owner.id, send: (m: BrowserLiveMessage) => got.push(m), open: () => opens };
    return { got, ...(await live.watch(viewer, f.org.id, f.agent.id)) };
  };
  const card = await watch(false);
  expect(card.got.at(-1)).toMatchObject({ type: "browser.unavailable", reason: "closed" });
  expect(t.calls).toEqual(["browser.stream.start"]);
  card.stop();

  t.calls.length = 0;
  const dialog = await watch(true);
  await until(() => t.calls.length === 3);
  // `tab` goes to no page, and connects: the stream starts, and nobody heard "closed".
  expect(t.calls).toEqual(["browser.stream.start", "act:tab", "browser.stream.start"]);
  expect(dialog.got.some((m) => m.type === "browser.unavailable")).toBe(false);
  dialog.stop();
  live.close();
});

test("a browser that won't open says so once per try, never in a loop", async () => {
  const t = await onMac((r) => {
    if (r.op === "browser.stream.start") throw new MachineRequestError("browser_closed", "isn't open");
    return undefined;
  });
  const live = createBrowserLive({ db: f.db, pubsub: f.pubsub, hub: t.hub, stopDelayMs: 1 });
  const got: BrowserLiveMessage[] = [];
  const viewer = { userId: f.owner.id, send: (m: BrowserLiveMessage) => got.push(m), open: () => true };
  const { stop } = await live.watch(viewer, f.org.id, f.agent.id);
  await until(() => got.some((m) => m.type === "browser.unavailable"));
  await Bun.sleep(20);
  expect(t.calls).toEqual(["browser.stream.start", "act:tab", "browser.stream.start"]);
  stop();
  live.close();
});

test("who may watch the browser sees its last picture, also with its computer offline; nobody else does", async () => {
  const t = await onMac();
  const member = await addMember(f.db, f.org.id, "member", "caio");
  const admin = await addMember(f.db, f.org.id, "admin", "bia");
  expect((await t.ask(f.owner.id)).picture).toBeNull();
  expect(await t.keep()).toBe(true);
  t.status.online = false;
  t.calls.length = 0;
  for (const who of [f.owner.id, admin.id]) {
    expect(await t.ask(who)).toMatchObject({ picture: { ...PICTURE, kept: true }, reason: null });
  }
  await expect(t.ask(member.id)).rejects.toBeInstanceOf(ForbiddenError);
  // Someone in control: only they see it.
  await startTakeover({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.agent.id);
  expect(await t.ask(admin.id)).toEqual({ picture: null, reason: "hidden" });
  expect((await t.ask(f.owner.id)).picture).not.toBeNull();
  // Asking reached no computer and woke none.
  expect(t.calls).toEqual([]);
  expect(t.woken).toEqual([]);
});

test("a card's look at the computer never wakes it; a view that opens it does", async () => {
  const t = await onMac();
  // A server that serves agents' screens.
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "desktop:use" }]);
  await f.db.update(schema.machines).set({
    protocol: BROWSER_PICTURE_PROTOCOL,
    access: { folders: [], tools: { claude: true, codex: true, commands: true, desktop: true } },
    executors: { desktop: { available: true } } as never,
  });
  t.status.online = false;
  const look = (peek: boolean) =>
    desktopStatus({ db: f.db, hub: t.hub }, f.owner.id, f.org.id, f.agent.id, false, peek);
  expect(await look(true)).toMatchObject({ available: false, reason: "offline" });
  await t.ask(f.owner.id);
  expect(t.woken).toEqual([]);
  await look(false);
  expect(t.woken).toEqual([t.at.machineId]);
  expect(t.calls).toEqual([]);
});

test("none is taken offline, below its protocol, of another computer, or during a person's turn", async () => {
  const t = await onMac();
  t.status.online = false;
  expect(await t.keep()).toBe(false);
  t.status.online = true;
  t.status.protocol = BROWSER_PICTURE_PROTOCOL - 1;
  expect(await t.keep()).toBe(false);
  t.status.protocol = BROWSER_PICTURE_PROTOCOL;
  expect(await keepAgentPicture(f.db, t.hub, { ...t.at, machineId: crypto.randomUUID() })).toBe(false);
  await startTakeover({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.agent.id);
  expect(await t.keep()).toBe(false);
  expect(t.calls).toEqual([]);
});

test("one too large is dropped, and no answer keeps the one from before", async () => {
  let picture: typeof PICTURE | null = PICTURE;
  const t = await onMac((r) => (r.op === "browser.picture" ? { picture } : undefined));
  expect(await t.keep()).toBe(true);
  picture = null;
  expect(await t.keep()).toBe(false);
  picture = { ...PICTURE, data: Buffer.alloc(BROWSER_PICTURE.maxBytes + 1).toString("base64") };
  expect(await t.keep()).toBe(false);
  expect((await t.rows()).map((r) => r.data)).toEqual([PICTURE.data]);
});

test("a thread it works in becoming confidential deletes it, and none is taken while that mark stands", async () => {
  const t = await onMac();
  await t.keep();
  const message = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev look at the account",
  });
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, message.id));
  if (!run) throw new Error("no run");
  await markThreadConfidential(f.db, { orgId: f.org.id, channelId: f.general.id, rootId: run.threadRootId });
  expect(await t.rows()).toEqual([]);
  expect(await t.keep()).toBe(false);
  // Its turn ended, and a viewer leaves later: the page may still be the one it read there.
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
  expect(await t.keep()).toBe(false);
  // Past the days what it read there is kept: pictures again.
  await f.db
    .update(schema.agentRuns)
    .set({ createdAt: new Date(Date.now() - 61 * 86_400_000) })
    .where(eq(schema.agentRuns.id, run.id));
  expect(await t.keep()).toBe(true);
});

test("it stops showing, then goes, when the agent is archived, moves, or loses its browser", async () => {
  const t = await onMac();
  const agent = (set: Partial<typeof schema.agents.$inferInsert>) =>
    f.db.update(schema.agents).set(set).where(eq(schema.agents.id, f.agent.id));
  const gone = async () => {
    expect((await t.ask(f.owner.id)).picture).toBeNull();
    expect(await pruneAgentPictures(f.db)).toBe(1);
    expect(await t.rows()).toEqual([]);
  };
  await t.keep();
  expect(await pruneAgentPictures(f.db)).toBe(0);
  await agent({ archivedAt: new Date() });
  await gone();
  await agent({ archivedAt: null });
  await t.keep();
  await agent({ machineId: null });
  await gone();
  await agent({ machineId: t.at.machineId });
  await t.keep();
  await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
  await gone();
});
