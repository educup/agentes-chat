import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { UUID } from "../authority";
import type { GitTokenClaims } from "./credential";

/*
 * A personal agent's push through the git proxy (ADR 0283, fifteenth to eighteenth rounds). Its credential names the run
 * its turn or call was for (`GitTokenClaims.runId`), so the proxy judges the push for that run, before any ref goes to
 * the host or into the audit:
 * - a credential with no run, or a run that is over or isn't this agent's, pushes nothing (fail closed);
 * - a run that reached something private from elsewhere pushes nothing, on any host (eighteenth round): no host can
 *   prove who reads a repository (apps installed by others, webhooks that get every push's metadata, forks), so no
 *   audience can be checked against it;
 * - a run that reached nothing pushes as a workspace agent does, the decision read under a lock on its runs in the
 *   transaction that forwards the pack (R6), so none of them becomes reached in between.
 * A computer turn that keeps its shell is held to its owner and reached as it starts (`holdToOwner`): its pushes are
 * refused.
 */
const LIVE = ["queued", "running", "waiting_input", "waiting_approval"];

export type PersonalPush =
  | { ok: true; runId: string }
  | { ok: false; runId: string | null; code: "no_run" | "run_over" | "reached" };

/**
 * The runs a personal agent's push is judged for (ADR 0283, sixteenth and eighteenth rounds): its credential's run, which
 * must be this agent's and still going on, and every other run of the agent still going on that works on this computer
 * (a run tool token there): the credential on the computer is the agent's, whichever turn last refreshed it. Any of them
 * reached: refused. `lock`: read `for share`, in the caller's transaction, so none of them is narrowed or reached until
 * it ends (`run_absorb` updates the row).
 */
export async function personalPushRun(
  db: Executor,
  claims: Pick<GitTokenClaims, "orgId" | "agentId" | "runId"> & { machineId: string; lock?: boolean },
): Promise<PersonalPush> {
  const runId = claims.runId && UUID.test(claims.runId) ? claims.runId : null;
  if (!runId) return { ok: false, runId: null, code: "no_run" };
  const rows = rowsOf<{ id: string; reached: boolean | string }>(
    await db.execute(sql`select r.id, r.personal_reached as reached
      from agent_runs r where r.org_id = ${claims.orgId}::uuid and r.agent_id = ${claims.agentId}::uuid
        and r.status::text = any(${`{${LIVE.join(",")}}`}::text[])
        and (r.id = ${runId}::uuid or exists (select 1 from run_tool_tokens t where t.run_id = r.id
          and t.machine_id = ${claims.machineId}::uuid and t.revoked_at is null))
      ${claims.lock ? sql`for share of r` : sql``}`),
  );
  if (!rows.some((r) => r.id === runId)) return { ok: false, runId, code: "run_over" };
  if (rows.some((r) => r.reached === true || r.reached === "t")) return { ok: false, runId, code: "reached" };
  return { ok: true, runId };
}
