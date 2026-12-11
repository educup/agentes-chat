import type { Database } from "@agenteschat/db";
import { admitPersonalHost } from "../personal-agents/computer";
import type { Brain } from "./types";

/**
 * A computer brain that sends a personal agent's turn only to its owner's private computer (ADR 0283, sixteenth round):
 * every mode writes the turn's system text, conversation and prompt there (the CLI's system file, its transcript), so
 * the host is a destination like any other. A turn to any other computer ends before anything is sent, with a typed
 * error; its warm start (which carries no words) is left out too.
 */
export function guardPersonalHost(db: Database, brain: Brain): Brain {
  // Checked and recorded under the computer's lock (seventeenth round): a turn in any mode keeps its transcript there.
  const refusal = (turn: Parameters<Brain["run"]>[0]) =>
    admitPersonalHost(db, { orgId: turn.orgId, agentId: turn.agentId, machineId: turn.session?.machineId });
  return {
    ...brain,
    async *run(turn, io) {
      const refused = await refusal(turn);
      if (refused) {
        yield { type: "error", code: "personal_host", message: refused, retryable: false };
        return;
      }
      yield* brain.run(turn, io);
    },
    ...(brain.warm
      ? {
          async warm(turn) {
            if (await refusal(turn)) return false;
            return brain.warm?.(turn);
          },
        }
      : {}),
  };
}
export { turnStillAllowed } from "../personal-agents/computer";
