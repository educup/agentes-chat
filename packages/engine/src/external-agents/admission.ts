import { type Database, type Executor, eq, schema, sql } from "@agenteschat/db";
import { STANDING_COLUMNS, standingRefusal, workRefusal } from "../standing";

const { agents, organizations } = schema;

export class WakeDispatchRefused extends Error {
  constructor(readonly reason: "held" | "changed" | "revoked" | "parked") {
    super(reason);
  }
}

/** Keep the connected request from waiting on a contended row or workspace membership lock. */
export const limitWakeLockWait = (tx: Executor) => tx.execute(sql`set local lock_timeout = '2s'`);

/** Order a failed connection attempt's status write with the same standing changes as dispatch. */
export async function recordUnsentWakeFailure(
  db: Database,
  orgId: string,
  agentId: string,
  record: (tx: Executor) => Promise<unknown>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await limitWakeLockWait(tx);
    await lockWakeAgent(tx, orgId, agentId);
    if (await standingRefusal(tx, orgId, agentId, { fresh: true })) return false;
    await record(tx);
    return true;
  });
}

/** Lock in workspace/agent order. Standing changes update these same rows. */
export async function lockWakeAgent(tx: Executor, orgId: string, agentId: string) {
  await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).for("share");
  await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("share");
}

export const WAKE_AGENT_COLUMNS = {
  standing: STANDING_COLUMNS,
  heldAt: agents.operatorHoldAt,
  external: agents.external,
  archivedAt: agents.archivedAt,
  deletedAt: agents.deletedAt,
};

export function wakeAgentRefusal(row: {
  standing: Parameters<typeof workRefusal>[0];
  heldAt: Date | null;
  external: boolean;
  archivedAt: Date | null;
  deletedAt: Date | null;
}) {
  if (row.heldAt || workRefusal(row.standing)) return "held";
  if (!row.external || row.archivedAt || row.deletedAt) return "changed";
  return null;
}
