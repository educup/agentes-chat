import type { Approval } from "@agenteschat/client";
import { approvalCards } from "@agenteschat/client/lib/approval-card";
import { approvalWhy } from "@agenteschat/client/lib/approval-origin";
import { type ApprovalChangeKind, approvalChange } from "@agenteschat/client/lib/approval-review";
import { approvalLetter, approvalValues } from "@agenteschat/client/lib/approval-words";
import { plainLine } from "@agenteschat/client/lib/markdown";
import type { TFunction } from "i18next";
import { genderOf } from "../shared/logic";

/**
 * A request an agent makes before a sensitive action: how risky it is (high
 * risk takes a hold, never a tap), the facts the sheet lists, and the order
 * of what waits on you.
 */

// The verb, the risk and the chips are the web's own rules (`@agenteschat/client/lib/approval-kind`).
export {
  type ApprovalAction,
  type ApprovalTrait,
  approvalAction,
  approvalRisk,
  approvalTraits,
  approveAlwaysOffered,
} from "@agenteschat/client/lib/approval-kind";
export { approveAlwaysHint, approveAlwaysLabel } from "@agenteschat/client/lib/approval-words";

/**
 * The toast after "Aprovar sempre": the agent won't ask for this again, and where to undo it (its profile). With
 * `routine` ("Sempre nesta rotina"): that routine won't, and the place is its settings.
 */
export function approveAlwaysToast(t: TFunction, name: string, routine?: string | null) {
  if (routine) {
    return { title: t("approval.always.doneRoutine", { routine }), subtitle: t("approval.always.undoRoutine") };
  }
  return { title: t("approval.always.done", { name }), subtitle: t(`mobile.approval.alwaysUndo${genderOf(name)}`) };
}

/** Waiting on you: pending ones you may decide, in the order the agents asked (the web's `approvalCards` order). */
export function waitingApprovals(list: Approval[], now = Date.now()): Approval[] {
  return approvalCards(
    list.filter((a) => a.status === "pending" && a.canDecide && new Date(a.expiresAt).getTime() > now),
  ).flat();
}

/**
 * The details table of a request: where it goes
 * (`via`: the connector and its account) first, then the exact values it runs with, in words and one level
 * into objects (the web's `approvalValues`: one sent empty has an empty value, which its row says). Only what
 * the request carries; nothing is made up. `label: null` is the "Por onde" row (its label is translated).
 * `long`: every value whole (the request's sheet); else values over 60 characters stay out (cards).
 */
export function approvalTable(
  a: Pick<Approval, "tool" | "scope" | "detail" | "params" | "connector" | "connectorAccount" | "email">,
  max = 3,
  connectorName: (id: string) => string = (id) => id,
  long = false,
): { label: string | null; value: string }[] {
  const via = a.connector ? [connectorName(a.connector), a.connectorAccount].filter(Boolean).join(" · ") : "";
  const rows: { label: string | null; value: string }[] = via ? [{ label: null, value: via }] : [];
  for (const [label, value] of approvalValues(a, { max, long })) rows.push({ label, value });
  return rows.slice(0, max);
}

/**
 * The text a request will write, for its screens (ADR 0273): what `approvalChange` finds (a description, a comment, a
 * message), else a message a connector sends (`approvalLetter`), its subject in bold over its text. Null when it
 * writes none, and for an email, which shows as the email.
 */
export function approvalWrites(
  a: Pick<Approval, "tool" | "params" | "email" | "connector">,
): { kind: ApprovalChangeKind; text: string } | null {
  const change = approvalChange(a);
  if (change) return { kind: change.kind, text: change.text };
  const letter = approvalLetter(a);
  if (!letter?.body) return null;
  return { kind: "message", text: letter.subject ? `**${letter.subject}**\n\n${letter.body}` : letter.body };
}

/** What the agent said right before asking: its `why`, else the last turn of the trail. */
export function approvalSaid(a: Pick<Approval, "why" | "trail">): string | null {
  const last = a.trail?.at(-1)?.text;
  return approvalWhy(a) || (last ? plainLine(last) : "") || null;
}
