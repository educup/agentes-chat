import { BROWSER_PICTURE, BROWSER_PICTURE_PROTOCOL } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, gte, inArray, schema, sql } from "@agenteschat/db";
import { getAgentCached } from "../agents";
import { CONFIDENTIAL_KEEP_DAYS } from "../confidential";
import type { MachineCaller } from "../machine-hub";
import { isRightHand } from "../right-hand";
import { toolAllowScope } from "../tools/scopes";
import { agentUsesScreen, openHandoffOn } from "./handoff";
import { agentBrowserStatus } from "./status";
import { BROWSER_SCOPE } from "./types";

const { agentPictures, agentRuns, agentScopes, agents, confidentialThreads } = schema;

/**
 * The last picture of an agent's browser (ADR 0040 §22), what its computer's card and its opening dialog show when
 * nothing is live. It is taken at the end of a turn that used the browser and as the last person watching leaves, on
 * a computer already online with the browser already open: nothing is ever woken or started for it. The runner keeps
 * none of a page that shows a secret's field.
 */

/** The computer each run going on here used its agent's own browser on (`picturesBrowserRun`). */
// ponytail: this process's runs only; a tool call answered by another replica leaves the picture as it was.
const browserRuns = new Map<string, { orgId: string; agentId: string; machineId: string }>();

export const noteBrowserRun = (runId: string, at: { orgId: string; agentId: string; machineId: string }) =>
  void browserRuns.set(runId, at);

/** A run's turn ended: where it used its agent's browser, once. */
export function takeBrowserRun(runId: string) {
  const at = browserRuns.get(runId);
  browserRuns.delete(runId);
  return at ?? null;
}

/**
 * Whether the agent answered in a confidential thread (ADR 0190) within the days what was read there is kept: its
 * browser may still show it, whichever turn or viewer ends now.
 */
async function workedConfidentially(db: Executor, orgId: string, agentId: string) {
  const [row] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.agentId, agentId),
        gte(agentRuns.createdAt, new Date(Date.now() - CONFIDENTIAL_KEEP_DAYS * 86_400_000)),
        inArray(
          agentRuns.threadRootId,
          db
            .select({ id: confidentialThreads.rootMessageId })
            .from(confidentialThreads)
            .where(eq(confidentialThreads.orgId, orgId)),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Takes the agent's picture and keeps it in place of the last one, when its browser may be kept now; true when it did.
 * Never the right hand's: its browser is each person's own (ADR 0175).
 */
export async function keepAgentPicture(
  db: Database,
  hub: MachineCaller,
  at: { orgId: string; agentId: string; machineId: string },
): Promise<boolean> {
  const { orgId, agentId, machineId } = at;
  const agent = await getAgentCached(db, orgId, agentId);
  // A mission's computer isn't the agent's: its card shows its own.
  if (!agent || isRightHand(agent) || agent.machineId !== machineId) return false;
  const status = await agentBrowserStatus(db, hub, orgId, agentId);
  if (!status.available || !status.online || status.protocol < BROWSER_PICTURE_PROTOCOL) return false;
  const mayKeep = async () =>
    (await agentUsesScreen(db, orgId, agentId)) &&
    !(await openHandoffOn(db, orgId, agentId, "browser")) &&
    !(await workedConfidentially(db, orgId, agentId));
  if (!(await mayKeep())) return false;
  const { picture } = await hub.call<"browser.picture">(
    machineId,
    {
      op: "browser.picture",
      agent: { id: agentId, handle: agent.handle, ...(agent.name ? { name: agent.name } : {}) },
      ...(agent.browserAllowedDomains ? { allowedDomains: agent.browserAllowedDomains } : {}),
    },
    { timeoutMs: 30_000 },
  );
  // A computer's word isn't trusted for its size; and what changed meanwhile (a person took control) counts.
  if (!picture?.data || Buffer.byteLength(picture.data, "base64") > BROWSER_PICTURE.maxBytes) return false;
  if (!(await mayKeep())) return false;
  const row = {
    machineId,
    data: picture.data,
    width: picture.width,
    height: picture.height,
    capturedAt: new Date(),
  };
  await db
    .insert(agentPictures)
    .values({ agentId, orgId, ...row })
    .onConflictDoUpdate({ target: agentPictures.agentId, set: row });
  return true;
}

/** The agent is still one whose picture shows: not archived or deleted, and on the computer it was taken on. */
const stands = sql`exists (select 1 from ${agents} a where a.id = ${agentPictures.agentId}
  and a.machine_id = ${agentPictures.machineId} and a.archived_at is null and a.deleted_at is null)`;

/** The agent's last picture, for a caller who checked that the person may watch its browser; null when none stands. */
export async function agentPicture(db: Database, orgId: string, agentId: string) {
  const [row] = await db
    .select()
    .from(agentPictures)
    .where(and(eq(agentPictures.agentId, agentId), eq(agentPictures.orgId, orgId), stands));
  if (!row || !(await agentUsesScreen(db, orgId, agentId))) return null;
  return { data: row.data, width: row.width, height: row.height, capturedAt: row.capturedAt.toISOString() };
}

/**
 * Deletes the pictures `agentPicture` no longer shows (worker): the agent archived, deleted, moved to another computer
 * or without one, or its browser taken away.
 */
export async function pruneAgentPictures(db: Database): Promise<number> {
  const granted = sql`exists (select 1 from ${agentScopes} s where s.agent_id = ${agentPictures.agentId}
    and s.connection_id is null and s.scope in (${BROWSER_SCOPE}, ${toolAllowScope("browser_open")}))`;
  const gone = await db
    .delete(agentPictures)
    .where(sql`not (${stands} and ${granted})`)
    .returning({ agentId: agentPictures.agentId });
  return gone.length;
}
