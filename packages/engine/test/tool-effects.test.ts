import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { postPersonMessage } from "../src";
import {
  absorbBrowserCall,
  absorbToolData,
  BROWSER_TRAIL_MAX,
  filesLeftOff,
  filesLeftOffNote,
  mergeToolEffects,
  REPLY_FILES_MAX,
  storedTranscript,
  type ToolSideEffects,
  takeBridgeResult,
} from "../src/run-tools";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

describe("pages a run's reply sends", () => {
  test("a page asked for again, here or through the bridge, keeps one button where it was first asked for", () => {
    const t: ToolSideEffects = {};
    absorbToolData(t, { appView: { kind: "board", id: "org" } });
    absorbToolData(t, { appView: { kind: "screen", id: "ada" } });
    absorbToolData(t, { appView: { kind: "board", id: "org" } });
    mergeToolEffects(t, {
      views: [
        { kind: "screen", id: "ada" },
        { kind: "task", id: "t1", number: 1 },
        { kind: "task", id: "t1", number: 1 },
      ],
    });
    expect(t.views).toEqual([
      { kind: "board", id: "org" },
      { kind: "screen", id: "ada" },
      { kind: "task", id: "t1", number: 1 },
    ]);
  });
});

describe("files a run's tools leave for its reply", () => {
  test("the same file twice (kept by the bridge and taken again, or saved again) is one card, newest version", () => {
    const t: ToolSideEffects = {};
    absorbToolData(t, { artifact: { id: "a", version: 1, title: "plan.md" } });
    mergeToolEffects(t, { artifacts: [{ id: "a", version: 1, title: "plan.md" }] });
    mergeToolEffects(t, { artifacts: [{ id: "b", version: 1, title: "chart.png" }] });
    // Renamed with its new version: the card and the agent's context read the newest title.
    absorbToolData(t, { artifact: { id: "a", version: 2, title: "launch plan.md" } });
    expect(t.artifacts).toEqual([
      { id: "a", version: 2, title: "launch plan.md" },
      { id: "b", version: 1, title: "chart.png" },
    ]);
  });

  test("a reply carries at most REPLY_FILES_MAX files; the call whose files found no room says how many", () => {
    const t: ToolSideEffects = {};
    const file = (i: number, version = 1) => ({ id: `f${i}`, version, title: `clip-${i}.mp4` });
    for (let i = 0; i < REPLY_FILES_MAX - 1; i++) absorbToolData(t, { artifact: file(i) });
    const batch = { artifacts: [file(100), file(101), file(102)] };
    absorbToolData(t, batch);
    expect(t.artifacts?.length).toBe(REPLY_FILES_MAX);
    expect(filesLeftOff(t, batch)).toBe(2);
    // A new version of a file already on it still replaces its card; a file the bridge kept finds no room either.
    absorbToolData(t, { artifact: file(0, 2) });
    expect(t.artifacts?.[0]).toEqual(file(0, 2));
    expect(filesLeftOff(t, { artifact: file(0, 2) })).toBe(0);
    mergeToolEffects(t, { artifacts: [file(200)] });
    expect(t.artifacts?.some((a) => a.id === "f200")).toBe(false);
    expect(filesLeftOff(t, undefined)).toBe(0);
    expect(filesLeftOffNote(2)).toContain(`2 files are saved in the Drive but not attached to your reply`);
  });

  test("the engine saving its copy keeps what the bridge left on the run, and never brings back what it took", async () => {
    f = await setup();
    const fx = f;
    const trigger = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "make the QR screenshot",
    });
    const kept = { artifacts: [{ id: "file-1", version: 1, title: "qr.png" }] };
    const [run] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        startedAt: new Date(),
        // A run picked up again (a retry, a resume) with what the bridge kept still on it.
        transcript: {
          system: [],
          messages: [],
          postedUpTo: 0,
          postedCount: 0,
          deltaSeq: 0,
          bridgeEffects: kept,
          bridgeCalls: 2,
        },
      })
      .returning();
    if (!run) throw new Error("no run");
    const save = (t: object) =>
      fx.db
        .update(schema.agentRuns)
        .set({ transcript: storedTranscript(t) })
        .where(eq(schema.agentRuns.id, run.id));
    const stored = async () =>
      (await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id)))[0]?.transcript as Record<
        string,
        unknown
      >;
    // A save of the engine's copy (which knows nothing of it) keeps what the bridge left.
    await save({ system: [], messages: [{ role: "user", content: "x" }], postedUpTo: 1, postedCount: 0, deltaSeq: 0 });
    expect((await stored()).bridgeEffects).toEqual(kept);
    expect((await stored()).bridgeCalls).toBe(2);
    expect((await stored()).postedUpTo).toBe(1);
    // Taken once; a later save of a stale copy that still has it doesn't bring it back.
    expect(await takeBridgeResult(fx.db, run.id)).toEqual({ effects: kept, calls: 2 });
    await save({
      system: [],
      messages: [],
      postedUpTo: 2,
      postedCount: 0,
      deltaSeq: 0,
      bridgeEffects: kept,
      bridgeCalls: 2,
    });
    expect((await stored()).bridgeEffects).toBeUndefined();
    expect((await stored()).bridgeCalls).toBeUndefined();
    expect((await takeBridgeResult(fx.db, run.id)).effects).toBeNull();
  });
});

describe("where the agent browsed, for the card after the run", () => {
  const at = new Date("2026-10-20T21:10:00.000Z");

  test("browser calls are kept with the site of an open (no query string); other tools are not", () => {
    const t: ToolSideEffects = {};
    const url = "https://www.airbnb.com.br/rooms/1?token=x";
    absorbBrowserCall(t, { name: "browser_open", input: { url } }, false, at);
    absorbBrowserCall(t, { name: "mcp__agentes__browser_click", input: { ref: "e2" } }, true, at);
    absorbBrowserCall(t, { name: "read_file", input: { path: "a.md" } }, false, at);
    expect(t.browser).toEqual([
      { tool: "browser_open", detail: "www.airbnb.com.br/rooms/1", at: at.toISOString(), opened: true },
      { tool: "browser_click", at: at.toISOString(), failed: true },
    ]);
  });

  test("an open that was refused, or waits for an approval, isn't marked opened", () => {
    const t: ToolSideEffects = {};
    const call = { name: "mcp__agentes__browser_open", input: { url: "https://made.example.com/" } };
    absorbBrowserCall(t, call, true, at);
    absorbBrowserCall(t, call, null, at);
    expect(t.browser).toEqual([
      { tool: "browser_open", detail: "made.example.com", at: at.toISOString(), failed: true },
      { tool: "browser_open", detail: "made.example.com", at: at.toISOString() },
    ]);
  });

  test("the bridge's calls join the loop's, and only the latest ones are kept", () => {
    const t: ToolSideEffects = {};
    absorbBrowserCall(t, { name: "browser_read", input: {} }, false, at);
    mergeToolEffects(t, {
      browser: Array.from({ length: BROWSER_TRAIL_MAX }, () => ({ tool: "browser_click", at: at.toISOString() })),
    });
    expect(t.browser).toHaveLength(BROWSER_TRAIL_MAX);
    expect(t.browser?.every((s) => s.tool === "browser_click")).toBe(true);
  });
});
