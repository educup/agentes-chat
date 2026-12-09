/**
 * Charts in messages: an agent writes a ```chart block with a
 * small JSON of data; the web and the phone app draw it, and the server draws it as a picture for a reply read
 * outside the apps. This is the shared half: reading and checking the block (data only, never code: anything off and
 * the block shows as plain code), formatting values, and the same data as a table (the card's "Tabela" and the full
 * screen).
 */

export type ChartType = "bar" | "line" | "pie" | "number";

export interface ChartSeries {
  name: string;
  values: number[];
}

export interface ChartSpec {
  type: ChartType;
  title: string;
  subtitle?: string;
  /** "%", "R$", "$", "€" or a short suffix ("ms", "h"). */
  unit?: string;
  labels: string[];
  series: ChartSeries[];
  /** `number`: the big value and a line under it ("+0,8 pp vs semana anterior"). */
  value?: number;
  delta?: string;
  /** `bar`: columns going up, instead of rows going right. */
  vertical?: boolean;
  /** `bar` of several series: one on top of another (parts of each label's total), instead of side by side. */
  stacked?: boolean;
}

/** Points per chart: past this, the data belongs in a Drive table. */
export const CHART_MAX_POINTS = 24;
const MAX_SERIES = 3;
const TYPES: readonly ChartType[] = ["bar", "line", "pie", "number"];

const text = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : null;

/** The block's JSON as a chart, or null when it isn't one we can draw honestly. */
export function parseChart(source: string): ChartSpec | null {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const type = (o.type === "kpi" ? "number" : o.type) as ChartType;
  if (!TYPES.includes(type)) return null;
  const title = text(o.title, 120);
  if (!title) return null;
  const labels = Array.isArray(o.labels) ? o.labels.map((l) => text(l, 60)) : [];
  if (labels.some((l) => l === null) || labels.length > CHART_MAX_POINTS) return null;
  const series: ChartSeries[] = [];
  for (const s of Array.isArray(o.series) ? o.series : []) {
    if (!s || typeof s !== "object") return null;
    const values = (s as { values?: unknown }).values;
    if (!Array.isArray(values) || values.length !== labels.length) return null;
    if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
    series.push({ name: text((s as { name?: unknown }).name, 40) ?? "", values: values as number[] });
  }
  if (series.length > MAX_SERIES) return null;
  const spec: ChartSpec = { type, title, labels: labels as string[], series };
  const subtitle = text(o.subtitle, 160);
  if (subtitle) spec.subtitle = subtitle;
  // A longer unit is a word that cut short would misread ("downloads" as "download"): the chart goes without it.
  const unit = text(o.unit, 9);
  if (unit && unit.length <= 8) spec.unit = unit;
  if (type === "number") {
    if (typeof o.value !== "number" || !Number.isFinite(o.value)) return null;
    spec.value = o.value;
    const delta = text(o.delta, 60);
    if (delta) spec.delta = delta;
    return spec;
  }
  if (labels.length < 2 || series.length === 0) return null;
  if (type === "pie") {
    const values = series[0]?.values ?? [];
    if (series.length !== 1 || values.some((v) => v < 0) || values.reduce((a, b) => a + b, 0) <= 0) return null;
  }
  if (type === "bar") {
    if (o.vertical === true || o.orientation === "vertical") spec.vertical = true;
    // A negative part has no place in a stack: those series sit side by side instead.
    if (
      (o.stacked === true || o.layout === "stacked") &&
      series.length > 1 &&
      series.every((s) => s.values.every((v) => v >= 0))
    )
      spec.stacked = true;
  }
  return spec;
}

/** One series' bar at one label, as shares of the chart's scale (0..1): it runs from `from` to `to`. */
export interface BarSegment {
  series: number;
  value: number;
  from: number;
  to: number;
  /** The bar's free end: the top of its stack (the last part with any length), or every bar side by side. */
  end: boolean;
}

/**
 * A bar chart's bars per label: one per series, side by side (each from zero) or stacked (each where the last ended),
 * on one scale, the tallest stack or bar filling it. Negative values draw as nothing, as one series' bars always have.
 */
export function barSegments(spec: ChartSpec): BarSegment[][] {
  const part = (v: number | undefined) => Math.max(0, v ?? 0);
  const ends = spec.labels.map((_, i) =>
    spec.stacked
      ? spec.series.reduce((a, s) => a + part(s.values[i]), 0)
      : Math.max(0, ...spec.series.map((s) => part(s.values[i]))),
  );
  const max = Math.max(0, ...ends) || 1;
  return spec.labels.map((_, i) => {
    let at = 0;
    const top = spec.series.reduce((last, s, k) => (part(s.values[i]) > 0 ? k : last), -1);
    return spec.series.map((s, k) => {
      const v = part(s.values[i]);
      const from = spec.stacked ? at : 0;
      at += v;
      return {
        series: k,
        value: s.values[i] ?? 0,
        from: from / max,
        to: (from + v) / max,
        end: !spec.stacked || k === top,
      };
    });
  });
}

/** What a bar or line chart says of one label: its value, or each series' ("Mon · Online 3 · In store 1"). */
export function barPointText(spec: ChartSpec, i: number, locale: string): string {
  const one = spec.series.length === 1;
  const parts = spec.series.map((s) => {
    const v = formatChartValue(s.values[i] ?? 0, spec.unit, locale);
    return one || !s.name ? v : `${s.name} ${v}`;
  });
  return [spec.labels[i] ?? "", ...parts].join(" · ");
}

const PREFIX = new Set(["R$", "US$", "$", "€", "£"]);

/** 15 → "15%", 1200 → "R$ 1.200", 6.7 → "6,7%" (pt-BR), 120 with "ms" → "120 ms". */
export function formatChartValue(value: number, unit: string | undefined, locale: string): string {
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: Math.abs(value) < 10 ? 2 : 1 }).format(value);
  if (!unit) return n;
  if (unit === "%") return `${n}%`;
  return PREFIX.has(unit) ? `${unit} ${n}` : `${n} ${unit}`;
}

/** The pie's shares, 0..1, in order. */
export function chartShares(spec: ChartSpec): number[] {
  const values = spec.series[0]?.values ?? [];
  const total = values.reduce((a, b) => a + b, 0);
  return values.map((v) => (total > 0 ? v / total : 0));
}

/** The same data as a table: the labels, then one column per series (and the share, for a pie). */
export function chartTable(
  spec: ChartSpec,
  locale: string,
  words: { item: string; share: string },
): { header: string[]; rows: string[][] } {
  const header = [words.item, ...spec.series.map((s) => s.name || words.item)];
  const shares = spec.type === "pie" ? chartShares(spec) : null;
  if (shares) header.push(words.share);
  const rows = spec.labels.map((label, i) => {
    const row = [label, ...spec.series.map((s) => formatChartValue(s.values[i] ?? 0, spec.unit, locale))];
    if (shares) row.push(formatChartValue(Math.round((shares[i] ?? 0) * 1000) / 10, "%", locale));
    return row;
  });
  return { header, rows };
}
