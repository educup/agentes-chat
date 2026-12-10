import { type Executor, rowsOf, type SQL, sql } from "@agenteschat/db";
import { toolOriginOf } from "../tools/tool-origins";
import type { ToolContext, ToolDefinition, ToolOutput } from "../tools/types";
import { absorb } from "./provenance";
import { storedAudience } from "./reach";

/*
 * A personal agent's computer is an owner-private source (ADR 0283 §13, fourteenth round). Its workspace is read by its
 * owner alone, so:
 * - a personal agent's run keeps its own profile there (shell, the CLI's files) only while the computer is its owner's
 *   alone (`ownerPrivateComputer`: connected by the owner, not the workspace's, only the owner points agents at it, no
 *   agent but the owner's personal agents ever thought there, no seat, no code session) and the run's audience is the
 *   owner alone: what the CLI reads natively is then already held to that audience, which never widens;
 * - whatever a personal agent's run reads from a computer through our tools (`COMPUTER_SOURCES`) makes it held to its
 *   owner first, at the gateway's one execute (`computerToolRefusal`), so its later outputs reach the owner alone;
 * - any other agent (a workspace agent never absorbs) is kept out of a computer that holds a personal workspace
 *   (`personalWorkspaceOwner`): its turn there is locked to our tools and those sources refuse it.
 * Everything here fails closed: a row it can't read, a run it can't narrow, is a refusal or a locked turn.
 */

/** The sources whose tools act on a computer: its files and commands, screen, browser, its person's apps, devices. */
export const COMPUTER_SOURCES: ReadonlySet<string> = new Set([
  "sandbox",
  "desktop",
  "apps",
  "browser",
  "browser-handoff",
  "devices",
]);

/** Sources kept from another agent on a computer that holds a personal workspace (its person's apps act as them). */
const WORKSPACE_SOURCES: ReadonlySet<string> = new Set(["sandbox", "desktop", "browser", "browser-handoff"]);

/** Whether `tool` is a definition a trusted computer source listed. */
export const computerSourced = (tool: Pick<ToolDefinition, "name">) => {
  const origin = toolOriginOf(tool);
  return origin?.trusted === true && COMPUTER_SOURCES.has(origin.source);
};

/** What a personal agent's run, or another agent near a personal workspace, is told when a computer refuses it. */
export const COMPUTER_HELD_REFUSAL =
  "This run couldn't be kept to your owner after reading from the computer, so nothing was read. Answer here instead.";
export const PERSONAL_WORKSPACE_REFUSAL =
  "That computer holds someone's personal agent's private workspace: other agents can't use its files, screen or browser. Use another computer.";

/** An agent other than one of `owner`'s personal agents (the right hand, always locked to our tools, aside). */
const otherAgentSql = (a: SQL, owner: SQL) =>
  sql`not ((${a}.scope = 'personal' and ${a}.owner_user_id = ${owner}) or ${a}.builtin is not distinct from 'right_hand')`;

/**
 * Whether `machineId` is `owner`'s alone, as the computer of their personal agents' shell and files: a connected
 * computer they paired, not marked the workspace's, that only they point agents at; homed, seated, spilled or ever
 * thought on (a run tool token) by none but their personal agents; with no code session (whose people open terminals
 * there). Each person's access to its agents' screens and terminals then is the owner's alone (personal agents'
 * computers are their owner's, ADR 0283 phase 1).
 */
export async function ownerPrivateComputer(db: Executor, orgId: string, owner: string, machineId: string) {
  const o = sql`${owner}::text`;
  const [row] = rowsOf<{ ok: boolean }>(
    await db.execute(sql`select exists (select 1 from machines m
      where m.org_id = ${orgId}::uuid and m.id = ${machineId}::uuid and m.deleted_at is null
        and m.kind = 'connected' and m.paired_by_user_id = ${o} and not m.belongs_to_workspace
        and m.audience_mode = 'owner'
        and not exists (select 1 from agents a where a.org_id = m.org_id and a.machine_id = m.id
          and ${otherAgentSql(sql`a`, o)})
        and not exists (select 1 from run_tool_tokens t join agents a on a.id = t.agent_id
          where t.org_id = m.org_id and t.machine_id = m.id and ${otherAgentSql(sql`a`, o)})
        and not exists (select 1 from right_hand_seats s where s.org_id = m.org_id and s.machine_id = m.id)
        and not exists (select 1 from code_sessions c where c.org_id = m.org_id and c.machine_id = m.id)
        and (not (m.spill_own or m.spill_first) or not exists (select 1 from agents a
          where a.org_id = m.org_id and a.owner_user_id = ${o} and ${otherAgentSql(sql`a`, o)}))
    ) as ok`),
  );
  return row?.ok === true;
}

/**
 * Whose personal workspace `machineId` holds, if any: a connected computer its person paired, not the workspace's,
 * where one of their personal agents is homed or has thought (a run tool token, as long as it is kept). Null: none.
 */
export async function personalWorkspaceOwner(db: Executor, orgId: string, machineId: string) {
  const [row] = rowsOf<{ owner: string }>(
    await db.execute(sql`select m.paired_by_user_id as owner from machines m
      where m.org_id = ${orgId}::uuid and m.id = ${machineId}::uuid and m.kind = 'connected'
        and not m.belongs_to_workspace and m.paired_by_user_id is not null
        and (exists (select 1 from agents a where a.org_id = m.org_id and a.machine_id = m.id
            and a.scope = 'personal' and a.owner_user_id = m.paired_by_user_id)
          or exists (select 1 from run_tool_tokens t join agents a on a.id = t.agent_id
            where t.org_id = m.org_id and t.machine_id = m.id
              and a.scope = 'personal' and a.owner_user_id = m.paired_by_user_id))`),
  );
  return row?.owner ?? null;
}

/** A personal workspace among the computers of `orgId` named `name` (another device a tool names by name). */
async function personalWorkspaceNamed(db: Executor, orgId: string, name: string) {
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`select id from machines where org_id = ${orgId}::uuid and deleted_at is null
      and lower(name) = lower(${name.trim()})`),
  );
  for (const r of rows) if (await personalWorkspaceOwner(db, orgId, r.id)) return true;
  return false;
}

/**
 * Holds a personal agent's run to its owner for what it reads from a computer, its owner's private source: the one
 * absorb both doors use (the turn's own profile, `computerPrivacyLocks`; our tools, `computerToolRefusal`). True only
 * when its kept audience is then its owner alone.
 * TODO(phase 2 `personal_reached`): this content comes from outside the run's conversation and only its owner reads
 * it, so this absorb must also mark the run reached (`agent_runs.personal_reached`) once `run_absorb` takes it; the
 * held refusals and the fallbacks here then key on `heldReached`. The integrator wires it here, in one place.
 */
export async function holdToOwner(db: Executor, orgId: string, runId: string, owner: string): Promise<boolean> {
  await absorb(db, orgId, runId, { audience: [owner] });
  const kept = await storedAudience(db, orgId, runId);
  return !!kept && kept.length > 0 && kept.every((u) => u === owner);
}

interface AgentRow {
  scope: string;
  owner: string | null;
  machineId: string | null;
}

async function agentOf(db: Executor, orgId: string, agentId: string): Promise<AgentRow | null> {
  const [row] = rowsOf<{ scope: string; owner_user_id: string | null; machine_id: string | null }>(
    await db.execute(sql`select scope, owner_user_id, machine_id from agents
      where org_id = ${orgId}::uuid and id = ${agentId}::uuid`),
  );
  return row ? { scope: row.scope, owner: row.owner_user_id, machineId: row.machine_id } : null;
}

/**
 * Whether a computer turn of `agent` is locked to our tools by the computer's privacy, before its other rules: a
 * personal agent's keeps its own profile only on its owner's private computer with a run held to its owner alone; any
 * other agent's is locked on a computer that holds a personal workspace. A row that can't be read locks it.
 */
export async function computerPrivacyLocks(
  db: Executor,
  agent: { id: string; scope?: "workspace" | "personal" },
  turn: { orgId: string; runId: string; machineId: string | null | undefined },
): Promise<boolean> {
  const row = await agentOf(db, turn.orgId, agent.id).catch(() => null);
  if (!row) return true;
  const machineId = turn.machineId ?? row.machineId;
  if (row.scope === "personal") {
    const owner = row.owner;
    if (!owner || !machineId) return true;
    const audience = await storedAudience(db, turn.orgId, turn.runId).catch(() => null);
    // Held to its owner alone, an audience that never widens: what the CLI reads there stays the owner's.
    if (!audience || audience.length === 0 || audience.some((u) => u !== owner)) return true;
    if (!(await ownerPrivateComputer(db, turn.orgId, owner, machineId).catch(() => false))) return true;
    // What its CLI reads there comes from its owner's private source: the run takes it in as it starts the turn.
    return !(await holdToOwner(db, turn.orgId, turn.runId, owner).catch(() => false));
  }
  if (!machineId) return false;
  return (await personalWorkspaceOwner(db, turn.orgId, machineId).catch(() => "?")) !== null;
}

/**
 * Whether a personal agent's run may write on its computer (`heldReaders` of the computer's writing tools): its owner
 * reads it alone, on their private computer; another device named, or any doubt, null (refused while held).
 */
export async function computerWriteReaders(input: Record<string, unknown>, ctx: ToolContext) {
  if (typeof input.computer === "string" && input.computer.trim() !== "") return null;
  const row = await agentOf(ctx.db, ctx.orgId, ctx.agentId);
  const machineId = ctx.bridge?.machineId ?? row?.machineId;
  if (row?.scope !== "personal" || !row.owner || !machineId) return null;
  return (await ownerPrivateComputer(ctx.db, ctx.orgId, row.owner, machineId)) ? [row.owner] : null;
}

/**
 * The gateway's one door before a computer's tool runs (`computerSourced`), however it was called (now or approved):
 * a personal agent's run is held to its owner first (`absorb`), so what the tool reads back reaches no one else; any
 * other agent is refused on a computer holding a personal workspace. Null: it runs. Fails closed.
 */
export async function computerToolRefusal(ctx: ToolContext, tool: ToolDefinition, input: Record<string, unknown>) {
  const refused = (content: string, code: string): ToolOutput => ({ content, isError: true, data: { code } });
  try {
    const row = await agentOf(ctx.db, ctx.orgId, ctx.agentId);
    if (!row) return refused(COMPUTER_HELD_REFUSAL, "personal_agent.computer_held");
    if (row.scope === "personal") {
      if (!row.owner || !ctx.runId) return refused(COMPUTER_HELD_REFUSAL, "personal_agent.computer_held");
      if (!(await holdToOwner(ctx.db, ctx.orgId, ctx.runId, row.owner)))
        return refused(COMPUTER_HELD_REFUSAL, "personal_agent.computer_held");
      return null;
    }
    const origin = toolOriginOf(tool);
    if (!origin || !WORKSPACE_SOURCES.has(origin.source)) return null;
    const machineId = ctx.bridge?.machineId ?? row.machineId;
    const named = typeof input.computer === "string" && input.computer.trim() !== "" ? input.computer : null;
    if (
      (machineId && (await personalWorkspaceOwner(ctx.db, ctx.orgId, machineId))) ||
      (named && (await personalWorkspaceNamed(ctx.db, ctx.orgId, named)))
    )
      return refused(PERSONAL_WORKSPACE_REFUSAL, "personal_agent.personal_workspace");
    return null;
  } catch {
    return refused(COMPUTER_HELD_REFUSAL, "personal_agent.computer_held");
  }
}
