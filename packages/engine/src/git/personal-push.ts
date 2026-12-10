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

/**
 * The runs a personal agent's push is judged for (ADR 0283, sixteenth round): its credential's run, which must be this
 * agent's and still going on, and every other run of the agent still going on that works on this computer (a run tool
 * token there): the credential on the computer is the agent's, whichever turn last refreshed it, so the push holds the
 * strictest of them. `bound`: the audiences of those that reached something, intersected; null when none did.
 */
export async function personalPushRun(
  db: Executor,
  claims: Pick<GitTokenClaims, "orgId" | "agentId" | "runId"> & { machineId: string },
): Promise<PersonalPush> {
  const runId = claims.runId && UUID.test(claims.runId) ? claims.runId : null;
  if (!runId) return { ok: false, runId: null, code: "no_run" };
  const rows = rowsOf<{ id: string; audience: string[] | null; reached: boolean | string }>(
    await db.execute(sql`select r.id, r.personal_audience as audience, r.personal_reached as reached
      from agent_runs r where r.org_id = ${claims.orgId}::uuid and r.agent_id = ${claims.agentId}::uuid
        and r.status::text = any(${`{${LIVE.join(",")}}`}::text[])
        and (r.id = ${runId}::uuid or exists (select 1 from run_tool_tokens t where t.run_id = r.id
          and t.machine_id = ${claims.machineId}::uuid and t.revoked_at is null))`),
  );
  if (!rows.some((r) => r.id === runId)) return { ok: false, runId, code: "run_over" };
  let bound: string[] | null = null;
  for (const r of rows) {
    if (!(r.reached === true || r.reached === "t")) continue;
    const audience = r.audience ?? [];
    bound = bound ? bound.filter((id) => audience.includes(id)) : [...audience];
  }
  return { ok: true, runId, bound };
}

/** What the push needs to ask the repository owner's own account (seventeenth round): its token, by their connection. */
export type OwnerToken = (connectionId: string) => Promise<string | null>;

/**
 * Everyone of the workspace who reads repository `path` on `host`, as the host proves it (ADR 0283, sixteenth and
 * seventeenth rounds), or null when it can't be proven: private; no fork network either way (a fork keeps its own
 * readers); owned by a person; no deploy key, or the host wouldn't say; a list that names somebody; every account, the
 * owner's included, a member's own connection matched by the host's immutable id alone; and, asked with the owner's own
 * connected account, no app the owner installed other than ours reaches the repository (an app with its contents reads
 * every commit pushed there). The owner's account not connected here, or a question unanswered: null.
 */
export async function repoReaders(
  db: Executor,
  orgId: string,
  host: Pick<GitHost, "id" | "readers" | "installations">,
  at: HostAt,
  token: string,
  path: string,
  options: { ownerToken: OwnerToken; ownApp: string | null },
): Promise<string[] | null> {
  if (!host.readers || !host.installations) return null;
  const readers = await host.readers(at, token, path).catch(() => null);
  if (
    !readers?.private ||
    readers.fork ||
    readers.forks !== 0 ||
    readers.ownerKind !== "User" ||
    readers.deployKeys !== 0 ||
    readers.accounts.length === 0
  )
    return null;
  const ids = [...new Set([readers.ownerId, ...readers.accounts.map((a) => a.id)])];
  const rows = rowsOf<{ person: string; account_id: string; connection: string }>(
    await db.execute(sql`select owner_user_id as person, account_id, id as connection from connector_connections
      where org_id = ${orgId}::uuid and connector = ${host.id} and owner_user_id is not null and revoked_at is null
        and account_id = any(${`{${ids.join(",")}}`}::text[])`),
  );
  if (!ids.every((id) => rows.some((r) => r.account_id === id))) return null;
  // The owner's own account says which apps they installed reach the repository: any but ours, no.
  const owner = rows.find((r) => r.account_id === readers.ownerId);
  const ownerToken = owner ? await options.ownerToken(owner.connection).catch(() => null) : null;
  if (!ownerToken) return null;
  const apps = await host.installations(at, ownerToken, path).catch(() => null);
  if (!apps || apps.some((app) => app !== options.ownApp)) return null;
  return [...new Set(rows.map((r) => r.person))];
}
