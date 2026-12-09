import { type Executor, eq, schema } from "@agenteschat/db";
import { STANDING_COLUMNS, workRefusal } from "../standing";

const { agents, organizations } = schema;

export class WakeDispatchRefused extends Error {
  constructor(readonly reason: "held" | "changed" | "revoked") {
    super(reason);
  }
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
