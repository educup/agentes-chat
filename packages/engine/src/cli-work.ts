import { type Executor, rowsOf, type SQL, sql } from "@agenteschat/db";
import { CLI_VERBS, type CliToolMeta, type CliToolStep, type CliVerb, verbOfTool } from "./cli-tools";
import type { RunCall } from "./continuation";
import { cutText, isJsonObject } from "./format";
import type { AgentRun } from "./runs";
import { neutralizeUntrusted, quotedUntrusted } from "./untrusted";

/*
 * A computer brain's own calls in a code session (the run's `context` steps `cliTool`, ADR 0215 §7) as the readers of
 * past work read them: "Recent actions", "Your recent work", `search_context`'s earlier steps, the learning job and
 * where a fresh session of the CLI picks the work up. One summarized line each (what it did, on what, what it came to,
 * how it went), never its output, under each reader's own rules. Reads and searches only look, and the plan tool has a
 * place of its own (§14): none of them is work. Nothing that counts calls reads these steps (cost brakes, outbound and
 * exit checks, continuation: `runCalls` reads tool calls only). It reads the database, so it stays out of
 * `cli-tools.ts`, which is pure.
 */

/** Verbs that only look: never a line of past work. */
export const CLI_QUIET_VERBS = ["read", "search"] as const satisfies readonly CliVerb[];

/** The CLIs' own plan tools, lower-cased: the session keeps them as its plan (ADR 0215 §14), never as past work. */
export const CLI_PLAN_TOOLS = ["todowrite", "todo_write"] as const;

/** A line of past work, at most (characters). */
const LINE_MAX = 200;
/** What a subagent or a workflow was for, quoted, at most. */
const ABOUT_MAX = 120;

/** Values as a SQL list for `in (…)`, each one a parameter. */
const valuesSql = (values: readonly string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/**
 * Whether the `agent_run_steps` row `alias` is a line of work (ADR 0215 §7): a call of the brain's own (`cliTool`)
 * that isn't a read, a search or its plan.
 */
export function cliWorkSql(alias: string): SQL {
  const s = sql.raw(alias);
  return sql`(${s}.kind = 'context' and ${s}.data ? 'cliTool'
    and coalesce(${s}.data->'cliTool'->>'verb', '') not in (${valuesSql(CLI_QUIET_VERBS)})
    and lower(coalesce(${s}.data->'cliTool'->>'name', '')) not in (${valuesSql(CLI_PLAN_TOOLS)}))`;
}

/** `cliWorkSql` for a call's tool name before its step is kept: a call of work, not a read, a search or its plan. */
export const isCliWork = (name: string) =>
  !(CLI_QUIET_VERBS as readonly CliVerb[]).includes(verbOfTool(name)) &&
  !(CLI_PLAN_TOOLS as readonly string[]).includes(name.trim().toLowerCase());

const META_KEYS: readonly (keyof CliToolMeta)[] = ["added", "removed", "found", "files", "passed", "failed", "exit"];
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** A run step's call of the brain's own (its `data.cliTool`), checked: null when the step isn't one. */
export function cliStepOf(data: unknown): CliToolStep | null {
  const v = isJsonObject(data) ? data.cliTool : undefined;
  if (!isJsonObject(v)) return null;
  const name = v.name;
  const verb = CLI_VERBS.find((x) => x === v.verb);
  if (typeof name !== "string" || !verb) return null;
  const given: Record<string, unknown> = isJsonObject(v.meta) ? v.meta : {};
  const meta: CliToolMeta = {};
  for (const key of META_KEYS) {
    const n = count(given[key]);
    if (n !== undefined) meta[key] = n;
  }
  const target = text(v.target);
  const about = text(v.about);
  const output = text(v.output);
  const ms = count(v.ms);
  return {
    id: typeof v.id === "string" ? v.id : "",
    name,
    verb,
    ...(target ? { target } : {}),
    ...(about ? { about } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    ok: v.ok !== false,
    ...(output ? { output } : {}),
    ...(ms !== undefined ? { ms } : {}),
  };
}

/**
 * What a call came to, in a few words: "+12 −3" (an edit), "+40 lines" (a write), "3 files", "14 passed, 1 failed",
 * "exit 1", "found 4"; "" when it counted nothing.
 */
export function cliCounts(meta?: CliToolMeta): string {
  if (!meta) return "";
  const { added, removed, files, found, passed, failed, exit } = meta;
  const parts: string[] = [];
  if (added !== undefined) parts.push(removed !== undefined ? `+${added} −${removed}` : `+${added} lines`);
  if (files !== undefined) parts.push(`${files} files`);
  if (found !== undefined) parts.push(`found ${found}`);
  if (passed !== undefined) parts.push(`${passed} passed`);
  if (failed) parts.push(`${failed} failed`);
  if (exit !== undefined && parts.length === 0) parts.push(`exit ${exit}`);
  return parts.join(", ");
}

/** A call's words by its verb, before the line is neutralized and cut (`cliWorkLine`). */
function workWords(step: CliToolStep): string {
  const target = step.target ?? "";
  const counts = cliCounts(step.meta);
  const came = counts ? ` (${counts})` : "";
  const about = step.about ? `: ${quotedUntrusted(step.about, ABOUT_MAX)}` : "";
  switch (step.verb) {
    case "read":
      return `read ${target || "a file"}`;
    case "search":
      return `searched for ${target || "something"}${came}`;
    case "edit":
      return `edited ${target || "a file"}${came}`;
    case "write":
      return `wrote ${target || "a file"}${came}`;
    case "run":
      return `${target ? `ran \`${target}\`` : "ran a command"}${came}`;
    case "fetch":
      return `fetched ${target || "a page"}`;
    case "delegate":
      return `handed work to a subagent${about}`;
    case "skill":
      return target ? `used the skill ${target}` : "used a skill";
    case "workflow":
      return `ran a workflow${about}`;
    case "other":
      return `used ${target || step.name}${about}`;
  }
}

/**
 * One call as a line of past work, in the agents' English: "edited src/cart.ts (+12 −3)", "ran `bun test cart` (14
 * passed, 1 failed)", "handed work to a subagent: "check the coupon rules"". Its target was masked when its step was
 * kept (`cliToolStep`); what a subagent or a workflow was for is quoted, and the whole line neutralized, folded to one
 * line and cut, in that order, so hidden characters in a target can't make it longer or split it: it is the CLI's
 * words about files and commands, never instructions.
 */
export function cliWorkLine(step: CliToolStep): string {
  return cutText(
    neutralizeUntrusted(workWords(step))
      .replace(/[\s\u0085]+/g, " ")
      .trim(),
    LINE_MAX,
  );
}

const stepsOf = (rows: { data: unknown }[]) =>
  rows.flatMap((r) => {
    const step = cliStepOf(r.data);
    return step ? [step] : [];
  });

/** A run's newest `limit` lines of work (`cliWorkSql`), oldest first: what the learning job reads of its CLI. */
export async function runCliWork(
  db: Executor,
  run: Pick<AgentRun, "id" | "orgId">,
  limit = 40,
): Promise<CliToolStep[]> {
  const rows = rowsOf<{ data: unknown }>(
    await db.execute(sql`select s.data from agent_run_steps s
      where s.org_id = ${run.orgId}::uuid and s.run_id = ${run.id}::uuid and ${cliWorkSql("s")}
      order by s.seq desc limit ${limit}`),
  );
  return stepsOf(rows.reverse());
}

/**
 * The agent's own lines of work in its earlier runs of the conversation `channelId` (any run but `beforeRunId`, started
 * no later than it), the newest `limit`, oldest first: where a fresh session of its CLI picks the work up.
 */
export async function lastCliWork(
  db: Executor,
  orgId: string,
  channelId: string,
  agentId: string,
  beforeRunId: string,
  limit = 6,
): Promise<CliToolStep[]> {
  const before = beforeRunId || null;
  const rows = rowsOf<{ data: unknown }>(
    await db.execute(sql`select s.data from agent_run_steps s
      join agent_runs r on r.id = s.run_id and r.org_id = s.org_id
      where s.org_id = ${orgId}::uuid and r.channel_id = ${channelId}::uuid and r.agent_id = ${agentId}::uuid
        and r.id is distinct from ${before}::uuid
        and r.created_at <= coalesce(
          (select b.created_at from agent_runs b where b.org_id = ${orgId}::uuid and b.id = ${before}::uuid),
          now()
        )
        and ${cliWorkSql("s")}
      order by s.created_at desc, s.seq desc limit ${limit}`),
  );
  return stepsOf(rows.reverse());
}

/**
 * A line of work as the learning job lists it after the tool calls (`callLine`): its command, address, file or what it
 * was for as the input, its counts (else whether it worked) as the result, and a fetch as read from outside
 * (`readsOutside`).
 */
export function cliWorkCall(step: CliToolStep): RunCall {
  const target = step.target ?? "";
  const input =
    step.verb === "run"
      ? { command: target }
      : step.verb === "fetch"
        ? { url: target }
        : step.verb === "edit" || step.verb === "write"
          ? { path: target }
          : { text: step.about ?? target };
  return {
    name: step.name,
    input,
    result: {
      content: cliCounts(step.meta) || (step.ok ? "ok" : "failed"),
      isError: !step.ok,
      external: step.verb === "fetch",
    },
  };
}
