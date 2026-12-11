import { readValueSync, STORED, writeValueSync } from "@/lib/storage";
import type { ArrivalStep } from "./logic";
import { type ArrivalMark, markKey, parseMarks, withArrival, withoutArrival, withStepDone } from "./marks";

/*
 * Who just arrived in a workspace on this phone, from its first run (ADR 0162) or an invitation, still to be welcomed in
 * (ADR 0264's addendum): the app's welcome runs once per person and workspace, then the mark goes. Kept with the app's
 * other values, so signing out forgets it. The rules are `marks.ts`'.
 */

const read = () => parseMarks(readValueSync(STORED.arrivalPending));
const write = (marks: object) => writeValueSync(STORED.arrivalPending, JSON.stringify(marks));

/**
 * The person arrives in the workspace now: the first run opened it (`from: "created"`, the default, with its first
 * agent, its area and the plan it turned on when known), or an invitation or an approved request let them in
 * (`from: "invited"`).
 */
export function markArrival(userId: string, orgId: string, mark: Partial<Omit<ArrivalMark, "done">> = {}): void {
  write(withArrival(read(), markKey(userId, orgId), mark));
}

/** The person's welcome in the workspace, while it is still to come (or under way). */
export const arrivalOf = (userId: string, orgId: string): ArrivalMark | null => read()[markKey(userId, orgId)] ?? null;

/** Whether the person's welcome in the workspace is still to come. */
export const arrivalPending = (userId: string, orgId: string): boolean => arrivalOf(userId, orgId) !== null;

/** A sheet of the welcome was seen: an app closed in the middle doesn't open it again. */
export function noteArrivalStep(userId: string, orgId: string, step: ArrivalStep): void {
  const before = read();
  const after = withStepDone(before, markKey(userId, orgId), step);
  if (after !== before) write(after);
}

/** The welcome is done (or skipped): never again in this workspace on this phone. */
export function endArrival(userId: string, orgId: string): void {
  const before = read();
  const after = withoutArrival(before, markKey(userId, orgId));
  if (after !== before) write(after);
}
