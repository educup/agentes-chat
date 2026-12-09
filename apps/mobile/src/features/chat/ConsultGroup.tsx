import {
  keys,
  type Message,
  type MessageConsultation,
  type RunConsultation,
  useConsultationConversation,
} from "@agenteschat/client";
import { handoffAsk } from "@agenteschat/client/lib/agent-work";
import {
  type ConsultLineState,
  type ConsultPairItem,
  consultLineKey,
  consultPair,
  consultReasonText,
  consultRows,
  firstOfRun,
  openableConsultation,
  pairItemOf,
} from "@agenteschat/client/lib/consult-group";
import type { agentGrammar } from "@agenteschat/client/lib/grammar";
import { talkCardFoot, talkCardQuestion, talkCardWorking } from "@agenteschat/client/lib/talk-line";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { router } from "@/ui/navigation";
import { consultationHref } from "../links/logic";
import { useNow, useOrgId } from "../shared/hooks";
import { usePresenceOf } from "../status/hooks";
import { AgentTalkCard } from "./AgentTalkCard";
import { sameItems, useRowConsultsPart, useRowDirectory } from "./row-data";

/** A question's state in words, on the conversation's screen ("A Iris espera uma aprovação"). */
export const consultLineLabel = (
  t: TFunction,
  state: ConsultLineState,
  c: Pick<RunConsultation, "waiting" | "kind">,
  to: ReturnType<typeof agentGrammar>,
) => t(consultLineKey(state, c), { name: to.name, context: to.context });

/** The open questions' times count by the second; with none out the row's clock barely moves (`useNow`). */
const OPEN_TICK_MS = 1000;
const STILL_TICK_MS = 3_600_000;

const NO_ITEMS: ConsultPairItem[] = [];
const NO_CONSULTED: MessageConsultation[] = [];

const NO_REACHED: ReadonlySet<string> = new Set();

/**
 * The questions a pair row stands for: those of run `runId` on the run's first message here (`messageId`; null: its
 * live turn, which shows them until the run posts), and those a reply's `meta.consulted` names that the list doesn't have. `reached`: hand-offs the
 * message's reach lines show (`reachHandoffs`), left out here.
 */
export function useRunConsults(
  runId: string | null | undefined,
  where: Pick<Message, "channelId" | "threadId">,
  messageId: string | null,
  consulted: readonly MessageConsultation[] = NO_CONSULTED,
  reached: ReadonlySet<string> = NO_REACHED,
): ConsultPairItem[] {
  const orgId = useOrgId();
  const qc = useQueryClient();
  // Grouped once for the conversation (`RowConsults.byRun`, `groupsByRun`), not again in every row.
  // Only this run's questions, and which of the ones it names the list has: the row draws again when those change, not
  // on every reload of the conversation's questions (a row with no run follows nothing).
  const group = useRowConsultsPart(where.channelId, (list) => (runId ? list.byRun.get(runId) : undefined), sameItems);
  const listed = useRowConsultsPart(where.channelId, (list) =>
    consulted.map((c) => (list.byId.has(c.consultationId) ? "1" : "0")).join(""),
  );
  const loaded =
    group && runId
      ? [
          ...(qc.getQueryData<Message[]>(keys.messages(orgId, where.channelId)) ?? []),
          ...((where.threadId && qc.getQueryData<Message[]>(keys.thread(orgId, where.channelId, where.threadId))) ||
            []),
        ]
      : [];
  const first = group && runId ? firstOfRun(loaded, runId) : null;
  const draws = group !== undefined && (messageId === null ? first === null : !first || first === messageId);
  return useMemo(() => {
    const run = group ?? NO_ITEMS;
    const extra = consulted.filter((_, i) => listed[i] !== "1").map(pairItemOf);
    const mine = !draws ? NO_ITEMS : reached.size === 0 ? run : run.filter((c) => !reached.has(c.id));
    return extra.length === 0 ? mine : [...mine, ...extra];
  }, [group, listed, consulted, draws, reached]);
}

/**
 * The conversation's question with this id (a hand-off a reach line shows): from its list, or, older than the list
 * goes back, on its own.
 */
export function useConsultById(channelId: string, id: string | undefined): RunConsultation | null {
  const orgId = useOrgId();
  // That question alone (and whether the list came): the line draws again only when it changes.
  const listed = useRowConsultsPart(channelId, (list) => (id && list.byId.get(id)) || null);
  const loaded = useRowConsultsPart(channelId, (list) => list.loaded);
  const alone = useConsultationConversation(orgId, channelId, id && loaded && !listed ? id : null);
  return listed ?? alone.data?.consultation ?? null;
}

/**
 * Questions an agent asked other agents (`ask_agent`) or work it handed them (`tell_agent`), as the one talk card
 * (`AgentTalkCard`): "Theo › Atlas", the question, the start of each answer and its state ("Respondendo · 12 s",
 * "Levou 40 s"). Right before the reply of the run that asked, for an answer whose reply is farther up or not here, for
 * another agent's request in a DM (`handed`: no state until it ends), for a hand-off on a reach line, and for talk rows
 * folded together (`askers`: each row's asker). A tap opens what the two agents said for it, read only
 * (`ConsultationScreen`). A second question to the same agent is a card of its own (`consultRows`).
 */
export function ConsultPairRow({ items, ...row }: PairRowProps) {
  return consultRows(items).map((own) => <PairRow key={own[0]?.id} {...row} items={own} />);
}

interface PairRowProps {
  askerId: string;
  askers?: readonly string[];
  channelId: string;
  items: readonly ConsultPairItem[];
  handed?: boolean;
}

function PairRow({ askerId, askers, channelId, items, handed = false }: PairRowProps) {
  const { t } = useTranslation();
  const dir = useRowDirectory();
  const live = items.some((x) => x.status === "open");
  const now = useNow(live ? OPEN_TICK_MS : STILL_TICK_MS);
  const presence = usePresenceOf();
  const only = items.length === 1 && items[0]?.status === "open" ? items[0] : undefined;
  const mine = only ? handoffAsk(presence.agent(only.consultedAgentId)?.work, only.consultedRunId) : null;
  const several = askers && askers.length > 1;
  const pair = consultPair(items, now, several ? undefined : askerId, handed ? null : mine);
  if (!pair) return null;
  const opens = openableConsultation(pair.opens);
  const ids = items.map((x) => x.id);
  const opened = items.find((x) => x.id === pair.opens) ?? items[0];
  const from = dir.agentById.get(opened?.agentId ?? askerId)?.name ?? t("mobile.chat.someone");
  // Another agent's request in this DM says nothing of its state until it ends: what it does shows here meanwhile.
  const quiet = handed && live;
  return (
    <AgentTalkCard
      askers={askers ?? [askerId]}
      asked={pair.faces.map((f) => f.agentId)}
      working={quiet ? [] : talkCardWorking(items, pair)}
      question={talkCardQuestion(items, pair)}
      foot={quiet ? null : talkCardFoot(t, pair)}
      onOpen={opens ? () => router.push(consultationHref(opens, channelId, ids)) : undefined}
      hint={opened ? consultReasonText(t, opened, from) : null}
    />
  );
}
