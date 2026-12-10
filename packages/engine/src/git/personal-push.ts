import { type Executor, rowsOf, sql } from "@agenteschat/db";
import { UUID } from "../authority";
import type { GitTokenClaims } from "./credential";
import type { GitHost, HostAt } from "./hosts/types";

/*
 * A personal agent's push through the git proxy (ADR 0283, fifteenth round). Its credential names the run its turn or
 * call was for (`GitTokenClaims.runId`), so the proxy judges the push for that run, before any ref goes to the host or
 * into the audit:
 * - a credential with no run, or a run that is over or isn't this agent's, pushes nothing (fail closed);
 * - a run that reached nothing private from elsewhere pushes as a workspace agent does;
 * - a reached run pushes only to a repository whose readers are all in its audience: private on its host, and every
 *   account with access a workspace member's own connected account, each of them in the audience. A repository the host
 *   won't describe, a public one, or an account nobody here connected: refused.
 * A computer turn that keeps its shell is held to its owner and reached as it starts (`holdToOwner`), so in practice it
 * pushes only to repositories its owner alone can read.
 */

const LIVE = ["queued", "running", "waiting_input", "waiting_approval"];

export type PersonalPush =
  | { ok: true; runId: string; bound: string[] | null }
  | { ok: false; runId: string | null; code: "no_run" | "run_over" };

/** The run a personal agent's push is judged for, from its credential; refused when there is none to judge. */
export async function personalPushRun(
  db: Executor,
  claims: Pick<GitTokenClaims, "orgId" | "agentId" | "runId">,
): Promise<PersonalPush> {
  const runId = claims.runId && UUID.test(claims.runId) ? claims.runId : null;
  if (!runId) return { ok: false, runId: null, code: "no_run" };
  const [row] = rowsOf<{ agent_id: string; status: string; audience: string[] | null; reached: boolean | string }>(
    await db.execute(sql`select agent_id, status, personal_audience as audience, personal_reached as reached
      from agent_runs where org_id = ${claims.orgId}::uuid and id = ${runId}::uuid`),
  );
  if (!row || row.agent_id !== claims.agentId || !LIVE.includes(row.status))
    return { ok: false, runId, code: "run_over" };
  const reached = row.reached === true || row.reached === "t";
  return { ok: true, runId, bound: reached ? (row.audience ?? []) : null };
}

/**
 * Whether everyone who reads repository `path` on `host` is in `bound`: the host says it is private and names every
 * account with access, and each account is a member's own connection to that host (`connector_connections`) whose
 * member is in `bound`. Anything unknown: no.
 */
export async function repoReadersFit(
  db: Executor,
  orgId: string,
  host: Pick<GitHost, "id" | "readers">,
  at: HostAt,
  token: string,
  path: string,
  bound: readonly string[],
): Promise<boolean> {
  if (!host.readers || bound.length === 0) return false;
  const readers = await host.readers(at, token, path).catch(() => null);
  // Public, or a list that names nobody (the host keeps someone from us): no.
  if (!readers?.private || readers.accounts.length === 0) return false;
  const ids = readers.accounts.map((a) => a.id);
  const logins = readers.accounts.map((a) => a.login.toLowerCase());
  const rows = rowsOf<{ person: string; account_id: string | null; login: string | null }>(
    await db.execute(sql`select owner_user_id as person, account_id, lower(account_label) as login
      from connector_connections
      where org_id = ${orgId}::uuid and connector = ${host.id} and owner_user_id is not null and revoked_at is null
        and (account_id = any(${`{${ids.join(",")}}`}::text[])
          or lower(account_label) = any(${`{${logins.map((l) => `"${l.replace(/"/g, "")}"`).join(",")}}`}::text[]))`),
  );
  const allowed = new Set(bound);
  return readers.accounts.every((a) => {
    const people = rows.filter((r) => (r.account_id ? r.account_id === a.id : r.login === a.login.toLowerCase()));
    return people.length > 0 && people.every((r) => allowed.has(r.person));
  });
}
