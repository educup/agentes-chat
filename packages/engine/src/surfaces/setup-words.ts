import type { PubSub } from "@agenteschat/adapters";
import { and, desc, eq, gt, isNotNull, isNull, schema } from "@agenteschat/db";
import { describeAction, UNDO_WINDOW_MS } from "../agent-actions";
import type { ReplyRef } from "../messages";
import { isRightHand } from "../right-hand";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import type { ActionServices } from "../workspace-actions";
import { SURFACE_UNDO_TOOL, surfaceOn } from "./config";
import { surfaceOfRun } from "./deliveries";

/**
 * Setting things up by words on the outside chat (ADR 0187): a new agent or team, invitations, a skill, people's
 * roles. Their cards can't be shown there, so on the surface's own turn, when the person asked in their own words,
 * each tool makes it at once as that person, through the same function the card's button calls and under that
 * person's rights, with a receipt whose Undo the person reaches by replying "undo" (`undo_last_change`).
 */

const { agentActions, messages } = schema;

/** `meta` of a card a surface turn posts only as the record of what it made at once: the reply already says it. */
export const DONE_ON_SURFACE = { doneOnSurface: true } as const;

/** The surface's own turn (never an agent it asked or told): the person it is for and the surface's name. */
export async function surfaceSetup(ctx: ToolContext): Promise<{ person: string; name: string } | null> {
  const surface = surfaceOn();
  if (!surface || !ctx.runId) return null;
  const turn = await surfaceOfRun(ctx.db, ctx.orgId, ctx.runId);
  return turn ? { person: turn.userId, name: surface.name } : null;
}

/** Nothing done: the person didn't ask for it in their own words. */
export const notSaidOnSurface = (surface: string, what: string): ToolOutput => ({
  content: `Nothing was done: on ${surface} ${what} is made at once only when the person asks for it in their own words. Ask them in one line whether to go ahead, and call this again once they say yes.`,
  isError: true,
});

/**
 * What the tool adds when the check of the person's words waits on the plan this very turn holds (`askedFor` "busy"):
 * asking them again would wait on it again, so the card goes as in the app and reaches them as a link.
 */
export const waitsInApp = (surface: string) =>
  ` On ${surface} the card reaches them as a link that opens the agentes.chat app: say it waits there for them.`;

/** Read when called: this module and the receipts' own import each other. */
const undoMinutes = () => UNDO_WINDOW_MS / 60_000;

/** How the model ends after a change made at once on the surface. */
export const undoOnSurface = () =>
  `Tell them in one line what was done, and that replying "undo" within ${undoMinutes()} minutes takes it back.`;

/**
 * Undoes, as the person, the newest change of this agent in this conversation that they asked for and may still
 * undo: of the message they quoted when they quoted one of its messages. Every open receipt of that message at once,
 * as "Desfazer tudo" does in the app.
 */
async function undoLast(deps: SurfaceUndoDeps, ctx: ToolContext): Promise<ToolOutput> {
  const turn = surfaceOn() && ctx.runId ? await surfaceOfRun(ctx.db, ctx.orgId, ctx.runId) : null;
  if (!turn)
    return {
      content: "Nobody reads this conversation on an outside chat right now: in the app, Undo is under your reply.",
      isError: true,
    };
  const now = new Date();
  const [said] = await ctx.db
    .select({ meta: messages.meta })
    .from(messages)
    .where(and(eq(messages.orgId, ctx.orgId), eq(messages.id, turn.messageId)));
  const quoted = (said?.meta.replyTo as ReplyRef | undefined)?.messageId;
  const [open] = await ctx.db
    .select({ messageId: agentActions.messageId })
    .from(agentActions)
    .where(
      and(
        eq(agentActions.orgId, ctx.orgId),
        eq(agentActions.channelId, ctx.channelId),
        eq(agentActions.agentId, ctx.agentId),
        eq(agentActions.requestedByUserId, turn.userId),
        isNotNull(agentActions.messageId),
        isNull(agentActions.undoneAt),
        gt(agentActions.undoableUntil, now),
        quoted ? eq(agentActions.messageId, quoted) : undefined,
      ),
    )
    .orderBy(desc(agentActions.createdAt))
    .limit(1);
  if (!open?.messageId)
    return {
      content: `Nothing is left to undo: Undo lasts ${undoMinutes()} minutes after a change, once. Say so in one line, and offer to change it back if they want.`,
    };
  try {
    // Loaded here: agent-undo reaches setup-tools and team-proposals, which import this module.
    const { undoMessageActions } = await import("../agent-undo");
    const result = await undoMessageActions(
      { db: ctx.db, pubsub: deps.pubsub, services: deps.services },
      turn.userId,
      ctx.orgId,
      open.messageId,
    );
    const undone = result.actions.filter(
      (a) => a.undoneByUserId === turn.userId && a.undoneAt && Date.parse(a.undoneAt) >= now.getTime(),
    );
    const failed = result.failed.map((f) => f.message);
    return {
      content: `${undone.length ? `Undone: ${undone.map(describeAction).join("; ")}.` : "Nothing was undone."}${failed.length ? ` Not undone: ${failed.join("; ")}.` : ""} Tell them in one line.`,
      ...(undone.length ? {} : { isError: true }),
    };
  } catch (error) {
    return { content: `Not undone: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}

/** `undo_last_change`, the right hand's alone and only where a surface is on. */
interface SurfaceUndoDeps {
  pubsub?: PubSub;
  /** What a catalog action's Undo needs beyond the database, as the app's Undo route passes it. */
  services?: ActionServices;
}

export function createSurfaceUndoToolSource(deps: SurfaceUndoDeps = {}): ToolSource {
  const tool: ToolDefinition = {
    name: SURFACE_UNDO_TOOL,
    description: `Undo what you just did at once for the person reading you on an outside chat (a new agent or team, invitations, a skill, roles, a setting, a task, a routine), when they say undo in any language or answer your message with it. Everything that message did is undone, within ${undoMinutes()} minutes of it. Only for a conversation they read on the outside chat: in the app, Undo is under your reply.`,
    scope: "",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    describe: () => ({ title: "Undo the last change" }),
    execute: (_input, ctx) => undoLast(deps, ctx),
  };
  return {
    name: "surface-undo",
    async tools(ctx) {
      if (!ctx.runId || !surfaceOn()) return [];
      const [agent] = await ctx.db
        .select({ builtin: schema.agents.builtin })
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, ctx.orgId), eq(schema.agents.id, ctx.agentId)));
      return isRightHand(agent) ? [tool] : [];
    },
  };
}
