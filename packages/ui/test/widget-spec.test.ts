import { describe, expect, test } from "bun:test";
import {
  BOARD_GAP,
  BOARD_ROW,
  boardHeight,
  chartBlocksOf,
  chartBlockToWidgetSpec,
  clipText,
  defaultSize,
  type ExampleWords,
  exampleWidgetSpec,
  fitHeight,
  fitWidth,
  isWidgetSize,
  layoutToSize,
  noteLimitFor,
  phoneSpan,
  scheduleRunsPerDay,
  sizeText,
  sizeToLayout,
  specHeadline,
  splitDelta,
  validateWidgetSpec,
  WIDGET_KINDS,
  WIDGET_LIMITS,
  WIDGET_SCHEDULE_CRON,
  WIDGET_SIZES,
  widgetSpecOf,
} from "../src/widgets/spec";

describe("validateWidgetSpec", () => {
  test("keeps a kpi's fields, trimmed, and drops what it doesn't know", () => {
    const out = validateWidgetSpec({
      kind: "kpi",
      value: 18420,
      prefix: " R$ ",
      delta: { text: "+12%", up: true },
      note: "vs. yesterday  so far",
      spark: [2, 3, 5],
      color: "red",
    });
    expect(out).toEqual({
      ok: true,
      spec: {
        kind: "kpi",
        value: 18420,
        prefix: "R$",
        delta: { text: "+12%", up: true },
        note: "vs. yesterday so far",
        spark: [2, 3, 5],
      },
    });
  });

  test("refuses what can't be drawn honestly", () => {
    expect(validateWidgetSpec(null).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "pie" }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "kpi", value: "12" }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "kpi", value: Number.NaN }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "kpi", value: 1, delta: { text: "+1" } }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "bars", labels: ["a", "b"], values: [1] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "line", labels: ["a"], values: [1] }).ok).toBe(false);
    const many = Array.from({ length: WIDGET_LIMITS.points + 1 }, (_, i) => i);
    expect(validateWidgetSpec({ kind: "bars", labels: many.map(String), values: many }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "list", rows: [] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "text", items: ["a", 3, null] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "goal", pct: 40 }).ok).toBe(false);
  });

  test("a goal's share stays between 0 and 100", () => {
    expect(widgetSpecOf({ kind: "goal", pct: 140, line: "140 of 100" })).toEqual({
      kind: "goal",
      pct: 100,
      line: "140 of 100",
    });
    expect(widgetSpecOf({ kind: "goal", pct: -3, line: "x" })).toEqual({ kind: "goal", pct: 0, line: "x" });
  });

  test("bars keep a valid alert index only; list rows keep their tone", () => {
    expect(widgetSpecOf({ kind: "bars", labels: ["a", "b"], values: [1, 2], alertIndex: 1 })).toEqual({
      kind: "bars",
      labels: ["a", "b"],
      values: [1, 2],
      alertIndex: 1,
    });
    expect(widgetSpecOf({ kind: "bars", labels: ["a"], values: [1], alertIndex: 4 })).toEqual({
      kind: "bars",
      labels: ["a"],
      values: [1],
    });
    expect(
      widgetSpecOf({
        kind: "list",
        rows: [{ text: "Order 4371", meta: "3 days", tone: "warn" }, { text: "Order 4402", tone: "x" }, "Order 4410"],
      }),
    ).toEqual({
      kind: "list",
      rows: [{ text: "Order 4371", meta: "3 days", tone: "warn" }, { text: "Order 4402" }, { text: "Order 4410" }],
    });
  });

  test("text is cut to its limit", () => {
    const long = "x".repeat(WIDGET_LIMITS.item + 50);
    const spec = widgetSpecOf({ kind: "text", items: [long] });
    expect(spec?.kind === "text" && spec.items[0]?.length).toBe(WIDGET_LIMITS.item);
  });
});

describe("chart blocks", () => {
  test("a number chart becomes a kpi with its unit and delta split", () => {
    const out = chartBlockToWidgetSpec(
      JSON.stringify({
        type: "number",
        title: "Sales today",
        unit: "R$",
        value: 18420,
        delta: "+12% vs. yesterday",
        labels: ["9h", "10h", "11h"],
        series: [{ name: "Sales", values: [3, 7, 11] }],
      }),
    );
    expect(out).toEqual({
      title: "Sales today",
      spec: {
        kind: "kpi",
        value: 18420,
        prefix: "R$",
        delta: { text: "+12%", up: true },
        note: "vs. yesterday",
        spark: [3, 7, 11],
        sparkLabels: ["9h", "10h", "11h"],
      },
    });
  });

  test("a number's trend keeps what each point is, one label per number, or is refused", () => {
    const named = validateWidgetSpec({ kind: "kpi", value: 9, spark: [1, 2], sparkLabels: ["Nov 1", "Nov 2"] });
    expect(named.ok && named.spec.kind === "kpi" && named.spec.sparkLabels).toEqual(["Nov 1", "Nov 2"]);
    expect(validateWidgetSpec({ kind: "kpi", value: 9, spark: [1, 2], sparkLabels: ["Nov 1"] }).ok).toBe(false);
    // With no trend there is nothing to name.
    const bare = validateWidgetSpec({ kind: "kpi", value: 9, sparkLabels: ["Nov 1"] });
    expect(bare.ok && "sparkLabels" in bare.spec).toBe(false);
    // A chat chart whose labels don't match its values keeps its trend, unnamed.
    const odd = chartBlockToWidgetSpec({
      type: "number",
      title: "x",
      value: 1,
      labels: ["a"],
      series: [{ values: [1, 2] }],
    });
    expect(odd?.spec.kind === "kpi" && odd.spec.sparkLabels).toBeUndefined();
  });

  test("a stacked bar chart pins each label's total; side by side, its first series", () => {
    const chart = {
      type: "bar",
      title: "Orders",
      labels: ["Mon", "Tue"],
      series: [
        { name: "Online", values: [6, 3] },
        { name: "In store", values: [2, 1] },
      ],
    };
    const stacked = chartBlockToWidgetSpec({ ...chart, stacked: true });
    expect(stacked?.spec.kind === "bars" && stacked.spec.values).toEqual([8, 4]);
    const grouped = chartBlockToWidgetSpec(chart);
    expect(grouped?.spec.kind === "bars" && grouped.spec.values).toEqual([6, 3]);
  });

  test("a percent stays after the number; a minus reads as down", () => {
    const out = chartBlockToWidgetSpec({ type: "kpi", title: "Conversion", unit: "%", value: 6.7, delta: "−0,8 pp" });
    expect(out?.spec).toEqual({ kind: "kpi", value: 6.7, suffix: "%", delta: { text: "−0,8 pp", up: false } });
  });

  test("bar and pie become bars, line stays a line, with the first series", () => {
    const bar = chartBlockToWidgetSpec({
      type: "bar",
      title: "Orders by channel",
      subtitle: "This week",
      labels: ["Site", "App"],
      series: [
        { name: "Orders", values: [41, 26] },
        { name: "Returns", values: [2, 1] },
      ],
    });
    expect(bar).toEqual({
      title: "Orders by channel",
      spec: { kind: "bars", labels: ["Site", "App"], values: [41, 26], note: "This week" },
    });
    const pie = chartBlockToWidgetSpec({ type: "pie", title: "Share", labels: ["a"], series: [{ values: [1] }] });
    expect(pie?.spec.kind).toBe("bars");
    const line = chartBlockToWidgetSpec({
      type: "line",
      title: "Visits",
      unit: "ms",
      labels: ["mon", "tue"],
      series: [{ name: "v", values: [1, 2] }],
    });
    expect(line?.spec).toEqual({ kind: "line", labels: ["mon", "tue"], values: [1, 2], unit: "ms" });
  });

  test("anything else is not a widget", () => {
    expect(chartBlockToWidgetSpec("{not json")).toBeNull();
    expect(chartBlockToWidgetSpec({ type: "bar", labels: ["a"], series: [{ values: [1] }] })).toBeNull();
    expect(chartBlockToWidgetSpec({ type: "scatter", title: "x" })).toBeNull();
    expect(chartBlockToWidgetSpec({ type: "number", title: "x" })).toBeNull();
  });

  test("finds every chart fence of a message, in order", () => {
    const body = 'Here:\n```chart\n{"type":"bar"}\n```\ntext\n```json\n{}\n```\n```chart\n{"type":"line"}\n```';
    expect(chartBlocksOf(body)).toEqual(['{"type":"bar"}', '{"type":"line"}']);
    expect(chartBlocksOf("no charts")).toEqual([]);
  });

  test("splitDelta keeps the words after the move as its note", () => {
    expect(splitDelta("+0,8 pp vs last week")).toEqual({ text: "+0,8 pp", up: true, note: "vs last week" });
    expect(splitDelta("-3 since 9am")).toEqual({ text: "-3", up: false, note: "since 9am" });
    expect(splitDelta("best day of the year")).toEqual({ text: "best day of the year", up: true });
  });
});

describe("schedules and sizes", () => {
  test("runs a day", () => {
    expect(scheduleRunsPerDay("half")).toBe(48);
    expect(scheduleRunsPerDay("hour")).toBe(24);
    expect(scheduleRunsPerDay("day")).toBe(1);
    expect(scheduleRunsPerDay("week")).toBeCloseTo(1 / 7);
    expect(scheduleRunsPerDay("manual")).toBe(0);
  });

  test("every schedule but manual has a cron, never more often than every 30 minutes", () => {
    expect(Object.keys(WIDGET_SCHEDULE_CRON).sort()).toEqual(["day", "half", "hour", "week"]);
    expect(WIDGET_SCHEDULE_CRON.half).toBe("*/30 * * * *");
  });

  test("a size is width × height in the board's cells, to the board and back (ADR 0135 §23)", () => {
    expect(sizeToLayout("2x2")).toEqual({ w: 2, h: 2 });
    expect(sizeToLayout("4x3")).toEqual({ w: 4, h: 3 });
    expect(sizeToLayout("8x4")).toEqual({ w: 8, h: 4 });
    for (const size of WIDGET_SIZES) expect(layoutToSize(sizeToLayout(size))).toBe(size);
    // Anything else snaps to the nearest size a widget can take.
    expect(layoutToSize({ w: 1, h: 1 })).toBe("2x2");
    expect(layoutToSize({ w: 3, h: 5 })).toBe("4x4");
    expect(layoutToSize({ w: 6, h: 3 })).toBe("8x3");
    expect([fitWidth(Number.NaN), fitWidth(2), fitWidth(4), fitWidth(12)]).toEqual([2, 2, 4, 8]);
    expect([fitHeight(Number.NaN), fitHeight(1), fitHeight(3), fitHeight(9)]).toEqual([2, 2, 3, 4]);
    expect(isWidgetSize("4x3")).toBe(true);
    expect(isWidgetSize("m")).toBe(false);
    expect(sizeText("4x3")).toBe("4 × 3");
    expect(boardHeight(1)).toBe(BOARD_ROW);
    expect(boardHeight(3)).toBe(3 * BOARD_ROW + 2 * BOARD_GAP);
    expect(defaultSize("kpi")).toBe("2x2");
    expect(defaultSize("goal")).toBe("2x2");
    expect(defaultSize("list")).toBe("4x3");
    expect(defaultSize("text")).toBe("4x3");
    expect(defaultSize("days")).toBe("4x3");
    expect(defaultSize("line")).toBe("4x2");
    expect(defaultSize(null)).toBe("4x2");
    expect([phoneSpan(2), phoneSpan(4), phoneSpan(8)]).toEqual([1, 2, 2]);
  });
});

describe("the newer kinds (ADR 0135 §21)", () => {
  test("stats: two to four numbers with a name each; their moves and trends kept", () => {
    const out = validateWidgetSpec({
      kind: "stats",
      items: [
        { label: " Visitors ", value: 5295, delta: { text: "−50%", up: false }, spark: [3, 2, 1] },
        { label: "Sessions", value: 10668, prefix: "R$", extra: true },
      ],
    });
    expect(out).toEqual({
      ok: true,
      spec: {
        kind: "stats",
        items: [
          { label: "Visitors", value: 5295, delta: { text: "−50%", up: false }, spark: [3, 2, 1] },
          { label: "Sessions", value: 10668, prefix: "R$" },
        ],
      },
    });
    expect(validateWidgetSpec({ kind: "stats", items: [{ label: "One", value: 1 }] }).ok).toBe(false);
    const five = Array.from({ length: 5 }, (_, i) => ({ label: `n${i}`, value: i }));
    expect(validateWidgetSpec({ kind: "stats", items: five }).ok).toBe(false);
    expect(
      validateWidgetSpec({
        kind: "stats",
        items: [
          { label: "a", value: "1" },
          { label: "b", value: 2 },
        ],
      }).ok,
    ).toBe(false);
  });

  test("rank: rows of a name and a number, at most the list's rows", () => {
    expect(validateWidgetSpec({ kind: "rank", rows: [{ label: "Google", value: 937 }], unit: "sessions" }).ok).toBe(
      true,
    );
    expect(validateWidgetSpec({ kind: "rank", rows: [] }).ok).toBe(false);
    const many = Array.from({ length: WIDGET_LIMITS.rows + 1 }, (_, i) => ({ label: `r${i}`, value: i }));
    expect(validateWidgetSpec({ kind: "rank", rows: many }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "rank", rows: [{ label: "a", value: 1, delta: { text: "+1" } }] }).ok).toBe(
      false,
    );
  });

  test("days: a real last day and a number per day, half a year at most", () => {
    expect(validateWidgetSpec({ kind: "days", end: "2026-12-02", values: [1, 2, 3] }).ok).toBe(true);
    expect(validateWidgetSpec({ kind: "days", end: "2026-02-30", values: [1] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "days", end: "02/12/2026", values: [1] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "days", end: "2026-12-02", values: [] }).ok).toBe(false);
    const year = Array.from({ length: WIDGET_LIMITS.days + 1 }, () => 1);
    expect(validateWidgetSpec({ kind: "days", end: "2026-12-02", values: year }).ok).toBe(false);
  });

  test("status: a state of three, its words, its checks clamped to 0–1", () => {
    const out = validateWidgetSpec({
      kind: "status",
      rows: [{ label: "API", state: "warn", value: "slow for 40 min", checks: [1, 2, -1, 0.5] }],
    });
    expect(out).toEqual({
      ok: true,
      spec: {
        kind: "status",
        rows: [{ label: "API", state: "warn", value: "slow for 40 min", checks: [1, 1, 0, 0.5] }],
      },
    });
    expect(
      validateWidgetSpec({ kind: "status", rows: [{ label: "API", state: "bad", value: "", checks: [] }] }).ok,
    ).toBe(false);
    const checks = Array.from({ length: WIDGET_LIMITS.checks + 1 }, () => 1);
    expect(validateWidgetSpec({ kind: "status", rows: [{ label: "API", state: "ok", value: "", checks }] }).ok).toBe(
      false,
    );
  });

  test("funnel and share: their steps and parts in range, never negative, a share not all zero", () => {
    const step = (label: string, value: number) => ({ label, value });
    expect(validateWidgetSpec({ kind: "funnel", steps: [step("Visited", 10), step("Paid", 2)] }).ok).toBe(true);
    expect(validateWidgetSpec({ kind: "funnel", steps: [step("Visited", 10)] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "funnel", steps: [step("Visited", 10), step("Paid", -1)] }).ok).toBe(false);
    expect(validateWidgetSpec({ kind: "share", parts: [step("Team", 41), step("Free", 59)], unit: "%" }).ok).toBe(true);
    expect(validateWidgetSpec({ kind: "share", parts: [step("Team", 0), step("Free", 0)] }).ok).toBe(false);
    const six = Array.from({ length: 6 }, (_, i) => step(`p${i}`, 1));
    expect(validateWidgetSpec({ kind: "share", parts: six }).ok).toBe(false);
  });
});

describe("examples", () => {
  const words: ExampleWords = {
    days: ["wed", "thu", "fri", "sat", "sun", "mon", "tue"],
    vsYesterday: "vs. yesterday",
    goalLine: "48 of 100",
    goalNote: "At this pace, it's hit on the 29th.",
    lineNote: "40 yesterday",
    rows: ["First item", "Second item", "Third item"],
    rowMeta: ["now", "1 h ago", "yesterday"],
    items: ["A short summary.", "Written again on every update."],
  };

  test("every kind has a valid example", () => {
    for (const kind of WIDGET_KINDS) {
      const spec = exampleWidgetSpec(kind, words);
      expect(spec.kind).toBe(kind);
      expect(validateWidgetSpec(spec)).toEqual({ ok: true, spec });
      expect(specHeadline(spec).length).toBeGreaterThan(0);
    }
  });

  test("a headline says the main figure", () => {
    expect(specHeadline({ kind: "kpi", value: 18420, prefix: "R$", delta: { text: "+12%", up: true } })).toBe(
      "R$ 18420 · +12%",
    );
    expect(specHeadline({ kind: "goal", pct: 61.6, line: "R$ 248k of R$ 400k" })).toBe("62% · R$ 248k of R$ 400k");
  });
});

describe("notes and text are never cut mid-word (ADR 0135 §17)", () => {
  const long = `${"visitantes únicos no site ".repeat(6)}(1.012 visitantes)`;

  test("a note is one line of the card's foot: shorter on a narrow card, refused past it with the limit said", () => {
    expect(noteLimitFor(2)).toBe(WIDGET_LIMITS.noteSmall);
    expect(noteLimitFor(4)).toBe(WIDGET_LIMITS.note);
    expect(noteLimitFor(8)).toBe(WIDGET_LIMITS.note);
    const note = "x".repeat(WIDGET_LIMITS.noteSmall + 1);
    expect(validateWidgetSpec({ kind: "kpi", value: 1, note }).ok).toBe(true);
    const small = validateWidgetSpec({ kind: "kpi", value: 1, note }, { noteMax: noteLimitFor(2) });
    expect(small.ok).toBe(false);
    if (!small.ok) expect(small.error).toContain(`at most ${WIDGET_LIMITS.noteSmall} characters`);
    // Never longer than the wide card's, whatever is asked.
    expect(validateWidgetSpec({ kind: "kpi", value: 1, note: long }, { noteMax: 500 }).ok).toBe(false);
  });

  test("an agent's note longer than one short sentence is refused, so it writes a shorter one", () => {
    expect(long.length).toBeGreaterThan(WIDGET_LIMITS.note);
    for (const kind of ["kpi", "goal", "bars", "line", "days"] as const) {
      const raw = {
        kind,
        value: 1,
        pct: 10,
        line: "1 of 10",
        labels: ["a", "b"],
        values: [1, 2],
        end: "2026-12-02",
        note: long,
      };
      const out = validateWidgetSpec(raw);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).toContain(`at most ${WIDGET_LIMITS.note} characters`);
    }
    expect(validateWidgetSpec({ kind: "kpi", value: 1, note: "x".repeat(WIDGET_LIMITS.note) }).ok).toBe(true);
  });

  test("data read back, and a chat chart's subtitle, end at a whole word", () => {
    const spec = widgetSpecOf({ kind: "line", labels: ["a", "b"], values: [1, 2], note: long });
    const note = spec?.kind === "line" ? (spec.note ?? "") : "";
    expect(note.length).toBeLessThanOrEqual(WIDGET_LIMITS.note);
    expect(note.endsWith("…")).toBe(true);
    expect(long.startsWith(note.slice(0, -1))).toBe(true);
    expect(long.charAt(note.length - 1)).toBe(" ");
    const chart = chartBlockToWidgetSpec({
      type: "line",
      title: "Visits",
      subtitle: long,
      labels: ["a", "b"],
      series: [{ values: [1, 2] }],
    });
    expect(chart?.spec.kind === "line" && chart.spec.note?.endsWith("…")).toBe(true);
  });

  test("clipText keeps whole words, and cuts inside one only when a single word is too long", () => {
    expect(clipText("short", 10)).toBe("short");
    expect(clipText("one two three four", 12)).toBe("one two…");
    expect(clipText("one two, three", 10)).toBe("one two…");
    expect(clipText("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    // Never between an emoji's two halves.
    expect(clipText(`${"x".repeat(8)}😀😀`, 10)).toBe(`${"x".repeat(8)}…`);
  });
});
