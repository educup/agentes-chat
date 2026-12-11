import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { RunConsultation, WorkView } from "../src/api/types";
import {
  consultAskedKey,
  consultBlocksNearEnd,
  consultChoiceKey,
  consultChoiceOf,
  consultChoices,
  consultGroupSummary,
  consultLineKey,
  consultLineState,
  consultLineTarget,
  consultNoticeFolds,
  consultPair,
  consultReasonText,
  consultRows,
  consultSeconds,
  consultsForLine,
  firstOfRun,
  foldsNotice,
  groupsByRun,
  handOffOf,
  pairItemOf,
  placeConsults,
  relayedAnswers,
  shownConsultations,
} from "../src/lib/consult-group";
import { consultTimeText } from "../src/lib/consultations";

const T0 = Date.parse("2026-10-29T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

const q = (over: Partial<RunConsultation> = {}): RunConsultation => ({
  id: "q1",
  runId: "r1",
  agentId: "lia",
  consultedAgentId: "theo",
  consultedRunId: "r-theo",
  status: "open",
  waiting: null,
  question: "How are rates today?",
  answer: null,
  createdAt: iso(0),
  answeredAt: null,
  expiresAt: iso(900),
  ...over,
});

describe("consultLineState", () => {
  const now = T0 + 60_000;
  test("open: working, or waiting on a person", () => {
    expect(consultLineState(q(), now)).toBe("working");
    expect(consultLineState(q({ waiting: "approval" }), now)).toBe("waiting");
    expect(consultLineState(q({ waiting: "input" }), now)).toBe("waiting");
  });
  test("open, waiting for its computer to come back: still out, not on a person", () => {
    expect(consultLineState(q({ waiting: "computer" }), now)).toBe("offline");
    expect(consultLineState(q({ waiting: "computer" }), T0 + 901_000)).toBe("expired");
  });
  test("open, parked because its AI provider is down: still out, not working and not on a person", () => {
    expect(consultLineState(q({ waiting: "outage" }), now)).toBe("offline");
    expect(consultLineKey("offline", q({ waiting: "outage" }))).toBe("chat.consultGroup.waitingProvider");
  });
  test("open, parked at its plan's or budget's limit: says so, never that it waits on an answer", () => {
    expect(consultLineState(q({ waiting: "plan" }), now)).toBe("offline");
    expect(consultLineKey("offline", q({ waiting: "plan" }))).toBe("chat.consultGroup.waitingPlan");
    expect(consultLineKey("offline", q({ waiting: "budget" }))).toBe("chat.consultGroup.waitingBudget");
  });
  test("open past its deadline reads as expired before the worker closes it", () => {
    expect(consultLineState(q(), T0 + 901_000)).toBe("expired");
  });
  test("closed: answered (with words), failed, expired", () => {
    expect(consultLineState(q({ status: "answered", answer: "Up 6 bp" }), now)).toBe("answered");
    expect(consultLineState(q({ status: "failed", answer: "no reply" }), now)).toBe("failed");
    expect(consultLineState(q({ status: "expired" }), now)).toBe("expired");
  });
  test("closed with no words for people: an answer kept from them is still an answer, never a failure", () => {
    expect(consultLineState(q({ status: "answered", answer: null }), now)).toBe("answered");
    expect(consultLineState(q({ status: "answered", answer: "  " }), now)).toBe("answered");
  });
  test("closed by its reason: a note delivered with nothing to answer, no reply, stopped, never started", () => {
    const delivered = q({ kind: "note", status: "answered", answer: null, closeReason: "delivered" });
    expect(consultLineState(delivered, now)).toBe("delivered");
    expect(consultLineKey("delivered", delivered)).toBe("chat.consultation.delivered");
    expect(consultLineState(q({ status: "failed", closeReason: "stopped" }), now)).toBe("stopped");
    expect(consultLineState(q({ status: "failed", closeReason: "chain_stopped" }), now)).toBe("stopped");
    expect(consultLineState(q({ status: "failed", closeReason: "never_started" }), now)).toBe("neverStarted");
    expect(consultLineState(q({ status: "expired", closeReason: "never_started" }), now)).toBe("neverStarted");
    expect(consultLineState(q({ status: "failed", closeReason: "waited_computer" }), now)).toBe("neverStarted");
    expect(consultLineState(q({ status: "failed", closeReason: "run_failed" }), now)).toBe("failed");
    expect(consultGroupSummary([delivered], now)).toMatchObject({ closed: 1, answered: 1, open: false });
    // A hand-off or a question whose run ended without replying: its own state, neither delivered nor unfinished.
    const silent = q({ kind: "note", status: "failed", answer: "no reply", closeReason: "no_reply" });
    expect(consultLineState(silent, now)).toBe("noReply");
    expect(consultLineKey("noReply", silent)).toBe("chat.consultation.noReply");
    expect(consultGroupSummary([silent], now)).toMatchObject({ closed: 1, answered: 0, open: false });
  });
  test("open, its part done, on what it handed to other agents: still out, on no person", () => {
    expect(consultLineState(q({ waiting: "agents" }), now)).toBe("handedOn");
    expect(consultGroupSummary([q({ waiting: "agents" })], now)).toMatchObject({ open: true, waiting: false });
  });
});

describe("the words of a block, by what its run asked or handed off (ADR 0095)", () => {
  const note = (over: Partial<RunConsultation> = {}) => q({ kind: "note", ...over });
  test("each line by its state; only a note that couldn't finish says so its own way", () => {
    expect(consultLineKey("working", note())).toBe("chat.consultGroup.working");
    expect(consultLineKey("waiting", note({ waiting: "approval" }))).toBe("chat.consultGroup.waitingApproval");
    expect(consultLineKey("waiting", note({ waiting: "input" }))).toBe("chat.consultGroup.waitingInput");
    expect(consultLineKey("offline", note())).toBe("chat.consultGroup.waitingComputer");
    expect(consultLineKey("handedOn", note())).toBe("chat.consultGroup.waitingAgents");
    expect(consultLineKey("answered", note())).toBe("chat.consultation.answered");
    expect(consultLineKey("expired", note())).toBe("chat.consultation.expired");
    expect(consultLineKey("failed", note())).toBe("chat.consultation.failedNote");
    expect(consultLineKey("failed", q())).toBe("chat.consultation.failed");
  });
  test("what was asked or handed", () => {
    expect(consultAskedKey(note())).toBe("chat.consultation.wrote");
    expect(consultAskedKey(q())).toBe("chat.consultation.asked");
  });
});

describe("groupsByRun", () => {
  test("by the asking run, each run's oldest first", () => {
    const groups = groupsByRun([
      q({ id: "b", createdAt: iso(5) }),
      q({ id: "x", runId: "r2" }),
      q({ id: "a", createdAt: iso(1) }),
    ]);
    expect([...groups.keys()]).toEqual(["r1", "r2"]);
    expect(groups.get("r1")?.map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("consultRows", () => {
  test("several agents asked at once share a row; a second question to one of them is another", () => {
    const asks = [
      q({ id: "a" }),
      q({ id: "b", consultedAgentId: "rio" }),
      q({ id: "c", kind: "note" }),
      q({ id: "d", agentId: "iris" }),
    ];
    expect(consultRows(asks).map((r) => r.map((c) => c.id))).toEqual([["a", "b", "d"], ["c"]]);
    expect(consultRows([])).toEqual([]);
  });
});

describe("consultGroupSummary", () => {
  test("counts what came back and whether some question is still out", () => {
    const now = T0 + 60_000;
    const s = consultGroupSummary(
      [
        q({ id: "1", status: "answered", answer: "A" }),
        q({ id: "2", status: "failed" }),
        q({ id: "3", waiting: "approval" }),
        q({ id: "4" }),
      ],
      now,
    );
    expect(s).toEqual({ total: 4, closed: 2, answered: 1, open: true, waiting: true });
    expect(consultGroupSummary([q({ status: "answered", answer: "A" })], now)).toMatchObject({
      closed: 1,
      open: false,
      waiting: false,
    });
  });
  test("an agent waiting for its computer keeps the question out, but no one is waited on", () => {
    const now = T0 + 60_000;
    expect(consultGroupSummary([q({ waiting: "computer" })], now)).toEqual({
      total: 1,
      closed: 0,
      answered: 0,
      open: true,
      waiting: false,
    });
  });
});

describe("foldsNotice", () => {
  const notice = (consultationId?: string) => ({
    notice: { kind: "consult_reply", text: "…", refs: consultationId ? { consultationId } : {} },
  });
  test("a consult_reply whose question a reply here shows", () => {
    expect(foldsNotice(notice("q1"), new Set(["q1"]))).toBe(true);
    expect(foldsNotice(notice("q9"), new Set(["q1"]))).toBe(false);
    expect(foldsNotice(notice(), new Set(["q1"]))).toBe(false);
  });
  test("other notices and plain messages never fold", () => {
    const note = { notice: { kind: "agent_note", text: "hi", refs: { consultationId: "q1" } } };
    expect(foldsNotice(note, new Set(["q1"]))).toBe(false);
    expect(foldsNotice(undefined, new Set(["q1"]))).toBe(false);
  });
});

describe("shownConsultations", () => {
  test("only the questions of runs with a reply in view", () => {
    const list = [q({ id: "a", runId: "r1" }), q({ id: "b", runId: "r2" })];
    expect([...shownConsultations(list, new Set(["r1"]))]).toEqual(["a"]);
    expect(shownConsultations(list, new Set()).size).toBe(0);
  });
});

describe("consultSeconds", () => {
  test("until it closed, or until now while open", () => {
    expect(consultSeconds(q({ status: "answered", answeredAt: iso(80) }), T0 + 999_000)).toBe(80);
    expect(consultSeconds(q(), T0 + 12_400)).toBe(12);
  });
});

describe("firstOfRun", () => {
  test("the run's earliest message, whatever the list's order", () => {
    const list = [
      { id: "m3", agentRunId: "r1", createdAt: iso(30) },
      { id: "m1", agentRunId: "r1", createdAt: iso(10) },
      { id: "m2", agentRunId: "r2", createdAt: iso(1) },
    ];
    expect(firstOfRun(list, "r1")).toBe("m1");
    expect(firstOfRun(list, "r9")).toBeNull();
  });
});

describe("consultLineTarget ('Ver' on the phone)", () => {
  const fold = { fold: "line" as const, consultation: q(), messageId: "m3" };
  test("the run's first message, which draws its block, not the one nearest the notice", () => {
    const shown = [
      { id: "m1", agentRunId: "r1", createdAt: iso(10) },
      { id: "x", agentRunId: null, createdAt: iso(20) },
      { id: "m3", agentRunId: "r1", createdAt: iso(30) },
    ];
    expect(consultLineTarget(shown, fold)).toBe("m1");
  });
  test("none of the run's messages shown: the one the fold names", () => {
    expect(consultLineTarget([{ id: "x", agentRunId: "r2", createdAt: iso(1) }], fold)).toBe("m3");
  });
});

// Rows as the conversation draws them: the reply that asked (run r1), others' messages, the answers' notices.
const asked = (id = "ask", runId = "r1") => ({ id, agentRunId: runId });
const said = (id: string) => ({ id, agentRunId: null });
const answerOf = (id: string, consultationId = "q1") => ({
  id,
  agentRunId: null,
  meta: { notice: { kind: "consult_reply", text: "…", refs: { consultationId, runId: "r1" } } },
});

describe("consultNoticeFolds", () => {
  const list = [q({ status: "answered", answer: "Up 6 bp", answeredAt: iso(80) })];

  test("the reply that asked close above: the notice folds away", () => {
    expect(consultNoticeFolds([asked(), answerOf("n1")], list).get("n1")).toEqual({ fold: "hide" });
    // Two messages between them: still close (CONSULT_NEAR_ROWS).
    expect(consultNoticeFolds([asked(), said("a"), said("b"), answerOf("n1")], list).get("n1")).toEqual({
      fold: "hide",
    });
  });

  test("a hand-off whose line is on the reply that handed it: its end is said there alone, however far", () => {
    const reply = { ...asked(), handedWorks: [{ handedBy: { consultationId: "q1" } }] };
    const folds = consultNoticeFolds([reply, said("a"), said("b"), said("c"), said("d"), answerOf("n1")], list);
    expect(folds.get("n1")).toEqual({ fold: "hide" });
  });

  test("farther up: one line that leads to it", () => {
    const folds = consultNoticeFolds([asked(), said("a"), said("b"), said("c"), answerOf("n1")], list);
    expect(folds.get("n1")).toEqual({ fold: "line", consultation: list[0] as RunConsultation, messageId: "ask" });
  });

  test("the reply isn't loaded, or the question isn't in the list: the notice keeps its card", () => {
    expect(consultNoticeFolds([said("a"), answerOf("n1")], list).get("n1")).toEqual({ fold: "card" });
    expect(consultNoticeFolds([asked(), answerOf("n1", "q9")], list).get("n1")).toEqual({ fold: "card" });
    expect(consultNoticeFolds([asked(), answerOf("n1")], []).get("n1")).toEqual({ fold: "card" });
  });

  test("a live block is at the end, under everything: its answers fold", () => {
    const rows = [answerOf("n1"), said("a"), said("b"), said("c"), said("d")];
    expect(consultNoticeFolds(rows, list, new Set(["r1"])).get("n1")).toEqual({ fold: "hide" });
  });

  test("answers to several questions in a row don't push their reply away; only notices are listed", () => {
    const four = ["q1", "q2", "q3", "q4"].map((id) => q({ id, status: "answered", answer: "ok" }));
    const rows = [asked(), ...four.map((c, i) => answerOf(`n${i}`, c.id))];
    const folds = consultNoticeFolds(rows, four);
    expect([...folds.values()].map((f) => f.fold)).toEqual(["hide", "hide", "hide", "hide"]);
    expect(folds.has("ask")).toBe(false);
  });

  test("a run that posted several messages: only the one that draws the block counts (web last, phone first)", () => {
    const rows = [asked("first"), said("a"), said("b"), said("c"), said("d"), answerOf("n1")];
    // The web draws the block on the run's last message: a later one right after the notice is close.
    expect(consultNoticeFolds([...rows, asked("later")], list).get("n1")).toEqual({ fold: "hide" });
    const after = [...rows, said("e"), said("f"), said("g"), asked("later")];
    expect(consultNoticeFolds(after, list).get("n1")).toMatchObject({ fold: "line", messageId: "later" });
    // The phone draws it on the first: far up, whatever came later; "Ver" goes to that first message.
    expect(consultNoticeFolds([...rows, asked("later")], list, undefined, "first").get("n1")).toMatchObject({
      fold: "line",
      messageId: "first",
    });
  });

  test("the working line: near the end means the message that draws the block", () => {
    const rows = [asked("first"), said("a"), said("b"), said("c"), asked("later")];
    expect([...consultBlocksNearEnd(rows, list)]).toEqual(["r1"]);
    expect(consultBlocksNearEnd(rows, list, undefined, "first").size).toBe(0);
  });
});

describe("consultBlocksNearEnd", () => {
  const list = [q()];

  test("a reply that asked among the last rows, or a live block", () => {
    expect([...consultBlocksNearEnd([said("a"), asked()], list)]).toEqual(["r1"]);
    expect([...consultBlocksNearEnd([asked(), said("a"), said("b")], list)]).toEqual(["r1"]);
    expect(consultBlocksNearEnd([asked(), said("a"), said("b"), said("c")], list).size).toBe(0);
    expect([...consultBlocksNearEnd([said("a")], list, new Set(["r1"]))]).toEqual(["r1"]);
  });

  test("only runs that asked something; an answer it shows takes no row", () => {
    expect(consultBlocksNearEnd([asked("x", "r2")], list).size).toBe(0);
    expect(consultBlocksNearEnd([said("a")], list, new Set(["r2"])).size).toBe(0);
    const answered = [q({ status: "answered", answer: "ok" })];
    expect([...consultBlocksNearEnd([asked(), said("a"), said("b"), answerOf("n1")], answered)]).toEqual(["r1"]);
  });
});

describe("consultsForLine", () => {
  test("the working line leaves out the runs whose block near the end shows their questions", () => {
    const live = [
      { runId: "r1", agentId: "lia" },
      { runId: "r2", agentId: "dev" },
    ];
    expect(consultsForLine(live, new Set(["r1"]))).toEqual([{ runId: "r2", agentId: "dev" }]);
    expect(consultsForLine(live, new Set())).toBe(live);
  });
});

describe("consultChoices (the dialog of a row of several)", () => {
  const now = T0 + 60_000;
  test("one choice per asked agent, in the order asked, the one still out first: every agent the row shows", () => {
    const group = [
      q({ status: "answered", answer: "Up 6 bp.", answeredAt: iso(30) }),
      q({ id: "q2", consultedAgentId: "iris", consultedRunId: "r-iris" }),
      q({ id: "q3", status: "answered", answer: "Done.", answeredAt: iso(40) }),
      q({ id: "q4", status: "open", createdAt: iso(45) }),
    ];
    const choices = consultChoices(group, now, "lia");
    expect(choices.map((c) => [c.agentId, c.opens, c.state])).toEqual([
      ["theo", "q4", "working"],
      ["iris", "q2", "working"],
    ]);
    expect(consultPair(group, now, "lia")?.faces.map((f) => f.agentId)).toEqual(choices.map((c) => c.agentId));
  });

  test("in an exchange the other agent asked back: it is still that agent's choice, not the asker's", () => {
    const back = q({ id: "q2", agentId: "theo", consultedAgentId: "lia", createdAt: iso(10) });
    expect(consultChoices([q(), back], now, "lia").map((c) => c.agentId)).toEqual(["theo"]);
  });

  test("it opens on a question the asker asked, even while the other agent's question back is still out", () => {
    const asked = q({ status: "answered", answer: "Up 6 bp.", answeredAt: iso(30) });
    const back = q({ id: "q2", agentId: "theo", consultedAgentId: "lia", createdAt: iso(10) });
    const group = [back, asked];
    const choices = consultChoices(group, now, "lia");
    expect(choices.map((c) => [c.agentId, c.opens])).toEqual([["theo", "q1"]]);
    // The row may open on the question back: it is still that agent's choice.
    expect(consultChoiceOf(choices, group, "q2")?.agentId).toBe("theo");
    expect(consultChoiceOf(choices, group, "nope")).toBeUndefined();
  });

  test("each says where it stands in a word: answered, at work, waiting, unanswered", () => {
    expect(consultChoiceKey("answered", q())).toBe("chat.consultPair.answered");
    expect(consultChoiceKey("working", q())).toBe("chat.consultPair.working");
    expect(consultChoiceKey("waiting", q({ waiting: "approval" }))).toBe("chat.consultPair.waitingApproval");
    expect(consultChoiceKey("expired", q())).toBe("chat.consultPair.noAnswer");
    expect(consultChoiceKey("failed", q({ kind: "note" }))).toBe("chat.consultPair.notFinished");
  });
});

describe("consultPair (the row before the reply)", () => {
  const now = T0 + 42_000;
  test("one question answered: the two agents and how long it took, no word", () => {
    const pair = consultPair([q({ status: "answered", answer: "Up 6 bp", answeredAt: iso(120) })], now);
    expect(pair).toEqual({
      faces: [{ agentId: "theo", off: false }],
      opens: "q1",
      word: null,
      tone: null,
      seconds: 120,
    });
  });
  test("still out: a short word by where it is and the clock since it went out", () => {
    expect(consultPair([q()], now)).toMatchObject({
      word: { key: "chat.consultPair.asking" },
      tone: "live",
      seconds: 42,
    });
    expect(consultPair([q({ kind: "note" })], now)?.word?.key).toBe("chat.consultPair.working");
    expect(consultPair([q({ waiting: "approval" })], now)?.word?.key).toBe("chat.consultPair.waitingApproval");
    expect(consultPair([q({ waiting: "input" })], now)?.word?.key).toBe("chat.consultPair.waitingInput");
    expect(consultPair([q({ waiting: "computer" })], now)?.word?.key).toBe("chat.consultPair.waitingComputer");
    expect(consultPair([q({ waiting: "outage" })], now)?.word?.key).toBe("chat.consultPair.waitingProvider");
    expect(consultPair([q({ waiting: "plan" })], now)?.word?.key).toBe("chat.consultPair.waitingPlan");
    expect(consultPair([q({ waiting: "budget" })], now)?.word?.key).toBe("chat.consultPair.waitingBudget");
    expect(consultPair([q({ waiting: "agents" })], now)?.word?.key).toBe("chat.consultPair.handedOn");
  });
  test("a note delivered with nothing to answer: 'entregue', its face lit, never 'não terminou'", () => {
    const delivered = q({ kind: "note", status: "answered", closeReason: "delivered", answeredAt: iso(1) });
    expect(consultPair([delivered], now)).toEqual({
      faces: [{ agentId: "theo", off: false }],
      opens: "q1",
      word: { key: "chat.consultPair.delivered" },
      tone: null,
      seconds: 1,
    });
    // Beside an answer, both came back: the row has nothing to flag.
    const answered = q({ id: "q2", consultedAgentId: "iris", status: "answered", answer: "Ok.", answeredAt: iso(9) });
    expect(consultPair([delivered, answered], now)?.word).toBeNull();
  });
  test("closed without an answer, by how: stopped, never started, didn't finish, ended without replying", () => {
    const one = (over: Partial<RunConsultation>) => consultPair([q({ kind: "note", ...over })], now);
    expect(one({ status: "failed", closeReason: "stopped" })).toMatchObject({
      word: { key: "chat.consultPair.stopped" },
      tone: "bad",
      faces: [{ agentId: "theo", off: true }],
    });
    expect(one({ status: "failed", closeReason: "waited_plan" })?.word?.key).toBe("chat.consultPair.neverStarted");
    expect(one({ status: "failed", closeReason: "run_failed" })?.word?.key).toBe("chat.consultPair.notFinished");
    expect(one({ status: "failed", closeReason: "no_reply" })).toMatchObject({
      word: { key: "chat.consultPair.noReply" },
      tone: "bad",
      faces: [{ agentId: "theo", off: true }],
    });
  });
  test("unanswered: 'não respondeu' (a note: 'não terminou'), its face dimmed, no time", () => {
    expect(consultPair([q({ status: "expired" })], now)).toEqual({
      faces: [{ agentId: "theo", off: true }],
      opens: "q1",
      word: { key: "chat.consultPair.noAnswer" },
      tone: "bad",
      seconds: null,
    });
    expect(consultPair([q({ kind: "note", status: "failed" })], now)?.word?.key).toBe("chat.consultPair.notFinished");
  });
  test("several fold into one row: each agent once, the count while out, the whole span once in", () => {
    const three = [
      q({ id: "a", consultedAgentId: "atlas", status: "answered", answer: "A", answeredAt: iso(30) }),
      q({ id: "b", consultedAgentId: "iris", createdAt: iso(5) }),
      q({ id: "c", consultedAgentId: "rio", createdAt: iso(10) }),
    ];
    expect(consultPair(three, now)).toMatchObject({
      faces: [
        { agentId: "atlas", off: false },
        { agentId: "iris", off: false },
        { agentId: "rio", off: false },
      ],
      // The first still out opens.
      opens: "b",
      word: { key: "chat.consultGroup.progress", values: { done: 1, total: 3 } },
      tone: "live",
      seconds: 42,
    });
    const done = [
      q({ id: "a", consultedAgentId: "atlas", status: "answered", answer: "A", answeredAt: iso(30) }),
      q({ id: "b", consultedAgentId: "iris", status: "answered", answer: "B", answeredAt: iso(240) }),
    ];
    expect(consultPair(done, now)).toMatchObject({ opens: "a", word: null, tone: null, seconds: 240 });
    const some = [done[0], q({ id: "b", consultedAgentId: "iris", status: "failed" })] as RunConsultation[];
    expect(consultPair(some, now)).toMatchObject({
      faces: [
        { agentId: "atlas", off: false },
        { agentId: "iris", off: true },
      ],
      word: { key: "chat.consultPair.someAnswered", values: { done: 1, total: 2 } },
      tone: "bad",
      seconds: null,
    });
  });
  test("a reply's `meta.consulted` entry: closed, no times", () => {
    const item = pairItemOf({ agentId: "theo", consultationId: "k1", status: "answered", question: "?", answer: "!" });
    expect(consultPair([item], now)).toEqual({
      faces: [{ agentId: "theo", off: false }],
      opens: "k1",
      word: null,
      tone: null,
      seconds: null,
    });
    expect(consultPair([], now)).toBeNull();
  });
});

test("a row's time: its clock while it's out, how long it took once it's back, in hours past the first", () => {
  const t = ((key: string, values: { time: string }) => `${key} ${values.time}`) as unknown as TFunction;
  expect(consultTimeText(t, "en", true, 42)).toBe("42 s");
  expect(consultTimeText(t, "en", false, 1446 * 60)).toBe("chat.consultPair.took 24 h");
});

describe("another agent's request in the DM of the agent it went to", () => {
  const meta = (refs: Record<string, string>) => ({ notice: { kind: "hand_off", text: '"x"', from: "@atlas", refs } });
  const refs = {
    consultationId: "c1",
    askerAgentId: "atlas",
    agentId: "ada",
    kind: "note",
    question: "Relatório de vendas de outubro",
    createdAt: "2026-11-14T13:35:00.000Z",
  };

  test("while it is out the row says no state; once it ends, how long it took", () => {
    const open = handOffOf(meta({ ...refs, status: "open" }));
    expect(open?.askerId).toBe("atlas");
    const now = Date.parse("2026-11-14T13:40:00.000Z");
    expect(
      consultPair(
        [open?.item].filter((i) => i !== undefined),
        now,
      )?.tone,
    ).toBe("live");
    const done = handOffOf(meta({ ...refs, status: "answered", answeredAt: "2026-11-14T13:38:00.000Z" }));
    expect(
      consultPair(
        [done?.item].filter((i) => i !== undefined),
        now,
      ),
    ).toMatchObject({
      word: null,
      tone: null,
      seconds: 180,
    });
    const failed = handOffOf(meta({ ...refs, status: "failed", answeredAt: "2026-11-14T13:38:00.000Z" }));
    expect(
      consultPair(
        [failed?.item].filter((i) => i !== undefined),
        now,
      )?.word?.key,
    ).toBe("chat.consultPair.notFinished");
  });

  test("any other notice, or one missing who asked, is not one", () => {
    expect(handOffOf(meta({ ...refs, askerAgentId: "" }))).toBeNull();
    expect(handOffOf({ notice: { kind: "consult_reply", text: "x", refs } })).toBeNull();
  });
});

describe("a consulted agent's words its asker passes on (relayedAnswers)", () => {
  const asked = {
    id: "q1",
    runId: "theo-run",
    agentId: "theo",
    consultedAgentId: "atlas",
    consultedRunId: "atlas-run",
  } as RunConsultation;
  const row = (id: string, who: string, runId: string | null, body = "words", meta?: Record<string, unknown>) => ({
    id,
    author: { type: who === "ana" ? "person" : "agent", id: who },
    agentRunId: runId,
    body,
    ...(meta ? { meta } : {}),
  });
  const relayOf = (rows: ReturnType<typeof row>[], list = [asked]) => {
    const { relays, relayed, standIns } = relayedAnswers(rows, list);
    return {
      relayed: [...relayed],
      relays: [...relays].map(([id, r]) => [id, r.message.id, r.consultation.id]),
      standIns: [...standIns].map(([id, c]) => [id, c.id]),
    };
  };

  test("the asker's next message quotes them, and they take no row", () => {
    expect(relayOf([row("p", "ana", null), row("a", "atlas", "atlas-run"), row("t", "theo", "theo-run-2")])).toEqual({
      relayed: ["a"],
      relays: [["t", "a", "q1"]],
      standIns: [],
    });
  });

  test("until the asker writes, or with it farther than a few rows, the question's pair row stands in for them", () => {
    expect(relayOf([row("p", "ana", null), row("a", "atlas", "atlas-run")])).toEqual({
      relayed: ["a"],
      relays: [],
      standIns: [["a", "q1"]],
    });
    const far = [
      row("a", "atlas", "atlas-run"),
      row("p1", "ana", null),
      row("p2", "ana", null),
      row("p3", "ana", null),
    ];
    expect(relayOf([...far, row("t", "theo", "theo-run")])).toEqual({
      relayed: ["a"],
      relays: [],
      standIns: [["a", "q1"]],
    });
  });

  test("one pair row per question: its later words draw nothing", () => {
    const rows = [row("a1", "atlas", "atlas-run"), row("p", "ana", null), row("a2", "atlas", "atlas-run")];
    expect(relayOf(rows)).toEqual({ relayed: ["a1", "a2"], relays: [], standIns: [["a1", "q1"]] });
  });

  test("what the consulted run posts for the person stays: a request, a file, a card", () => {
    for (const meta of [
      { approvalId: "ap1" },
      { question: {} },
      { secretRequest: {} },
      { files: [] },
      { actionCard: {} },
    ])
      expect(relayOf([row("a", "atlas", "atlas-run", "words", meta), row("t", "theo", "r")]).relayed).toEqual([]);
    // Another agent's message, or a run that answers no question here, is no relay either.
    expect(relayOf([row("o", "iris", "iris-run"), row("t", "theo", "r")]).relayed).toEqual([]);
    expect(relayOf([row("a", "atlas", "other-run"), row("t", "theo", "r")]).relayed).toEqual([]);
  });

  test("two in a row before the same message: both fold, it quotes the later one", () => {
    expect(relayOf([row("a1", "atlas", "atlas-run"), row("a2", "atlas", "atlas-run"), row("t", "theo", "r")])).toEqual({
      relayed: ["a1", "a2"],
      relays: [["t", "a2", "q1"]],
      standIns: [],
    });
  });
});

describe("one question or hand-off is one row (placeConsults)", () => {
  type Row = Parameters<typeof placeConsults>[0][number];
  const row = (id: string, who: string, runId: string | null, more: Partial<Row> = {}): Row => ({
    id,
    author: { type: who === "ana" ? "person" : "agent", id: who },
    agentRunId: runId,
    body: "words",
    ...more,
  });
  const chat = (n: number) => Array.from({ length: n }, (_, i) => row(`p${i}`, "ana", null));
  const ask = (over: Partial<RunConsultation> = {}) =>
    q({ id: "q1", runId: "lodi", agentId: "lodi", consultedAgentId: "atlas", consultedRunId: "atlas-run", ...over });
  const work = (id = "q1", over: Partial<WorkView> = {}) =>
    ({
      id: `w-${id}`,
      status: "live",
      resultMessageId: null,
      askerRunId: "lodi",
      handedBy: { agentId: "lodi", consultationId: id },
      ...over,
    }) as WorkView;
  const notice = (id: string, consultationId = "q1") =>
    row(id, "lodi", null, { meta: { notice: { kind: "consult_reply", text: "…", refs: { consultationId } } } });
  const answered = { status: "answered", answer: "ok", answeredAt: iso(80) } as const;

  /** Every row each question draws: on its work's line, in its asking run's pair row, or where a sign of it landed. */
  const drawn = (rows: Row[], list: RunConsultation[], anchor: "first" | "last" = "last", live?: Set<string>) => {
    const places = placeConsults(rows, list, live, anchor);
    const out: string[] = [];
    for (const [at, works] of places.works) for (const w of works) out.push(`${at} work ${w.handedBy?.consultationId}`);
    for (const c of list) {
      const own = rows.filter((r) => r.agentRunId === c.runId);
      const home = anchor === "first" ? own[0] : own.at(-1);
      if (home && !live?.has(c.runId) && !places.elsewhere.has(c.id)) out.push(`${home.id} pair ${c.id}`);
    }
    for (const [at, c] of places.standIns) out.push(`${at} landed ${c.id}`);
    for (const [at, f] of places.folds) if (f.fold !== "hide") out.push(`${at} landed`);
    return out.sort();
  };

  for (const anchor of ["first", "last"] as const)
    test(`one ask_agent inside background work: one row, the helper's work, whichever message carries it (${anchor})`, () => {
      // The card, the asker's update in its thread, and the helper's two updates there.
      const thread = (onRoot: boolean) => [
        row("card", "lodi", "lodi", onRoot ? { handedWorks: [work()] } : {}),
        row("u1", "atlas", "atlas-run"),
        row("note", "lodi", "lodi", onRoot ? {} : { handedWorks: [work()] }),
        row("u2", "atlas", "atlas-run"),
      ];
      expect(drawn(thread(true), [ask()], anchor)).toEqual(["note work q1"]);
      expect(drawn(thread(false), [ask()], anchor)).toEqual(["note work q1"]);
      // The asker still at work in that thread, and once the answer's notice came.
      expect(drawn(thread(true), [ask()], anchor, new Set(["lodi"]))).toEqual(["note work q1"]);
      expect(drawn([...thread(true), notice("n")], [ask(answered)], anchor)).toEqual(["note work q1"]);
    });

  test("before its helper moves it to the background, and outside background work: the pair row alone", () => {
    expect(drawn([row("card", "lodi", "lodi")], [ask()])).toEqual(["card pair q1"]);
    expect(drawn([row("card", "lodi", "lodi"), row("u1", "atlas", "atlas-run")], [ask()])).toEqual(["card pair q1"]);
    expect(drawn([row("r", "lodi", "lodi"), ...chat(6), row("u1", "atlas", "atlas-run")], [ask()])).toEqual([
      "r pair q1",
    ]);
  });

  test("two pages that each carry the work draw it once", () => {
    const rows = [
      row("old", "lodi", "lodi", { handedWorks: [work()] }),
      ...chat(1),
      row("new", "lodi", "lodi", { handedWorks: [work()] }),
    ];
    expect(drawn(rows, [ask()])).toEqual(["new work q1"]);
  });

  test("an answer far below its question moves the row there, words and notice together", () => {
    const list = [ask(answered)];
    expect(drawn([row("r", "lodi", "lodi"), ...chat(4), notice("n")], list)).toEqual(["n landed"]);
    const both = [row("r", "lodi", "lodi"), ...chat(4), row("u", "atlas", "atlas-run"), notice("n")];
    expect(drawn(both, list)).toEqual(["n landed"]);
    expect(drawn(both.slice(0, -1), list)).toEqual(["u landed q1"]);
    expect(drawn([row("r", "lodi", "lodi"), notice("n")], list)).toEqual(["r pair q1"]);
  });

  test("handed work that reported far below: its row is where the report landed; a failed one stays", () => {
    const done = (over: Partial<WorkView> = {}) => [
      row("r", "lodi", "lodi", { handedWorks: [work("q1", { status: "done", resultMessageId: "end", ...over })] }),
      ...chat(4),
      row("end", "atlas", "atlas-run"),
      notice("n"),
    ];
    const list = [ask({ ...answered, kind: "note" })];
    expect(drawn(done(), list)).toEqual(["end landed q1"]);
    expect(drawn(done({ status: "failed" }), list)).toEqual(["r work q1"]);
  });

  test("the asking reply isn't here: the first sign of it, once", () => {
    expect(
      drawn([row("u1", "atlas", "atlas-run"), row("u2", "atlas", "atlas-run"), notice("n")], [ask(answered)]),
    ).toEqual(["u1 landed q1"]);
    // Older than the list goes back, its reply names it.
    const named = row("r", "lodi", "lodi", {
      meta: {
        consulted: [{ agentId: "atlas", consultationId: "q1", status: "answered", question: "?", answer: "ok" }],
      },
    });
    expect(drawn([named, notice("n")], [])).toEqual([]);
  });

  test("two real asks to the same agent stay two", () => {
    const list = [ask(), ask({ id: "q2", consultedRunId: "atlas-run-2" })];
    const rows = (works: WorkView[]) => [row("r", "lodi", "lodi", { handedWorks: works })];
    expect(drawn(rows([]), list)).toEqual(["r pair q1", "r pair q2"]);
    expect(drawn(rows([work("q1"), work("q2")]), list)).toEqual(["r work q1", "r work q2"]);
    expect(drawn(rows([work("q1")]), list)).toEqual(["r pair q2", "r work q1"]);
    // Asked again a minute after the answer, from the next turn: on that turn's reply, not the first one's.
    const again = [ask(answered), ask({ id: "q2", runId: "lodi-2", createdAt: iso(140) })];
    expect(drawn([row("r", "lodi", "lodi"), row("r2", "lodi", "lodi-2")], again)).toEqual(["r pair q1", "r2 pair q2"]);
  });

  test("a helper that asks another: its own hand-off never draws the first one again", () => {
    const rows = [
      row("card", "lodi", "lodi", { handedWorks: [work()] }),
      row("u1", "atlas", "atlas-run", { handedWorks: [work("nested", { askerRunId: "atlas-run" })] }),
    ];
    const { works, relayed } = placeConsults(rows, [ask({ waiting: "agents" })]);
    expect([...works].filter(([at]) => !relayed.has(at)).map(([at, w]) => [at, w.length])).toEqual([["card", 1]]);
  });

  test("a hand-off a reach line shows is that line's", () => {
    const meta = { reach: [{ agentId: "atlas", handle: "atlas", reason: "not_in_channel", consultationId: "q1" }] };
    const rows = [row("r", "lodi", "lodi", { meta, handedWorks: [work()] }), ...chat(5), notice("n")];
    expect(drawn(rows, [ask(answered)])).toEqual([]);
  });
});

describe("consultReasonText (why one came back with nothing)", () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key) as unknown as TFunction;
  test("the run's own failure in the reader's words, and the way out: talk to the agent that asked", () => {
    expect(consultReasonText(t, { closeReason: "run_failed", failure: { errorCode: "run.no_ai" } }, "Dev")).toBe(
      `chat.consultReason.again {"why":"agentPage.activity.errors.no_ai {\\"defaultValue\\":\\"\\"}","name":"Dev"}`,
    );
    expect(consultReasonText(t, { closeReason: "waited_computer", failure: null }, "Dev")).toContain(
      "chat.consultReason.waitedComputer",
    );
    expect(consultReasonText(t, { closeReason: "never_started", failure: null }, "Dev")).toContain(
      "chat.consultReason.neverStarted",
    );
  });
  test("a person's stop says so, with no way out to try again; delivered and unknown say nothing", () => {
    expect(consultReasonText(t, { closeReason: "stopped", failure: null }, "Dev")).toBe("chat.consultReason.stopped");
    expect(consultReasonText(t, { closeReason: "chain_stopped", failure: null }, "Dev")).toBe(
      "chat.consultReason.chainStopped",
    );
    expect(consultReasonText(t, { closeReason: "delivered", failure: null }, "Dev")).toBeNull();
    expect(consultReasonText(t, { closeReason: null, failure: null }, "Dev")).toBeNull();
  });
});
