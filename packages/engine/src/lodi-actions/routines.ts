import { createMemoryPubSub } from "@agenteschat/adapters";
import { and, eq, isNull, schema } from "@agenteschat/db";
import { ConflictError, NotFoundError } from "../errors";
import { newRoutineHookAddress, removeRoutineHookSecret, sendRoutineHookTest } from "../routine-hooks";
import {
  continueRoutineUsagePause,
  deleteRoutine,
  duplicateRoutine,
  managedWebhookRoutine,
  stopRoutineRun,
  takeOverRoutine,
} from "../routines";
import type { ToolContext } from "../tools/types";
import type { ActionDeps, WorkspaceAction } from "../workspace-actions";
import { idRef, obj, serviceOf, str, words } from "./shared";

const { routines } = schema;

const ROUTINE = idRef("Its id, from list_routines.");

async function routineOf(ctx: Pick<ToolContext, "db" | "orgId">, id: string) {
  const [row] = await ctx.db
    .select({ id: routines.id, name: routines.name })
    .from(routines)
    .where(and(eq(routines.orgId, ctx.orgId), eq(routines.id, id), isNull(routines.deletedAt)));
  return row ?? `No routine ${id}: list_routines gives their ids.`;
}

const routineDeps = (deps: ActionDeps) => ({
  ...deps.services?.routines,
  db: deps.db,
  pubsub: deps.pubsub ?? createMemoryPubSub(),
});

type RunOp = "duplicate" | "stop" | "continue" | "take_over";
const RUN_OPS: readonly RunOp[] = ["duplicate", "stop", "continue", "take_over"];

const routineRunAction: WorkspaceAction = {
  id: "routine_run",
  does: "On a routine (any agent's the person may manage): duplicate it (the copy starts paused), stop its run in progress, continue a run paused near its plan's or budget's limit, or take it over (it then reports for the person, after the same checks as creating it). Pausing, editing, running and deleting are update_routine, run_routine_now and delete_routine.",
  input: {
    type: "object",
    properties: {
      routine: ROUTINE,
      op: { enum: [...RUN_OPS] },
      name: { type: "string", minLength: 1, maxLength: 120, description: "The copy's name (duplicate)." },
    },
    required: ["routine", "op"],
    additionalProperties: false,
  },
  mode: "now",
  // Nothing hands it back: a card.
  cardOps: ["take_over"],
  standing: true,
  needs: "manage_routines",
  async resolve(ctx, _person, input) {
    const routine = await routineOf(ctx, str(input.routine));
    if (typeof routine === "string") return routine;
    const op = RUN_OPS.find((o) => o === input.op) ?? "stop";
    return {
      input: { routineId: routine.id, op, ...(str(input.name) ? { name: str(input.name) } : {}) },
      words: words({ name: routine.name, variant: op }),
    };
  },
  async run(deps, actorId, orgId, input) {
    const id = str(input.routineId);
    const op = RUN_OPS.find((o) => o === input.op) ?? "stop";
    const [row] = await deps.db.select({ name: routines.name }).from(routines).where(eq(routines.id, id));
    const target = { type: "routine" as const, id, title: row?.name ?? "" };
    const said = words({ name: row?.name ?? "", variant: op });
    if (op === "duplicate") {
      const copy = await duplicateRoutine(
        routineDeps(deps),
        actorId,
        orgId,
        id,
        str(input.name) ? { name: str(input.name) } : {},
      );
      return {
        target: { type: "routine", id: copy.id, title: copy.name },
        words: words({ name: copy.name, variant: op }),
      };
    }
    if (op === "stop") {
      const { stopped } = await stopRoutineRun(deps, actorId, orgId, id);
      if (stopped === 0) throw new ConflictError(`${row?.name ?? "It"} has no run in progress`);
      return { target, words: said, final: true };
    }
    if (op === "continue") {
      const { continued } = await continueRoutineUsagePause(deps, actorId, orgId, id);
      if (!continued) throw new ConflictError(`${row?.name ?? "It"} has no run paused near a limit`);
      return { target, words: said, final: true };
    }
    await takeOverRoutine(routineDeps(deps), actorId, orgId, id);
    return { target, words: said, final: true };
  },
  // Only a copy is undone: deleted (its history stays), never made again.
  async revert(deps, actorId, a, direction) {
    if (obj(a.params).variant !== "duplicate" || direction === "redo")
      throw new ConflictError("Ask for it again instead", "action.not_undoable");
    const [row] = await deps.db
      .select({ deletedAt: routines.deletedAt })
      .from(routines)
      .where(eq(routines.id, a.targetId));
    if (!row || row.deletedAt) throw new NotFoundError("The routine is gone", "action.target_gone");
    await deleteRoutine(routineDeps(deps), actorId, a.orgId, a.targetId);
    return undefined;
  },
};

type HookOp = "new_address" | "signature_off" | "test";
const HOOK_OPS: readonly HookOp[] = ["new_address", "signature_off", "test"];

const routineWebhookAction: WorkspaceAction = {
  id: "routine_webhook",
  does: "On a webhook routine: give it a new address (the old one stops at once; the new one is copied from the routine's page, never written in the chat), stop asking calls for a signature, or send it a test call. Turning signatures on stays in the app: its secret is shown once there.",
  input: {
    type: "object",
    properties: { routine: ROUTINE, op: { enum: [...HOOK_OPS] } },
    required: ["routine", "op"],
    additionalProperties: false,
  },
  mode: "now",
  cardOps: ["new_address", "signature_off"],
  standing: true,
  needs: "manage_routines",
  async resolve(ctx, _person, input) {
    const routine = await routineOf(ctx, str(input.routine));
    if (typeof routine === "string") return routine;
    const op = HOOK_OPS.find((o) => o === input.op) ?? "test";
    return { input: { routineId: routine.id, op }, words: words({ name: routine.name, variant: op }) };
  },
  async run(deps, actorId, orgId, input) {
    const op = HOOK_OPS.find((o) => o === input.op) ?? "test";
    const routine = await managedWebhookRoutine(deps.db, actorId, orgId, str(input.routineId));
    const hooks = { ...serviceOf(deps, "hooks"), db: deps.db, pubsub: deps.pubsub };
    if (op === "new_address") await newRoutineHookAddress(hooks, actorId, routine);
    else if (op === "signature_off") await removeRoutineHookSecret(hooks, actorId, routine);
    else await sendRoutineHookTest(hooks, routine);
    return {
      target: { type: "routine", id: routine.id, title: routine.name },
      words: words({ name: routine.name, variant: op }),
      final: true,
    };
  },
};

export const ROUTINE_ACTIONS: readonly WorkspaceAction[] = [routineRunAction, routineWebhookAction];
