import type { BrainTurnRequest } from "@agenteschat/adapters";
import type { Database } from "@agenteschat/db";
import { getAgentCached } from "./agents";
import type { BrainTurn } from "./brains/types";
import { codeSessionTurnPermissions } from "./code-session-write";
import { agentBranchNamespace } from "./git/repos";
import { missionTurnPermissions } from "./mission-worktree";
import { RIGHT_HAND_TURN, turnLock } from "./right-hand";
import { approvalsLevelOf, asksOf } from "./tools/run-policy";

/**
 * A computer turn's permission profile (ADR 0053 §3), the same for every computer brain, read before each turn starts
 * or resumes (the runner starts a new process when it changes): a locked turn (`turnLock`: the right hand, an app's
 * run, Run code or Commands off, a held run) gets our tools alone; a mission run keeps its own (plan before Start and
 * while a write item is live, work otherwise; ADR 0044); a turn in a code session's worktree only reads (plan) while
 * another turn or task of the session changes its files (ADR 0215 §15, one writer at a time); every other run works,
 * whoever woke it (ADR 0109: one permission model, the agent's own). Its own branches are agentes/<handle>/… (what the
 * git proxy accepts). It carries how much the agent asks when that isn't the default (ADR 0173); a mission's turn
 * follows the mission's own setting.
 */
export function computerTurnPermissions(db: Database) {
  return async (turn: BrainTurn): Promise<BrainTurnRequest["permissions"]> => {
    const agent = await getAgentCached(db, turn.orgId, turn.agentId);
    const lock = await turnLock(db, agent, { ...turn, machineId: turn.session?.machineId, computer: true });
    const asks = () => approvalsLevelOf(db, turn.orgId, turn.agentId).then(asksOf);
    const branchPrefix = `agentes/${agent ? agentBranchNamespace(agent) : "agent"}/`;
    // A turn in a code session's worktree only reads while another turn or task of the session holds its write
    // (ADR 0215 §15): one indexed read, for those turns alone.
    const placed = turn.session?.codeSession === true;
    const reads = placed && (await codeSessionTurnPermissions(db, turn)) === "plan";
    // "Files only" keeps Claude Code's file tools (its `--tools` allowlist); a CLI that can't be held to its files
    // gets the locked turn, with our file tools (ADR 0252 addendum 2026-12-03). So does its turn that only reads in a
    // code session: Claude Code's `files` turn edits by itself and its `plan` turn has a shell with the agent's
    // secrets, which "Files only" never gives, while our file tools refuse that turn's writes (ADR 0215 §15).
    if (lock === "files" && agent?.brain === "claude_code" && !reads) return { mode: "files", ...(await asks()) };
    // The team's right hand on a plan, a run outside text feeds (an app's message or a plain webhook's calls), an agent whose Run code or computer's Commands
    // switch is off, and a held run (ADR 0283 §13): our tools and nothing else (ADR 0137 §4, ADR 0252 and its addendum).
    if (lock) return RIGHT_HAND_TURN;
    if (reads) return { mode: "plan", branchPrefix, ...(await asks()) };
    // A code session's conversation is never a mission's: its turns don't look for one.
    const mission = placed ? null : await missionTurnPermissions(db, turn);
    return mission ?? { mode: "work", branchPrefix, ...(await asks()) };
  };
}
