import { ARRIVAL_STEPS, type ArrivalStep } from "./logic";

/*
 * The arrivals still to be welcomed on this phone, as a value (`marker.ts` keeps it with the app's other values): one
 * mark per person and workspace, with what the welcome says of how they came in, and the sheets already seen, so an app
 * closed in the middle picks up where it was. Pure, so the rules are tested without the phone.
 */

/** How the person came in: they made the workspace (its first run), or an invitation or an approved request let them in. */
export type ArrivalFrom = "created" | "invited";

export interface ArrivalMark {
  from: ArrivalFrom;
  /** The first agent the first run made: the photo stands it beside the person, and the welcome ends in its DM. */
  agentId?: string;
  /** The first run's area (`onboarding.areas.list.<area>`): the photo says what that agent is doing now. */
  area?: string;
  /** The plan the first run turned on, by its name ("" when on without a known name); absent while there is none. */
  plan?: string;
  /** The sheets already seen. */
  done: ArrivalStep[];
}

export type ArrivalMarks = Readonly<Record<string, ArrivalMark>>;

export const markKey = (userId: string, orgId: string) => `${userId}:${orgId}`;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The stored value, read leniently: anything unknown is dropped, never a reason to welcome someone twice. */
export function parseMarks(raw: string | null | undefined): ArrivalMarks {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const marks: Record<string, ArrivalMark> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const agentId = str(o.agentId);
    const area = str(o.area);
    const plan = str(o.plan);
    marks[key] = {
      from: o.from === "invited" ? "invited" : "created",
      ...(agentId ? { agentId } : {}),
      ...(area ? { area } : {}),
      ...(plan !== undefined ? { plan } : {}),
      done: Array.isArray(o.done) ? ARRIVAL_STEPS.filter((s) => (o.done as unknown[]).includes(s)) : [],
    };
  }
  return marks;
}

/** One more arrival; marking the same one again keeps the sheets it saw and takes what is new. */
export function withArrival(
  marks: ArrivalMarks,
  key: string,
  mark: Partial<Omit<ArrivalMark, "done">>,
): Record<string, ArrivalMark> {
  const before = marks[key];
  return {
    ...marks,
    [key]: { ...before, from: "created", ...mark, done: before?.done ?? [] },
  };
}

/** A sheet of the welcome seen: never opened again for this arrival. */
export function withStepDone(marks: ArrivalMarks, key: string, step: ArrivalStep): ArrivalMarks {
  const mark = marks[key];
  if (!mark || mark.done.includes(step)) return marks;
  return { ...marks, [key]: { ...mark, done: ARRIVAL_STEPS.filter((s) => s === step || mark.done.includes(s)) } };
}

/** The welcome is over: the mark goes. */
export function withoutArrival(marks: ArrivalMarks, key: string): ArrivalMarks {
  if (!(key in marks)) return marks;
  const { [key]: _gone, ...rest } = marks;
  return rest;
}
