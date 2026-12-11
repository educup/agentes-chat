import type { ConnectorDef, CustomServer, ToolDecision } from "@agenteschat/client";
import { catalogToolClass } from "@agenteschat/client/lib/access-levels";
import { connectedSummary } from "@agenteschat/client/lib/connected";
import { humanize } from "@agenteschat/client/lib/custom-tools";
import {
  bySubject,
  matchTool,
  partsOf,
  REVIEW_LEVELS,
  type ReviewTool,
  SENSITIVE_LEVELS,
  toolName,
} from "@agenteschat/client/lib/tool-review";
import type { TFunction } from "i18next";

/**
 * The review step of connecting a service on the phone ("O que faz", as on the web): pure pieces the sheet and
 * the tests share. No React Native imports.
 */

/**
 * Where a connect sheet is: what it does → connect → "done", the short confirmation that ends it. "Ajustar" there
 * goes on to the detail: its tools → who uses it.
 */
export type Step = "about" | "connect" | "done" | "review" | "who";

/** A catalog service starts with what agents could do there; a server by its address with connecting. */
export const CATALOG_STEPS: Step[] = ["about", "connect", "review", "who"];
// A server's tools never hold its flow: they work as they come in, and change on its Ferramentas.
export const ADDRESS_STEPS: Step[] = ["connect", "who"];

/** Each step's name for the progress dashes (the web's step names; "about" is the phone's own). */
export const STEP_KEYS: Record<Exclude<Step, "done">, string> = {
  about: "mobile.connectors.review.stepAbout",
  connect: "connectFlow.step.0",
  review: "connectFlow.step.1",
  who: "connectFlow.step.2",
};

/**
 * Where a sheet opens. A new service (no `existing` connection): on what it does. A connection: on who uses it (a
 * connection opens its own screen from the gallery); `start` asks for a step (back from a sign-in, its confirmation;
 * connecting again over a connection, for an admin).
 */
export function firstStep(existing: object | undefined, admin: boolean, start?: Step): Step {
  if (!existing) return "about";
  if (start === "connect") return admin ? "connect" : "who";
  if (start === "done" || start === "review") return admin ? start : "who";
  return "who";
}

/** What the review shows for a connection: a server's own tools, ours by scope, or nothing yet. */
export type ReviewTarget =
  | { kind: "server"; server: CustomServer }
  | { kind: "catalog"; def: ConnectorDef }
  | { kind: "loading" }
  | { kind: "none" };

/**
 * A server connected by its address (a vendor's own too) is in the servers' list under the connection's id;
 * our catalog connectors never are (their tools come with the catalog). While the list catches up with a
 * connection just made, it is loading.
 */
export function reviewTarget(
  connectionId: string,
  def: ConnectorDef | null,
  servers: CustomServer[] | undefined,
  fetching: boolean,
): ReviewTarget {
  const server = servers?.find((s) => s.id === connectionId);
  if (server) return { kind: "server", server };
  if (def?.kind === "catalog") return { kind: "catalog", def };
  return !servers || fetching ? { kind: "loading" } : { kind: "none" };
}

/**
 * The confirmation's sentence for a connection just made (the web's): who can use it and how many actions ask. A
 * server's tools work as they come in (ADR 0016 addendum of 2026-12-09): nothing waits on the person here.
 * `unreadable`: why its tools couldn't be read, when they couldn't. Null while the lists catch up.
 */
export function doneSummary(t: TFunction, target: ReviewTarget): { text: string; unreadable: string | null } | null {
  if (target.kind === "loading") return null;
  const server = target.kind === "server" ? target.server : null;
  const def = target.kind === "catalog" ? target.def : null;
  return { text: connectedSummary(t, { server, def }), unreadable: server?.toolsError ?? null };
}

/** A catalog connector's tools, read-only, classified by our scopes (the web's catalog review). */
export function catalogReviewTools(t: TFunction, def: ConnectorDef): ReviewTool[] {
  return def.tools.map((tool) => {
    const parts = partsOf(tool.name, def.id);
    const level = catalogToolClass(tool);
    return {
      name: tool.name,
      label: toolName(t, parts, tool.name),
      description: "",
      subject: parts.subject,
      level,
      suggested: level,
      reason: null,
      sensitive: tool.sensitive,
      pending: false,
      savedLabel: humanize(tool.name),
    };
  });
}

/** The levels a tool can take (sensitive ones only ask or are off). */
export const choicesOf = (tool: ReviewTool): ToolDecision[] =>
  tool.levels ?? (tool.sensitive ? SENSITIVE_LEVELS : REVIEW_LEVELS);

/**
 * "Nova": a tool whose level was a guess and no person picked one yet (ADR 0016 addendum of 2026-12-09); it works
 * meanwhile, asking for approval when the guess wasn't sure. `touched`: picked here, its save still on its way.
 */
export const isNew = (tool: ReviewTool, touched: ReadonlySet<string>) => tool.pending && !touched.has(tool.name);

/** What the tools are filtered by: all of them, or the ones at one level. */
export type ToolFilter = "all" | ToolDecision;

/** The levels in the order they let an agent do more on its own, ending with off (the filter's order). */
export const LEVEL_ORDER: ToolDecision[] = REVIEW_LEVELS;

/** The levels the tools are at, in that order, each with how many: the filter's choices. */
export function levelCounts(tools: ReviewTool[], levelOf: (tool: ReviewTool) => ToolDecision) {
  const all = LEVEL_ORDER.map((level) => ({ level, count: tools.filter((x) => levelOf(x) === level).length }));
  return all.filter((x) => x.count > 0);
}

export interface SubjectGroup {
  subject: string;
  label: string;
  /** Every tool of the subject (its count and summary). */
  tools: ReviewTool[];
  /** The ones the search matches (`tech`: matched by the technical name, shown under it). */
  hits: { tool: ReviewTool; tech: boolean }[];
}

/** Tools by subject, only subjects the search matches, as the web lists them. */
export function subjectsOf(t: TFunction, tools: ReviewTool[], query: string): SubjectGroup[] {
  return bySubject(t, tools)
    .map((g) => ({ ...g, hits: g.tools.map((tool) => ({ tool, ...matchTool(tool, query) })).filter((m) => m.ok) }))
    .filter((g) => g.hits.length > 0);
}

/** What the one list shows of the tools. */
export interface RowsView {
  query: string;
  filter: ToolFilter;
  levelOf: (tool: ReviewTool) => ToolDecision;
  /**
   * Tools given another level while this filter is on, kept in place until the filter changes: a row never vanishes
   * from under the finger that changed it.
   */
  stay: ReadonlySet<string>;
}

/**
 * The rows of the one list: the tools the search finds at the filter's level, a subject's tools together, in the
 * subjects' order.
 */
export function toolRows(t: TFunction, tools: ReviewTool[], view: RowsView) {
  return subjectsOf(t, tools, view.query)
    .flatMap((g) => g.hits)
    .filter(({ tool }) => view.filter === "all" || view.levelOf(tool) === view.filter || view.stay.has(tool.name));
}

/** Back from a sign-in that finished on the link route: Conectores opens that connection's confirmation. */
export const returnHref = (connectionId: string) => ({
  pathname: "/connectors" as const,
  params: { connected: connectionId },
});
