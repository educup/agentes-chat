import { expect, test } from "bun:test";
import { MutationObserver, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ApiClient, Me, Message, SnapshotStorage } from "../src/index";
import {
  createSnapshot,
  keys,
  MISSIONS_WAITING_COUNT,
  readSnapshot,
  reconcileMessageDeletions,
  SNAPSHOT_MAX_AGE_MS,
  SNAPSHOT_VERSION,
  trackDisplayedMessagePage,
} from "../src/index";
import { recentConversations } from "../src/lib/recent";

const memory = () => {
  let value: string | null = null;
  const store: SnapshotStorage & { value: () => string | null } = {
    read: async () => value,
    write: async (v) => {
      value = v;
    },
    remove: async () => {
      value = null;
    },
    value: () => value,
  };
  return store;
};

const me = (id: string): Me => ({ user: { id, name: id, email: `${id}@acme.test` } as Me["user"], organizations: [] });

const msg = (id: string, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c1",
  threadId: null,
  author: { type: "person", id: "u1" },
  body: id,
  mentionedAgentIds: [],
  agentRunId: null,
  meta: {},
  createdAt: "2026-10-21T10:00:00.000Z",
  ...over,
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test("reconnect scrubs a missed deletion in an older page and immediately rewrites the saved snapshot", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  const dead = msg("deleted", { body: "redact this copy" });
  const quoted = msg("reply", {
    body: "> redact this copy\nKeep this comment",
    meta: { quotes: [{ text: "redact this copy", source: { kind: "message", messageId: dead.id } }] },
  });
  qc.setQueryData(keys.messages("o1", "c1"), [quoted]);
  qc.setQueryData(keys.olderPages("o1", "c1"), { pages: [dead], done: true });
  const detached = msg("only-on-screen");
  const untrack = trackDisplayedMessagePage(qc, "o1", "c1", [detached]);
  const snapshot = createSnapshot(qc, store, { saveAfterMs: 60_000 });
  const stop = snapshot.start();
  await snapshot.flush();
  expect(store.value()).toContain("redact this copy");
  const tombstone = { ...dead, body: "", deletedAt: "2026-10-22T10:00:00.000Z" };
  const api = {
    chat: {
      messages: async (_org, _channel, options) => {
        expect(options?.deletedIds).toEqual([quoted.id, dead.id, detached.id]);
        return [tombstone];
      },
    },
  } as ApiClient;
  await reconcileMessageDeletions(api, qc, "o1", "c1");
  await tick();
  expect(qc.getQueryData(keys.olderPages("o1", "c1"))).toMatchObject({ pages: [tombstone] });
  expect(qc.getQueryData(keys.messages("o1", "c1"))).toMatchObject([{ body: "Keep this comment" }]);
  expect(store.value()).not.toContain("redact this copy");
  untrack();
  stop();
});

test("keeps the lists and the latest messages of a chat, without anything off the list or still sending", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  qc.setQueryData(keys.sidebarItems("o1"), { wiki: "always" });
  qc.setQueryData(keys.overview("o1"), { approvalsWaitingForMe: 2 });
  const waiting = keys.missionList("o1", JSON.stringify(MISSIONS_WAITING_COUNT));
  qc.setQueryData(waiting, { missions: [], counts: { waitingYou: 1 } });
  const missoes = keys.missionList("o1", JSON.stringify({ status: "open" }));
  qc.setQueryData(missoes, { missions: [], counts: { waitingYou: 1 } });
  qc.setQueryData(keys.credentials("o1"), [{ id: "secret" }]);
  const many = Array.from({ length: 60 }, (_, i) => msg(`m${i}`));
  qc.setQueryData(keys.messages("o1", "c1"), [...many, msg("local", { local: "pending" })]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  expect(next.getQueryData<Me>(keys.me)?.user.id).toBe("u1");
  expect(next.getQueryData(keys.channels("o1"))).toEqual([{ id: "c1" }]);
  // Where I put the sidebar's tools and the counts that list one "when there's something": none moves in when the
  // server answers. The Missões tab's lists aren't kept.
  expect(next.getQueryData(keys.sidebarItems("o1"))).toEqual({ wiki: "always" });
  expect(next.getQueryData(keys.overview("o1"))).toEqual({ approvalsWaitingForMe: 2 });
  expect(next.getQueryData(waiting)).toEqual({ missions: [], counts: { waitingYou: 1 } });
  expect(next.getQueryData(missoes)).toBeUndefined();
  expect(next.getQueryData(keys.credentials("o1"))).toBeUndefined();
  const kept = next.getQueryData<Message[]>(keys.messages("o1", "c1")) ?? [];
  expect(kept).toHaveLength(50);
  expect(kept[0]?.id).toBe("m10");
  expect(kept.at(-1)?.id).toBe("m59");
});

test("a request that waits for the network isn't kept: what it carries stays in memory", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  onlineManager.setOnline(false);
  try {
    const connect = new MutationObserver(qc, { mutationFn: async (_typed: { apiKey: string }) => null });
    void connect.mutate({ apiKey: "fake-typed-key" }).catch(() => {});
    await tick();
    expect(connect.getCurrentResult().isPaused).toBe(true);
    await createSnapshot(qc, store).flush();
    expect(store.value()).toContain("u1");
    expect(store.value()).not.toContain("fake-typed-key");
  } finally {
    onlineManager.setOnline(true);
  }
});

test("only the most recently updated chats are kept, with their roster", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  for (let i = 0; i < 12; i++) {
    qc.setQueryData(keys.messages("o1", `c${i}`), [msg(`m${i}`)], { updatedAt: 1_000 + i });
    qc.setQueryData(keys.roster("o1", `c${i}`), [], { updatedAt: 1_000 + i });
  }
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  await createSnapshot(next, store).restore();
  expect(next.getQueryData(keys.messages("o1", "c11"))).toBeDefined();
  expect(next.getQueryData(keys.roster("o1", "c2"))).toBeDefined();
  expect(next.getQueryData(keys.messages("o1", "c1"))).toBeUndefined();
  expect(next.getQueryData(keys.roster("o1", "c1"))).toBeUndefined();
});

test("nothing is saved without a signed-in person", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await createSnapshot(qc, store).flush();
  expect(store.value()).toBeNull();
});

test("clearing the cache (sign-out, sign-in, 401) drops the snapshot", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  const snapshot = createSnapshot(qc, store);
  const stop = snapshot.start();
  await snapshot.flush();
  expect(store.value()).not.toBeNull();
  qc.clear();
  await tick();
  expect(store.value()).toBeNull();
  stop();
});

test("an account waiting for its deletion is never kept: its screen is the server's to say, and what was saved goes", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  const snapshot = createSnapshot(qc, store);
  await snapshot.flush();
  expect(store.value()).not.toBeNull();
  const waiting = me("u1");
  waiting.user.deletion = { dueAt: "2026-11-18T10:00:00.000Z", requestedAt: "2026-11-11T10:00:00.000Z" };
  qc.setQueryData(keys.me, waiting);
  await snapshot.flush();
  expect(store.value()).toBeNull();
});

test("a saved account that waits for its deletion isn't put back: the snapshot goes", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  await createSnapshot(qc, store).flush();
  const saved = JSON.parse(store.value() ?? "");
  saved.state.queries[0].state.data.user.deletion = {
    dueAt: "2026-11-18T10:00:00.000Z",
    requestedAt: "2026-11-11T10:00:00.000Z",
  };
  await store.write(JSON.stringify(saved));

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(false);
  expect(next.getQueryData(keys.me)).toBeUndefined();
  expect(store.value()).toBeNull();
});

test("someone else on this device: the snapshot and the previous person's workspace data go", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  const snapshot = createSnapshot(next, store);
  const stop = snapshot.start();
  await snapshot.restore();
  next.setQueryData(keys.me, me("u2"));
  await tick();
  expect(store.value()).toBeNull();
  expect(next.getQueryData(keys.channels("o1"))).toBeUndefined();
  stop();
});

test("an old or other-version snapshot is ignored and dropped", async () => {
  const store = memory();
  const state = { mutations: [], queries: [] };
  await store.write(JSON.stringify({ v: SNAPSHOT_VERSION + 1, savedAt: Date.now(), owner: "u1", state }));
  expect(await createSnapshot(new QueryClient(), store).restore()).toBe(false);
  expect(store.value()).toBeNull();

  const savedAt = Date.now() - SNAPSHOT_MAX_AGE_MS - 1;
  await store.write(JSON.stringify({ v: SNAPSHOT_VERSION, savedAt, owner: "u1", state }));
  expect(await createSnapshot(new QueryClient(), store).restore()).toBe(false);
  expect(store.value()).toBeNull();
});

test("recent conversations: unread first, then the latest activity, channels I'm in and DMs", () => {
  const channel = (id: string, at: string, over: object = {}) =>
    ({ id, isMember: true, unreadCount: 0, lastMessage: { createdAt: at }, ...over }) as never;
  const dm = (channelId: string, at: string, unread = 0) =>
    ({ channelId, unread, lastMessage: { createdAt: at } }) as never;
  const ids = recentConversations(
    [
      channel("old", "2026-10-01T00:00:00Z"),
      channel("new", "2026-10-20T00:00:00Z"),
      channel("unread", "2026-09-01T00:00:00Z", { unreadCount: 3 }),
      channel("notMine", "2026-10-21T00:00:00Z", { isMember: false }),
      channel("empty", "", { lastMessage: null }),
    ],
    [dm("dm", "2026-10-19T00:00:00Z")],
    3,
  );
  expect(ids).toEqual(["unread", "new", "dm"]);
});

test("a chat's agents' questions and thread links are kept with its messages: opened from the snapshot, its rows are whole", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.messages("o1", "c1"), [msg("m1")]);
  qc.setQueryData(keys.consultations("o1", "c1"), [{ id: "q1" }]);
  qc.setQueryData(keys.channelThreads("o1", "c1", "all"), { threads: [{ id: "m1", replyCount: 2 }] });
  // Archived threads, and a chat whose messages aren't kept, are not.
  qc.setQueryData(keys.channelThreads("o1", "c1", "archived"), { threads: [] });
  qc.setQueryData(keys.consultations("o1", "c2"), [{ id: "q2" }]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  expect(next.getQueryData(keys.consultations("o1", "c1"))).toEqual([{ id: "q1" }]);
  expect(next.getQueryData(keys.channelThreads("o1", "c1", "all"))).toEqual({ threads: [{ id: "m1", replyCount: 2 }] });
  // Counted as fetched: the conversation doesn't wait on them to show.
  expect(next.getQueryState(keys.consultations("o1", "c1"))?.dataUpdateCount ?? 0).toBeGreaterThan(0);
  expect(next.getQueryData(keys.channelThreads("o1", "c1", "archived"))).toBeUndefined();
  expect(next.getQueryData(keys.consultations("o1", "c2"))).toBeUndefined();
});

test("the conversation list's threads are kept, their first page only: a launch draws them with the channels and DMs", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  const list = keys.threadList("o1", { tab: "all", mine: true, limit: 50 });
  qc.setQueryData(list, {
    pages: [
      { threads: [{ id: "t1" }], nextCursor: "a" },
      { threads: [{ id: "t2" }], nextCursor: null },
    ],
    pageParams: ["", "a"],
  });
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  expect(next.getQueryData(list)).toEqual({ pages: [{ threads: [{ id: "t1" }], nextCursor: "a" }], pageParams: [""] });
});

test("a kept chat's cards are kept with what they show: opened from the snapshot, a card draws whole, never a file's tile first", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  const refs = [
    { id: "card", version: 2, title: "Próximo passo" },
    { id: "doc", version: 1, title: "Notas" },
  ];
  qc.setQueryData(keys.messages("o1", "c1"), [msg("m1", { meta: { artifacts: refs } })]);
  qc.setQueryData(keys.artifact("o1", "card", 2), { id: "card", kind: "choices", shownVersion: 2 });
  qc.setQueryData(keys.choices("o1", "card"), { id: "card", answer: null });
  // A file is a tile of one size, and a card no kept message shows is nobody's.
  qc.setQueryData(keys.artifact("o1", "doc", 1), { id: "doc", kind: "document", shownVersion: 1 });
  qc.setQueryData(keys.poll("o1", "elsewhere"), { id: "elsewhere", votes: [] });
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  expect(next.getQueryData(keys.artifact("o1", "card", 2))).toEqual({ id: "card", kind: "choices", shownVersion: 2 });
  expect(next.getQueryData(keys.choices("o1", "card"))).toEqual({ id: "card", answer: null });
  expect(next.getQueryData(keys.artifact("o1", "doc", 1))).toBeUndefined();
  expect(next.getQueryData(keys.poll("o1", "elsewhere"))).toBeUndefined();
});

test("leaving with nothing new since the last save writes nothing; leaving after a change writes it", async () => {
  const qc = new QueryClient();
  const store = memory();
  let writes = 0;
  const counting: SnapshotStorage = {
    ...store,
    write: async (v) => {
      writes++;
      await store.write(v);
    },
  };
  qc.setQueryData(keys.me, me("u1"));
  const snapshot = createSnapshot(qc, counting, { saveAfterMs: 60_000 });
  const stop = snapshot.start();
  await snapshot.flush();
  expect(writes).toBe(1);
  // The notification shade, a quick look at another app: nothing changed meanwhile.
  await snapshot.flush();
  await snapshot.flush();
  expect(writes).toBe(1);
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await snapshot.flush();
  expect(writes).toBe(2);
  stop();
  // Not following the cache any more: a flush writes, as it can't know.
  await snapshot.flush();
  expect(writes).toBe(3);
});

test("restored snapshot queries show immediately and still revalidate on mount inside staleTime", async () => {
  const qc = new QueryClient();
  const store = memory();
  const staleAgent = { id: "a1", brain: { kind: "claude_code", model: "Opus 5.5" } };
  const freshAgent = { id: "a1", brain: { kind: "claude_code", model: "Fable 5.2" } };
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.agents("o1"), [staleAgent]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  // Instant paint from the snapshot, marked stale so mounted queries revalidate right away.
  expect(next.getQueryData(keys.agents("o1"))).toEqual([staleAgent]);
  expect(next.getQueryState(keys.agents("o1"))?.isInvalidated).toBe(true);

  let fetches = 0;
  const obs = new QueryObserver(next, {
    queryKey: keys.agents("o1"),
    queryFn: async () => {
      fetches++;
      return [freshAgent];
    },
    staleTime: 30_000,
  });
  const unsub = obs.subscribe(() => {});
  await new Promise((r) => setTimeout(r, 20));
  unsub();

  expect(fetches).toBe(1);
  expect(next.getQueryData(keys.agents("o1"))).toEqual([freshAgent]);
});

test("restored with their own ages (revalidate: stale): staleTime decides on mount, and revalidateRestored reads what the snapshot drew", async () => {
  const qc = new QueryClient();
  const store = memory();
  const saved = { id: "a1", brain: { kind: "claude_code", model: "Opus 5.5" } };
  const fresh = { id: "a1", brain: { kind: "claude_code", model: "Fable 5.2" } };
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.agents("o1"), [saved]);
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  const snapshot = createSnapshot(next, store, { revalidate: "stale" });
  const stop = snapshot.start();
  expect(await snapshot.restore()).toBe(true);
  expect(next.getQueryState(keys.agents("o1"))?.isInvalidated).toBe(false);
  expect(next.getQueryState(keys.agents("o1"))?.dataUpdatedAt).toBe(qc.getQueryState(keys.agents("o1"))?.dataUpdatedAt);

  // Mounted inside its staleTime: drawn from the snapshot, no request yet.
  let fetches = 0;
  const agents = new QueryObserver(next, {
    queryKey: keys.agents("o1"),
    queryFn: async () => {
      fetches++;
      return [fresh];
    },
    staleTime: 30_000,
  });
  const unsub = agents.subscribe(() => {});
  await tick();
  expect(fetches).toBe(0);
  expect(next.getQueryData(keys.agents("o1"))).toEqual([saved]);

  // Once the app is in view: what is on screen reads again, the rest is marked to read as it mounts.
  await snapshot.revalidateRestored();
  expect(fetches).toBe(1);
  expect(next.getQueryData(keys.agents("o1"))).toEqual([fresh]);
  expect(next.getQueryState(keys.channels("o1"))?.isInvalidated).toBe(true);
  // Only once.
  await snapshot.revalidateRestored();
  expect(fetches).toBe(1);
  unsub();
  stop();
});

test("a restored query fetched since isn't read again by revalidateRestored; one the app only wrote into is", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.agents("o1"), [{ id: "a1" }]);
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await createSnapshot(qc, store).flush();

  const next = new QueryClient();
  const snapshot = createSnapshot(next, store, { revalidate: "stale" });
  const stop = snapshot.start();
  await snapshot.restore();
  const counts = { agents: 0, channels: 0 };
  const watch = (key: readonly unknown[], name: keyof typeof counts) =>
    new QueryObserver(next, {
      queryKey: key,
      queryFn: async () => {
        counts[name]++;
        return [];
      },
      staleTime: 30_000,
    }).subscribe(() => {});
  const offAgents = watch(keys.agents("o1"), "agents");
  const offChannels = watch(keys.channels("o1"), "channels");
  // Fetched from the server since the launch, and written into by the app (a socket's event).
  await next.refetchQueries({ queryKey: keys.agents("o1") });
  next.setQueryData(keys.channels("o1"), [{ id: "c1" }, { id: "c2" }]);
  expect(counts).toEqual({ agents: 1, channels: 0 });
  await snapshot.revalidateRestored();
  expect(counts).toEqual({ agents: 1, channels: 1 });
  offAgents();
  offChannels();
  stop();
});

test("a snapshot read at once (readSnapshot) restores synchronously, before anything renders", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  await createSnapshot(qc, store).flush();

  const saved = readSnapshot(store.value());
  expect(saved?.owner).toBe("u1");
  const next = new QueryClient();
  createSnapshot(next, store, { revalidate: "stale" }).restoreSaved(saved as NonNullable<typeof saved>);
  expect(next.getQueryData(keys.channels("o1"))).toEqual([{ id: "c1" }]);

  // Nothing, unreadable, another version, too old, or an account waiting for its deletion: nothing to restore.
  expect(readSnapshot(null)).toBeNull();
  expect(readSnapshot("{not json")).toBeNull();
  const raw = JSON.parse(store.value() ?? "");
  expect(readSnapshot(JSON.stringify({ ...raw, v: SNAPSHOT_VERSION + 1 }))).toBeNull();
  expect(readSnapshot(store.value(), raw.savedAt + SNAPSHOT_MAX_AGE_MS + 1)).toBeNull();
  raw.state.queries[0].state.data.user.deletion = { dueAt: "2026-11-18T10:00:00.000Z" };
  expect(readSnapshot(JSON.stringify(raw))).toBeNull();
});

test("a save turns into text only the queries that changed since the last one", async () => {
  const qc = new QueryClient();
  const store = memory();
  qc.setQueryData(keys.me, me("u1"));
  qc.setQueryData(keys.channels("o1"), [{ id: "c1" }]);
  qc.setQueryData(keys.agents("o1"), [{ id: "a1" }]);
  const snapshot = createSnapshot(qc, store);
  await snapshot.flush();
  const first = JSON.parse(store.value() ?? "");
  await Bun.sleep(5);
  qc.setQueryData(keys.agents("o1"), [{ id: "a1" }, { id: "a2" }]);
  await snapshot.flush();
  const second = JSON.parse(store.value() ?? "");
  type Saved = { queryHash: string; dehydratedAt: number; state: { data: unknown } };
  const byHash = (s: { state: { queries: Saved[] } }) => new Map(s.state.queries.map((q) => [q.queryHash, q]));
  const [before, after] = [byHash(first), byHash(second)];
  const channels = JSON.stringify(keys.channels("o1"));
  const agents = JSON.stringify(keys.agents("o1"));
  // The same text for what didn't change (down to when it was first written), new text for what did.
  expect(after.get(channels)).toEqual(before.get(channels));
  expect(after.get(agents)?.dehydratedAt).toBeGreaterThan(before.get(agents)?.dehydratedAt ?? 0);
  expect(after.get(agents)?.state.data).toEqual([{ id: "a1" }, { id: "a2" }]);
  expect(second.savedAt).toBeGreaterThan(first.savedAt);

  // What it restores is the cache as it is now.
  const next = new QueryClient();
  expect(await createSnapshot(next, store).restore()).toBe(true);
  expect(next.getQueryData(keys.agents("o1"))).toEqual([{ id: "a1" }, { id: "a2" }]);
  expect(next.getQueryData(keys.channels("o1"))).toEqual([{ id: "c1" }]);
});
