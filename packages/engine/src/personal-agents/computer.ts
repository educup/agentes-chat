import { QUIET_LOG_PROTOCOL } from "@agenteschat/adapters";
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

/** Sources kept from another agent on a computer that holds a personal workspace: every one that reaches a computer. */
const WORKSPACE_SOURCES: ReadonlySet<string> = new Set(["sandbox", "desktop", "apps", "browser", "browser-handoff"]);

/**
 * Computer tools that mark what they read themselves (`markComputerRead`), only when they read a computer at all
 * (fifteenth round): `computer_status` with no computer and no device reads nothing.
 */
export const SELF_MARKED: ReadonlySet<string> = new Set(["computer_status"]);

/**
 * A phone's or simulator's tool (eighteenth round): each of its requests to the host passes `computerUseRefusal` there
 * (`phoneOp`, `withConnectedMachine`), so it holds the run itself, only once that host is its to use; the gateway
 * doesn't mark it before (another owner's host refused there reads nothing).
 */
export const selfMarkedDevice = (tool: Pick<ToolDefinition, "name">) => {
  const origin = toolOriginOf(tool);
  return origin?.trusted === true && origin.source === "devices" && /^(phone|simulator)_/.test(tool.name);
};

/**
 * Device ops that read nothing there before what they do (eighteenth and nineteenth rounds): a repair, a simulator
 * started or stopped (`reads` false), a wait for a device, whose note goes out before anything is read there. A run
 * reached already is still judged for its audience (`heldReached`).
 */
const NON_READING: ReadonlySet<string> = new Set([
  "phone_repair",
  "simulator_start",
  "simulator_stop",
  "wait_for_device",
]);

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
        and not exists (select 1 from machine_personal_workspaces w where w.org_id = m.org_id
          and w.machine_id = m.id and w.owner_user_id <> ${o})
        and (not (m.spill_own or m.spill_first) or not exists (select 1 from agents a
          where a.org_id = m.org_id and a.owner_user_id = ${o} and ${otherAgentSql(sql`a`, o)}))
    ) as ok`),
  );
  return row?.ok === true;
}

/**
 * The durable record that a personal agent wrote its owner's private content on a computer (ADR 0283, fifteenth round):
 * one row per computer and owner (`machine_personal_workspaces`), written when a run gets its own profile there or may
 * write there (a model brain's `write_file` leaves no run tool token). Kept whatever happens to the computer after:
 * marked the workspace's, re-paired, shared.
 */
export async function recordPersonalWorkspace(
  db: Executor,
  at: { orgId: string; machineId: string; owner: string; agentId: string },
) {
  await db.execute(sql`insert into machine_personal_workspaces (org_id, machine_id, owner_user_id)
    values (${at.orgId}::uuid, ${at.machineId}::uuid, ${at.owner}) on conflict do nothing`);
}

/**
 * Whose personal workspace `machineId` holds, if any: one a personal agent wrote its owner's content on (the durable
 * record, whatever the computer became since: the workspace's, someone else's, shared), or a connected computer its
 * person paired, not the workspace's, where one of their personal agents is homed or has thought (a run tool token).
 * It stays theirs until a cleanup of it is verified (none yet): other agents are kept out. Null: none.
 */
export async function personalWorkspaceOwner(db: Executor, orgId: string, machineId: string) {
  const [row] = rowsOf<{ owner: string | null }>(
    await db.execute(sql`select coalesce(
      (select w.owner_user_id from machine_personal_workspaces w where w.org_id = ${orgId}::uuid
        and w.machine_id = ${machineId}::uuid order by w.first_at, w.owner_user_id limit 1),
      (select m.paired_by_user_id from machines m
        where m.org_id = ${orgId}::uuid and m.id = ${machineId}::uuid and m.kind = 'connected'
          and not m.belongs_to_workspace and m.paired_by_user_id is not null
          and (exists (select 1 from agents a where a.org_id = m.org_id and a.machine_id = m.id
              and a.scope = 'personal' and a.owner_user_id = m.paired_by_user_id)
            or exists (select 1 from run_tool_tokens t join agents a on a.id = t.agent_id
              where t.org_id = m.org_id and t.machine_id = m.id
                and a.scope = 'personal' and a.owner_user_id = m.paired_by_user_id)))) as owner`),
  );
  return row?.owner ?? null;
}

/**
 * A computer stopped being its owner's alone (marked the workspace's, shared with people, help turned on…): every
 * personal agent's run still working there with its own profile stops now (ADR 0283, fifteenth round), rather than
 * finish its turn, or reattach to it, with a shell where others now read. The next turn of any run there is locked.
 */
export async function revokePrivateTurns(
  deps: { db: Executor; pubsub?: import("@agenteschat/adapters").PubSub },
  orgId: string,
  machineId: string,
  /** The change about to be written widens it (sixteenth round): fence first, before anyone else gets in. */
  widening = false,
) {
  const owner = await personalWorkspaceOwner(deps.db, orgId, machineId);
  if (!owner || (!widening && (await ownerPrivateComputer(deps.db, orgId, owner, machineId)))) return [];
  const live = rowsOf<{ id: string }>(
    await deps.db.execute(sql`select distinct r.id from agent_runs r
      join run_tool_tokens t on t.run_id = r.id and t.machine_id = ${machineId}::uuid and t.revoked_at is null
      join agents a on a.id = r.agent_id and a.scope = 'personal'
      where r.org_id = ${orgId}::uuid and r.status in ('queued', 'running', 'waiting_input', 'waiting_approval')`),
  );
  const { stopRun } = await import("../cancel");
  const { schema, eq } = await import("@agenteschat/db");
  const stopped: string[] = [];
  for (const { id } of live) {
    const [run] = await deps.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
    if (!run) continue;
    // A run that can't be stopped fails the change that would open the computer (seventeenth round): never swallowed.
    await stopRun(deps as never, orgId, run, null, { type: "system", reason: "computer_shared" });
    // Its tool token goes with it in the widening's transaction (eighteenth round): the stop reaches the runner with no
    // answer, so nothing its turn still asks of the server once the computer is open is let through.
    await deps.db.execute(sql`update run_tool_tokens set revoked_at = now() where run_id = ${id}::uuid
      and revoked_at is null`);
    stopped.push(id);
  }
  return stopped;
}

/**
 * The lock that serializes a computer being opened to others with a personal agent's turn going to it (ADR 0283 R6,
 * seventeenth round): the widening change takes it in the transaction that stops personal runs and writes the change;
 * a personal turn takes it to check the computer and record its workspace before anything is sent. Until the
 * transaction ends.
 */
export async function lockComputer(tx: Executor, machineId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`personal-computer:${machineId}`}, 0))`);
}

/** What a write is told when the computer is being opened to others right now (eighteenth round). */
export const COMPUTER_OPENING_REFUSAL =
  "This computer is being opened to other people right now, so nothing more of yours is written there. Ask your owner.";

/** Writes admitted on each computer in this process, until the host answers (`fencedHostWrite`). */
const admitted = new Map<string, Set<Promise<unknown>>>();
/** Computers a change is opening to others in this process now (`openingComputer`). */
const opening = new Map<string, number>();
/** How long a change that opens a computer waits for the writes admitted there before it gives up. */
export const OPENING_DRAIN_MS = 60_000;

/**
 * A write on `machineId` (a file, a checkout's sync) inside the widening fence (ADR 0283 R6, eighteenth round): checked
 * under the computer's lock (`lockComputer`, `computerWriteRefusal`) right before the host call, and held as admitted
 * until the host answers, so a change that opens the computer to others waits for it first (`openingComputer`); one
 * being made now refuses it. `{ refused }`: nothing was sent. No transaction stays open across the host call: the hub
 * reads the database for each request.
 */
export async function fencedHostWrite<T>(
  db: import("@agenteschat/db").Database,
  ctx: { orgId: string; agentId: string; runId?: string },
  machineId: string,
  host: () => Promise<T>,
  options: {
    /**
     * What the host goes on writing after it answered (nineteenth round): a clone answered `cloning` keeps writing
     * there. The write stays admitted until this settles; null: nothing goes on.
     */
    goesOn?: (value: T) => Promise<unknown> | null;
    /** What is checked under the lock (default: the write's own check, `computerWriteRefusal`). */
    check?: (tx: Executor) => Promise<string | null>;
  } = {},
): Promise<{ refused: string } | { value: T }> {
  // One admission for the whole write (twentieth round): the request and what the host goes on writing after it
  // answered, so a change that opens the computer while the request is out waits for both. Registered under the
  // computer's lock, in the transaction that checks it (twenty-first round): a change that opens the computer after the
  // check sees it, whenever it starts; a rollback releases it.
  let release: () => void = () => undefined;
  const admission = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refused: string | null;
  try {
    refused = await db.transaction(async (tx) => {
      await lockComputer(tx, machineId);
      const kept = options.check ? await options.check(tx) : await computerWriteRefusal(tx, ctx, machineId);
      if (kept) return kept;
      // A change being made now refuses it; from here to the write being held, nothing awaits.
      if (opening.get(machineId)) return COMPUTER_OPENING_REFUSAL;
      admit(machineId, admission);
      return null;
    });
  } catch (error) {
    release();
    throw error;
  }
  if (refused) {
    release();
    return { refused };
  }
  let value: T;
  try {
    value = await host();
  } catch (error) {
    release();
    throw error;
  }
  const rest = options.goesOn?.(value) ?? null;
  if (rest) rest.then(release, release);
  else release();
  return { value };
}

/** Holds `work` as admitted on `machineId` until it settles (`openingComputer` waits for it). */
function admit(machineId: string, work: Promise<unknown>) {
  const held = admitted.get(machineId) ?? new Set<Promise<unknown>>();
  admitted.set(machineId, held.add(work));
  const release = () => {
    held.delete(work);
    if (held.size === 0 && admitted.get(machineId) === held) admitted.delete(machineId);
  };
  work.then(release, release);
}

/**
 * A change that opens `machineId` to others (shared, the workspace's, someone allowed always), made inside the widening
 * fence (ADR 0283 R6, eighteenth round): from now no write is admitted there (`fencedHostWrite`), the writes admitted
 * before are waited for (`OPENING_DRAIN_MS`, else it fails and nothing changes), then `change` runs, which stops the
 * personal runs there and writes the change under the computer's lock (`lockComputer`, `revokePrivateTurns`).
 */
export async function openingComputer<T>(machineId: string, change: () => Promise<T>, drainMs = OPENING_DRAIN_MS) {
  opening.set(machineId, (opening.get(machineId) ?? 0) + 1);
  try {
    const pending = [...(admitted.get(machineId) ?? [])];
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), drainMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (!drained) throw new Error("A personal agent's write is still going on this computer: try again in a minute.");
    }
    return await change();
  } finally {
    const n = (opening.get(machineId) ?? 1) - 1;
    if (n > 0) opening.set(machineId, n);
    else opening.delete(machineId);
  }
}

/**
 * Whether a personal agent's computer turn may go to its computer now, any profile, chat included (ADR 0283, seventeenth
 * round): under the computer's lock (`lockComputer`), it must be its owner's alone (`personalHostRefusal`), and it is
 * recorded as holding its owner's workspace before anything is sent, since the CLI keeps the turn's transcript there.
 * Null: it may. Any other agent's turn: null, nothing recorded.
 */
export async function admitPersonalHost(
  db: import("@agenteschat/db").Database,
  turn: { orgId: string; agentId: string; machineId: string | null | undefined },
): Promise<string | null> {
  const row = await agentOf(db, turn.orgId, turn.agentId).catch(() => null);
  if (!row) return PERSONAL_HOST_REFUSAL;
  if (row.scope !== "personal") return null;
  const machineId = turn.machineId;
  if (!row.owner || !machineId) return PERSONAL_HOST_REFUSAL;
  const owner = row.owner;
  try {
    return await db.transaction(async (tx) => {
      await lockComputer(tx, machineId);
      const refused = await personalHostRefusal(tx, turn);
      if (refused) return refused;
      await recordPersonalWorkspace(tx, { orgId: turn.orgId, machineId, owner, agentId: turn.agentId });
      return null;
    });
  } catch {
    return PERSONAL_HOST_REFUSAL;
  }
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
 * when its kept audience is then its owner alone. What it reads there comes from outside the run's conversation and
 * only its owner reads it, so the run is also reached (`agent_runs.personal_reached`): every held refusal applies
 * after (`heldReached`). Its own profile still keys on the audience being its owner alone (`computerPrivacyLocks`).
 */
export async function holdToOwner(db: Executor, orgId: string, runId: string, owner: string): Promise<boolean> {
  await absorb(db, orgId, runId, { audience: [owner], reached: true });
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
    // What its CLI reads there comes from its owner's private source: the run takes it in as it starts the turn, and
    // the computer is recorded as holding its owner's workspace before the CLI writes anything there.
    if (!(await holdToOwner(db, turn.orgId, turn.runId, owner).catch(() => false))) return true;
    return !(await recordPersonalWorkspace(db, { orgId: turn.orgId, machineId, owner, agentId: agent.id })
      .then(() => true)
      .catch(() => false));
  }
  if (!machineId) return false;
  return (await personalWorkspaceOwner(db, turn.orgId, machineId).catch(() => "?")) !== null;
}

/**
 * Whether a personal agent's run may write on its computer (`heldReaders` of the computer's writing tools): its owner
 * reads it alone, on their private computer; another device named, or any doubt, null (refused while held).
 */
export async function computerWriteReaders(input: Record<string, unknown>, ctx: ToolContext) {
  const row = await agentOf(ctx.db, ctx.orgId, ctx.agentId);
  if (row?.scope !== "personal" || !row.owner) return null;
  // The machine the write is dispatched to, as `withSandbox` resolves it (fifteenth round): one resolution for both.
  const { sandboxTargetMachine } = await import("../sandbox");
  const named = typeof input.computer === "string" ? input.computer : undefined;
  const machineId = await sandboxTargetMachine(ctx.db as never, ctx, named).catch(() => null);
  if (!machineId) return null;
  if (!(await ownerPrivateComputer(ctx.db, ctx.orgId, row.owner, machineId))) return null;
  // Recorded before it writes (a model brain's write leaves no run tool token): the computer holds its owner's workspace.
  await recordPersonalWorkspace(ctx.db, { orgId: ctx.orgId, machineId, owner: row.owner, agentId: ctx.agentId });
  return [row.owner];
}

/**
 * The audience a personal agent's run will have once `tool` reads a computer (ADR 0283 R3, fifteenth round): its owner
 * alone (`holdToOwner`), or nobody when its owner isn't in its audience; null when `tool` reads no computer or the run
 * isn't a personal agent's. The held policy judges a computer's tool for this audience before it runs, so a call that
 * would be refused once it read is refused before it reads (or posts a card, claims an approval, waits with a note).
 */
export async function computerBound(
  ctx: Pick<ToolContext, "db" | "orgId" | "agentId" | "runId">,
  tool: Pick<ToolDefinition, "name">,
): Promise<string[] | null> {
  if (!ctx.runId || !computerSourced(tool) || SELF_MARKED.has(tool.name) || NON_READING.has(tool.name)) return null;
  const row = await agentOf(ctx.db, ctx.orgId, ctx.agentId);
  if (row?.scope !== "personal") return null;
  if (!row.owner) return [];
  const kept = await storedAudience(ctx.db, ctx.orgId, ctx.runId);
  return kept && !kept.includes(row.owner) ? [] : [row.owner];
}

/**
 * Why `ctx`'s run may not reach `machineId`, the computer a request actually goes to (`machineScope`, ADR 0283 R1/R3,
 * fifteenth round): every source's request passes here with the machine it dispatches to (a named device by id,
 * prefix or name, a mission's, a code session's, a seat, a browser profile's, a person's apps). A personal agent's run
 * is held to its owner first (`holdToOwner`), only now that a computer is read; any other agent is kept out of a
 * computer that holds a personal workspace. A request with no run (a cleanup job) passes. Null: it may. Fails closed.
 */
export async function computerUseRefusal(
  db: Executor,
  ctx: { orgId: string; agentId: string; runId?: string },
  machineId: string,
  reads = true,
): Promise<string | null> {
  if (!ctx.runId) return null;
  try {
    const row = await agentOf(db, ctx.orgId, ctx.agentId);
    if (!row) return COMPUTER_HELD_REFUSAL;
    // Someone else's personal workspace (sixteenth round): no other agent uses it, another owner's personal ones neither.
    if (await keptOut(db, ctx.orgId, row, machineId)) return PERSONAL_WORKSPACE_REFUSAL;
    // A request that reads nothing there (a screen's layout of the run's own markup) holds nothing to its owner.
    if (row.scope === "personal" && !reads) return null;
    if (row.scope === "personal")
      return row.owner && (await holdToOwner(db, ctx.orgId, ctx.runId, row.owner)) ? null : COMPUTER_HELD_REFUSAL;
    return null;
  } catch {
    return COMPUTER_HELD_REFUSAL;
  }
}

/** Whether a computer holding someone's personal workspace keeps `row`'s agent out: any agent but that owner's own. */
async function keptOut(db: Executor, orgId: string, row: AgentRow, machineId: string) {
  const holder = await personalWorkspaceOwner(db, orgId, machineId);
  return Boolean(holder && (row.scope !== "personal" || holder !== row.owner));
}

/**
 * Whose workspace first (ADR 0283, seventeenth round): whether `ctx`'s agent is kept out of `machineId` because it holds
 * someone else's personal workspace, checked before anything else a device path does there (an access request to its
 * owner included). Marks nothing. Null: it isn't. Unreadable: kept out.
 */
export async function workspaceRefusal(db: Executor, ctx: { orgId: string; agentId: string }, machineId: string) {
  const row = await agentOf(db, ctx.orgId, ctx.agentId).catch(() => null);
  if (!row) return PERSONAL_WORKSPACE_REFUSAL;
  return (await keptOut(db, ctx.orgId, row, machineId).catch(() => true)) ? PERSONAL_WORKSPACE_REFUSAL : null;
}

/** What a personal agent's turn is told when its computer is not its owner's alone (sixteenth round). */
export const PERSONAL_HOST_REFUSAL =
  "A personal agent thinks on a computer only when it is its owner's alone, and this one isn't (someone else connected it, it is the workspace's, others' agents or people use it). Your owner can point you at their own computer, or at a model.";

/**
 * Why a computer turn of a personal agent may not go to `machineId` at all (ADR 0283, sixteenth round): its system text,
 * its conversation and its prompt are written there (the CLI's system file, its transcript), whatever its profile, so
 * the computer must be its owner's alone (`ownerPrivateComputer`). Null for any other agent, or when it may. Fails
 * closed.
 */
export async function personalHostRefusal(
  db: Executor,
  turn: { orgId: string; agentId: string; machineId: string | null | undefined },
): Promise<string | null> {
  try {
    const row = await agentOf(db, turn.orgId, turn.agentId);
    if (!row) return PERSONAL_HOST_REFUSAL;
    if (row.scope !== "personal") return null;
    if (!row.owner || !turn.machineId) return PERSONAL_HOST_REFUSAL;
    return (await ownerPrivateComputer(db, turn.orgId, row.owner, turn.machineId)) ? null : PERSONAL_HOST_REFUSAL;
  } catch {
    return PERSONAL_HOST_REFUSAL;
  }
}

/**
 * Why `ctx`'s run may not write on `machineId`, the computer a write or a sync is dispatched to (ADR 0283, sixteenth
 * round): a personal agent writes only on its owner's private computer (a request there holds the run to its owner
 * anyway); any other agent never on one that holds a personal workspace. Checked right before each write.
 */
export async function computerWriteRefusal(
  db: Executor,
  ctx: { orgId: string; agentId: string; runId?: string },
  machineId: string,
): Promise<string | null> {
  try {
    const row = await agentOf(db, ctx.orgId, ctx.agentId);
    if (!row) return COMPUTER_HELD_REFUSAL;
    if (row.scope !== "personal")
      return (await personalWorkspaceOwner(db, ctx.orgId, machineId)) ? PERSONAL_WORKSPACE_REFUSAL : null;
    if (!row.owner || !(await ownerPrivateComputer(db, ctx.orgId, row.owner, machineId))) return PERSONAL_HOST_REFUSAL;
    await recordPersonalWorkspace(db, { orgId: ctx.orgId, machineId, owner: row.owner, agentId: ctx.agentId });
    return null;
  } catch {
    return COMPUTER_HELD_REFUSAL;
  }
}

/** Whether `agentId` is a personal agent, read fresh (unreadable: yes): its requests are logged quietly (`quiet`). */
export async function quietAgent(db: Executor, orgId: string, agentId: string) {
  const row = await agentOf(db, orgId, agentId).catch(() => null);
  return !row || row.scope === "personal";
}

/**
 * A computer that held a personal workspace moved to another workspace (ADR 0283, sixteenth round): its record follows
 * it, so that workspace's agents are kept out of the owner's files too.
 */
export async function carryPersonalWorkspace(
  db: Executor,
  from: { machineId: string },
  to: { orgId: string; machineId: string },
) {
  const rows = rowsOf<{ owner: string }>(
    await db.execute(sql`select distinct owner_user_id as owner from machine_personal_workspaces
      where machine_id = ${from.machineId}::uuid`),
  );
  for (const r of rows) await recordPersonalWorkspace(db, { ...to, owner: r.owner, agentId: "" });
}

/** A self-marking tool read a computer (`SELF_MARKED`): a personal agent's run is held to its owner. False: it can't be. */
export async function markComputerRead(ctx: Pick<ToolContext, "db" | "orgId" | "agentId" | "runId">) {
  if (!ctx.runId) return true;
  const row = await agentOf(ctx.db, ctx.orgId, ctx.agentId).catch(() => null);
  if (!row) return false;
  if (row.scope !== "personal") return true;
  return !!row.owner && (await holdToOwner(ctx.db, ctx.orgId, ctx.runId, row.owner).catch(() => false));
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
      // It marks only what it reads, itself (`markComputerRead`, `selfMarkedDevice`).
      // Nor what reads nothing there before what it does (`NON_READING`, twentieth round): a wait for a device holds
      // nothing to its owner, as `computerBound` sets no audience for it.
      if (SELF_MARKED.has(tool.name) || selfMarkedDevice(tool) || NON_READING.has(tool.name)) return null;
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

/** What a personal agent's run is told when the computer's program would log what it chose. */
export const QUIET_LOG_REFUSAL =
  "The agentes.chat program on that computer is too old to keep what you do out of its own log, which other people read there. Use your owner's own computer, or ask them to update it.";

/**
 * How `agentId`'s request to a host is logged there (ADR 0283 R1, fifteenth round): a personal agent's run leaves the
 * host's own log its op alone (`AgentScope.quiet`), on a runner that knows how (`QUIET_LOG_PROTOCOL`); an older one
 * only on its owner's private computer, the one place only its owner reads that log. `refusal`: it may not go there.
 */
export async function hostLog(
  db: Executor,
  ctx: { orgId: string; agentId: string },
  machineId: string,
  protocol: number | undefined,
): Promise<{ quiet: boolean; refusal?: string }> {
  const row = await agentOf(db, ctx.orgId, ctx.agentId).catch(() => null);
  if (!row) return { quiet: true, refusal: QUIET_LOG_REFUSAL };
  if (row.scope !== "personal") return { quiet: false };
  if ((protocol ?? 0) >= QUIET_LOG_PROTOCOL) return { quiet: true };
  const own = row.owner ? await ownerPrivateComputer(db, ctx.orgId, row.owner, machineId).catch(() => false) : false;
  return own ? { quiet: true } : { quiet: true, refusal: QUIET_LOG_REFUSAL };
}

/**
 * Whether a computer turn dropped mid-way may be taken over again as it was sent (ADR 0283, sixteenth round): the run's
 * agent may still think on that computer (`personalHostRefusal`), and a turn sent with its own profile (anything but
 * `chat`) is not locked there now (`computerPrivacyLocks`). Unreadable: no.
 */
export async function turnStillAllowed(
  db: Executor,
  machineId: string,
  request: { runId: string; permissions?: { mode?: string } | null },
): Promise<boolean> {
  try {
    const [run] = rowsOf<{ org_id: string; agent_id: string }>(
      await db.execute(sql`select org_id, agent_id from agent_runs where id = ${request.runId}::uuid`),
    );
    if (!run) return false;
    const at = { orgId: run.org_id, agentId: run.agent_id, machineId };
    if (await personalHostRefusal(db, at)) return false;
    if ((request.permissions?.mode ?? "work") === "chat") return true;
    return !(await computerPrivacyLocks(db, { id: run.agent_id }, { ...at, runId: request.runId }));
  } catch {
    return false;
  }
}

/** What a personal agent's run is told when a browser command would carry its words to a computer others read. */
export const PERSONAL_ARGS_REFUSAL =
  "That would send your words (a selector, a text, an address) to a computer other people use, as its program's arguments. Do it on your owner's own computer, or without them.";

/**
 * Whether a command carrying words the model chose (a browser's selector, a text or an address to wait for) may go to
 * `machineId` (ADR 0283, seventeenth round): they show there as a program's arguments, so a personal agent's only on its
 * owner's private computer. Null: they may. Any other agent: null.
 */
export async function personalArgsRefusal(db: Executor, ctx: { orgId: string; agentId: string }, machineId: string) {
  const row = await agentOf(db, ctx.orgId, ctx.agentId).catch(() => null);
  if (!row) return PERSONAL_ARGS_REFUSAL;
  if (row.scope !== "personal") return null;
  if (!row.owner) return PERSONAL_ARGS_REFUSAL;
  return (await ownerPrivateComputer(db, ctx.orgId, row.owner, machineId).catch(() => false))
    ? null
    : PERSONAL_ARGS_REFUSAL;
}

/** A request refused at the computer's door as it was about to be sent (`fencedSend`): nothing was sent. */
export class HostRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostRefusal";
  }
}

/**
 * Sends `send`, a request carrying the run's own words as a program's arguments (an app's name, a wait's text, a phone
 * op's filter), inside the widening fence (ADR 0283 R3/R6, nineteenth round): checked under the computer's lock right
 * before this very send (`personalArgsRefusal`), every attempt included (`callWhenBack` sends again once the computer is
 * back), and admitted until it answers. Refused: throws `HostRefusal`, nothing sent.
 */
export async function fencedSend<T>(
  db: import("@agenteschat/db").Database,
  ctx: { orgId: string; agentId: string; runId?: string },
  machineId: string,
  send: () => Promise<T>,
): Promise<T> {
  const done = await fencedHostWrite(db, ctx, machineId, send, {
    check: (tx) => personalArgsRefusal(tx, ctx, machineId),
  });
  if ("refused" in done) throw new HostRefusal(done.refused);
  return done.value;
}
