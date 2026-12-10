import type { PubSub } from "@agenteschat/adapters";
import type { Executor } from "@agenteschat/db";
import { type ConsultationOrigin, mergeOrigins } from "./consultation-origins";
import { createAgentRuns, type RunTrigger } from "./dispatch";
import { publishChannelEvent, publishMessageCreated } from "./events";
import { insertMessage, type Message, messageView } from "./messages";
import { type Notice, SELF_REPORT_NOTICES } from "./notices";
import { type AgentRun, replyThreadOf } from "./runs";

export interface DeliverNoticeInput {
  orgId: string;
  agentId: string;
  channelId: string;
  /** The thread it belongs to (null for a flat DM or the channel's timeline). */
  threadId: string | null;
  /** Hop of the notice (the run it wakes answers at hop + 1). */
  hop: number;
  /** The stretch it belongs to (ADR 0089): the run's it is for, or null for a root (a routine's report). */
  stretchId: string | null;
  notice: Notice;
  /** Shown to people (a compact card); the agent reads `notice.text`. Defaults to the text. */
  body?: string;
  /** `false`: write the notice only (the run that waits on it reads it some other way). */
  wake?: boolean;
  trigger?: RunTrigger;
  /** It relays what a run read outside (`meta.readOutside`, ADR 0117). */
  readOutside?: boolean;
  /** The run it is for or about: a notice of a confidential thread's run is that thread's (ADR 0190). */
  forRunId?: string;
  /** The run the agent goes on from, the notice coming back where it answered: its run answers there (`placeAfter`). */
  after?: Pick<AgentRun, "threadRootId" | "replyInThread">;
  /**
   * The audience the words it carries are held to (a relayed personal agent's answer, ADR 0283 §13): checked where it
   * lands (`gateMessage`) and kept by every run it starts.
   */
  audience?: readonly string[] | null;
  /**
   * The conversations the words it carries may come from (another agent's answer: what its run absorbed, ADR 0283
   * §13): stored with it (`meta.noticeOrigins`), kept by every run that reads it, and read by an external agent only while it
   * may read them all.
   */
  origins?: readonly ConsultationOrigin[] | null;
}

/**
 * The one way an event reaches an agent's conversation: a notice message
 * (agent-authored, `meta.notice`) plus a run, in the caller's transaction.
 * Like a person's message, it joins the agent's active run in that
 * conversation (read at its next step) or starts one; nothing is ever
 * delivered to a run that already ended. A self-report (`SELF_REPORT_NOTICES`)
 * never starts one. Publish with `publishDelivery`
 * after the commit.
 */
export async function deliverNotice(
  tx: Executor,
  input: DeliverNoticeInput,
): Promise<{ message: Message; runs: AgentRun[] }> {
  const message = await insertMessage(tx, {
    orgId: input.orgId,
    channelId: input.channelId,
    threadId: input.threadId ?? undefined,
    author: {
      type: "agent",
      agentId: input.agentId,
      runId: null,
      hop: input.hop,
      stretchId: input.stretchId,
      ...(input.forRunId ? { forRunId: input.forRunId } : {}),
    },
    body: input.body ?? input.notice.text,
    meta: {
      notice: input.notice,
      ...(input.readOutside ? { readOutside: true } : {}),
      ...(input.origins?.length ? { noticeOrigins: mergeOrigins(input.origins) } : {}),
    },
    ...(input.audience ? { audience: input.audience } : {}),
  });
  const wake = input.wake !== false && !SELF_REPORT_NOTICES.includes(input.notice.kind);
  // What came of work handed off, and work ended in a channel it is responsible for, join its turn open in a
  // channel's main timeline too (`joinChannelRun`): two reports at once wake one turn, not two acting on the same
  // results side by side (ADR 0095). Who is behind each still decides (`mayJoin`). Other notices keep a turn of their
  // own there: a routine's report works within that routine's brief.
  const joinChannelRun = input.notice.kind === "consult_reply" || input.notice.kind === "channel_work";
  const runs = wake
    ? await createAgentRuns(tx, message, [input.agentId], input.trigger ?? "mention", {
        ...(input.after ? { after: input.after } : {}),
        ...(joinChannelRun ? { joinChannelRun } : {}),
      })
    : [];
  // A run it starts or joins keeps the audience its words are held to and their sources (`startOrJoinRun`, ADR 0283
  // §13).
  return { message, runs };
}

/** After the commit: the notice shows up and the agent's working indicator starts. */
export async function publishDelivery(
  pubsub: PubSub | undefined,
  delivered: { message: Message; runs: AgentRun[]; added?: true },
) {
  if (!pubsub) return;
  // A routine's post grown in place (`deliverRoutineReport`): redrawn where it is, never a new line in the lists.
  await publishMessageCreated(pubsub, messageView(delivered.message), { activity: !delivered.added });
  for (const run of delivered.runs) {
    await publishChannelEvent(pubsub, {
      type: "agent.thinking",
      channelId: run.channelId,
      threadId: replyThreadOf(run),
      agentId: run.agentId,
      runId: run.id,
    });
  }
}

export { type Notice, type NoticeKind, noticeText } from "./notices";
