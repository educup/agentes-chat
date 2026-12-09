import {
  keys,
  type Message,
  type MessageConsultation,
  type RunConsultation,
  useConsultationConversation,
  useConsultations,
} from "@agenteschat/client";
import {
  asExchanges,
  type ConsultLineState,
  type ConsultNoticeFold,
  type ConsultPairItem,
  consultAskedKey,
  consultBlocksNearEnd,
  consultLineKey,
  consultLineState,
  consultNoticeFolds,
  consultPair,
  consultReasonText,
  groupsByRun,
  openableConsultation,
  pairItemOf,
  relayedAnswers,
} from "@agenteschat/client/lib/consult-group";
import { withoutRelayLine } from "@agenteschat/client/lib/consultations";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { talkStateOfPair } from "@agenteschat/client/lib/talk-line";
import { Icon, useMorph } from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentTalkLine } from "@/chat/AgentTalkLine";
import { MessageBody } from "@/chat/MessageBody";
import { withAgentFace } from "@/components/AgentAvatar";
import { useChannelActions } from "@/components/channel-actions";
import { useNow } from "@/components/missions/MissionBits";
import { useOrg } from "@/components/org-context";
import { askOf, usePendingAsks } from "@/components/RequestCard";
import { useDirectory } from "@/hooks/useDirectory";
import { useChannelEvents } from "@/realtime/context";

export interface ConsultGroups {
  /** By the run whose reply draws the row: an exchange's first asking run (`asExchanges`). */
  byRun: Map<string, RunConsultation[]>;
  /** Every question the list has: a reply's `meta.consulted` adds only those it doesn't. */
  listed: ReadonlySet<string>;
  /** How each answer's notice draws: hidden under a reply close by, one line to a reply farther up, its card. */
  folds: ReadonlyMap<string, ConsultNoticeFold>;
  /** Runs whose reply shows their questions near the end: the working line doesn't say them again. */
  nearEnd: ReadonlySet<string>;
  /** Runs at work: their questions wait for their reply (a message they already posted leaves them to it). */
  live: ReadonlySet<string>;
  /** The question open in its dialog over the conversation: its line shows pressed. */
  open: string | null;
  /** By the consulted agent's run: the question it answers, so its cards here say whom it helps. */
  helping: ReadonlyMap<string, RunConsultation>;
  /** The consulted agents' messages here: no row of their own (a talk line in place of one, or nothing). */
  relayed: ReadonlySet<string>;
  /** By a consulted agent's message no asker's message quotes: the question whose pair row takes its place. */
  standIns: ReadonlyMap<string, RunConsultation>;
}

const EMPTY: ConsultGroups = {
  byRun: new Map(),
  listed: new Set(),
  folds: new Map(),
  nearEnd: new Set(),
  live: new Set(),
  open: null,
  helping: new Map(),
  relayed: new Set(),
  standIns: new Map(),
};
const ConsultGroupsContext = createContext<ConsultGroups>(EMPTY);
export const ConsultGroupsProvider = ConsultGroupsContext.Provider;
/** The question open in its dialog over the conversation, if any (a card or a line that opens it shows pressed). */
export const useOpenConsultation = () => useContext(ConsultGroupsContext).open;

const RELOAD_ON = new Set(["agent.consulting", "agent.consulted", "agent.consultation"]);

/**
 * The conversation's questions to other agents, by the run that asked; reloaded when one changes, with its threads'
 * list, whose chips say how a hand-off's work stands. `rows`: the messages drawn here, in order; `live`: the runs at
 * work after them. A reply shows its run's questions: the answers' notices close to it fold, and the working line
 * leaves out the ones near the end. A run at work draws none until its reply comes (its answers' notices fold
 * meanwhile): the line says its questions.
 */
export function useConsultGroups(
  channelId: string,
  rows: readonly Message[],
  live: ReadonlySet<string>,
  open: string | null = null,
): ConsultGroups {
  const { org } = useOrg();
  const qc = useQueryClient();
  const list = useConsultations(org.id, channelId);
  useChannelEvents(channelId, true, (event) => {
    if (!RELOAD_ON.has(event.type)) return;
    void qc.invalidateQueries({ queryKey: keys.consultations(org.id, channelId) });
    void qc.invalidateQueries({ queryKey: keys.channelThreads(org.id, channelId, "all") });
  });
  // Its own memo: opening a question doesn't hand every row a new map.
  const helping = useMemo(() => {
    const out = new Map<string, RunConsultation>();
    // Latest first: a run answering two questions says the latest.
    for (const c of list.data ?? []) if (c.consultedRunId && !out.has(c.consultedRunId)) out.set(c.consultedRunId, c);
    return out;
  }, [list.data]);
  return useMemo(() => {
    const all = asExchanges(list.data ?? []);
    // A reply's `meta.consulted` row still shows pressed while its question is open beside the conversation.
    if (all.length === 0) return open === null && live.size === 0 ? EMPTY : { ...EMPTY, live, open };
    return {
      byRun: groupsByRun(all),
      listed: new Set(all.map((c) => c.id)),
      folds: consultNoticeFolds(rows, all, live),
      nearEnd: new Set([...consultBlocksNearEnd(rows, all)].filter((runId) => !live.has(runId))),
      live,
      open,
      helping,
      // From the list as the server sends it (latest first), not the exchanges: each consulted run's own question.
      ...withoutRelays(relayedAnswers(rows, list.data ?? [])),
    };
  }, [list.data, rows, live, open, helping]);
}

/** The asker's reply needs no quote of the answer: the talk line before it opens the conversation. */
const withoutRelays = ({ relayed, standIns }: ReturnType<typeof relayedAnswers<Message>>) => ({ relayed, standIns });

/** A question's state in words, in the dialog and in place ("A Iris espera uma aprovação"). */
export const consultLineLabel = (
  t: TFunction,
  state: ConsultLineState,
  c: Pick<RunConsultation, "waiting" | "kind">,
  to: ReturnType<typeof agentGrammar>,
) => t(consultLineKey(state, c), { name: to.name, context: to.context });

const NO_ITEMS: ConsultPairItem[] = [];

/**
 * The questions a reply's pair row stands for: its run's (`runId`, null: none) and those its `meta.consulted` names
 * that the list doesn't have. `saved`: a saved message; one its run posted while it still works shows none, they wait
 * for the run's reply (the working line says them meanwhile).
 * `reached`: hand-offs the message's reach lines show (`reachHandoffs`), left out here.
 */
export function useReplyConsults(
  runId: string | null | undefined,
  consulted: readonly MessageConsultation[],
  saved: boolean,
  reached: ReadonlySet<string>,
): ConsultPairItem[] {
  const groups = useContext(ConsultGroupsContext);
  return useMemo(() => {
    if (saved && runId && groups.live.has(runId)) return NO_ITEMS;
    const all = (runId && groups.byRun.get(runId)) || NO_ITEMS;
    const run = reached.size === 0 ? all : all.filter((c) => !reached.has(c.id));
    const extra = consulted.filter((c) => !groups.listed.has(c.consultationId)).map(pairItemOf);
    return extra.length === 0 ? run : [...run, ...extra];
  }, [groups.byRun, groups.listed, groups.live, runId, consulted, saved, reached]);
}

/**
 * The conversation's question with this id (a hand-off a reach line shows): from its list, or, older than the list
 * goes back, on its own.
 */
export function useConsultById(channelId: string, id: string | undefined): RunConsultation | null {
  const { org } = useOrg();
  const list = useConsultations(org.id, channelId, Boolean(id));
  const listed = useMemo(() => (id && list.data?.find((c) => c.id === id)) || null, [list.data, id]);
  const alone = useConsultationConversation(org.id, channelId, id && list.isSuccess && !listed ? id : null);
  return listed ?? alone.data?.consultation ?? null;
}

/**
 * Questions an agent asked other agents (`ask_agent`) or work it handed them (`tell_agent`), as the one talk line
 * (`AgentTalkLine`): "Theo ⇄ Atlas", with a state word only while it isn't done. Right before the reply of the run
 * that asked, for an answer whose reply is farther up or not here, for another agent's request in a DM (`handed`), for
 * a hand-off by direct message on a reach line, and for talk rows folded together (`askers`: each row's asker). A click
 * opens the two agents' conversation in a dialog; an old question with no id of its own opens under the line.
 */
export function ConsultPairRow({
  askerId,
  askers,
  items,
  handed = false,
  messageId,
}: {
  askerId: string;
  /** Talk rows folded into this one line, asked by several agents: each item names its own asker (`agentId`). */
  askers?: readonly string[];
  items: readonly ConsultPairItem[];
  /** Another agent's request in the DM of the agent it went to: no state word until it ends (its working line says it). */
  handed?: boolean;
  messageId?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  const dialog = actions?.openConsultation;
  const openId = useOpenConsultation();
  const [open, setOpen] = useState(false);
  const live = items.some((c) => c.status === "open");
  const now = useNow(live);
  // The consulted agent's card here waits on me: the line says so (amber) before the list hears the run park, and a
  // click goes to the card (ADR 0095 addendum).
  const asks = usePendingAsks();
  const only = items.length === 1 && items[0]?.status === "open" ? items[0] : undefined;
  const mine = only ? askOf(asks, only.consultedAgentId, only.consultedRunId) : null;
  const several = askers && askers.length > 1;
  const pair = consultPair(items, now, several ? undefined : askerId, handed ? null : (mine?.on ?? null));
  if (!pair) return null;
  // An old reply's question with no id of its own has no conversation to open: it opens in place.
  const openConsultation = openableConsultation(pair.opens) ? dialog : undefined;
  const seeCard = mine && !handed && actions?.seeRequest ? () => actions.seeRequest?.(mine.ask.id) : undefined;
  const opened = items.find((c) => c.id === pair.opens) ?? items[0];
  const from = dir.liveAgentName(opened?.agentId ?? askerId) ?? t("channel.unknownAgent");
  const onOpen =
    seeCard ??
    (openConsultation
      ? () =>
          openConsultation(
            pair.opens,
            // An answer's notice names no asker of its own: the line's tells the dialog who asked.
            items.map((i) => ({ ...i, agentId: i.agentId ?? askerId })),
          )
      : () => setOpen((o) => !o));
  return (
    <AgentTalkLine
      askers={askers ?? [askerId]}
      asked={pair.faces.map((f) => f.agentId)}
      state={handed && live ? null : talkStateOfPair(pair)}
      onOpen={onOpen}
      pressed={items.some((c) => c.id === openId)}
      expanded={seeCard || openConsultation ? undefined : open}
      tip={opened ? consultReasonText(t, opened, from) : null}
      messageId={messageId}
      below={
        open && !openConsultation ? (
          <div className="consult-pair__detail">
            {items.map((c) => (
              <ConsultInPlace key={c.id} consultation={c} askerId={askerId} now={now} />
            ))}
          </div>
        ) : undefined
      }
    />
  );
}

/** One question opened under its row where no dialog opens: what was asked or handed, and the answer or its state. */
function ConsultInPlace({
  consultation: c,
  askerId,
  now,
}: {
  consultation: ConsultPairItem;
  askerId: string;
  now: number;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  // In an exchange the other agent may be the one who asked this part.
  const askedBy = c.agentId ?? askerId;
  const from = agentGrammar(dir.liveAgentName(askedBy) ?? t("channel.unknownAgent"));
  const to = agentGrammar(dir.liveAgentName(c.consultedAgentId) ?? t("channel.unknownAgent"));
  const state = consultLineState(c, now);
  const reason = consultReasonText(t, c, from.name);
  // Its answer arriving: the waiting line fades out over it as the box glides to the answer's height.
  const box = useRef<HTMLDivElement>(null);
  useMorph(box, { live: state !== "answered" });
  return (
    <div ref={box} className="ac-consult__body ac-consult__body--inline">
      <small>{withAgentFace(t(consultAskedKey(c), { name: from.name }), from.name, askedBy)}</small>
      <div className="ac-consult__text ac-consult__text--q">
        <MessageBody
          body={withoutRelayLine(c.question)}
          resolveMention={dir.mentionName}
          mentionTone={dir.mentionTone}
        />
      </div>
      <small>{t("chat.consultation.answerOf", { name: to.name, context: to.context })}</small>
      {state === "answered" && c.answer ? (
        <div className="ac-consult__text">
          <MessageBody body={c.answer ?? ""} resolveMention={dir.mentionName} mentionTone={dir.mentionTone} />
        </div>
      ) : (
        <p className="ac-consult__text ac-consult__text--q">
          {consultLineLabel(t, state, c, to)}
          {reason && (
            <>
              <br />
              {reason}
            </>
          )}
        </p>
      )}
      <p className="ac-consult__foot ac-iconline">
        <Icon name="eyeOff" size={14} />
        {t("chat.consultation.private", { from: from.name, to: to.name })}
      </p>
    </div>
  );
}

/**
 * An answer to a question asked in a reply farther up (`consultNoticeFolds`), or a consulted agent's words posted
 * here that no message of its asker quotes (`relayedAnswers`): the same pair row where they arrived, opening the two
 * agents' conversation. Their words stay there, not here.
 */
export function ConsultAnswerLine({ message, consultation: c }: { message: Message; consultation: RunConsultation }) {
  return <ConsultPairRow askerId={c.agentId} items={[c]} messageId={message.id} />;
}

/**
 * On a card the consulted agent posted here (its approval, question or secret request): whom it is helping, and
 * "Ver conversa" opening the two agents' conversation over the channel ("ajudando o Theo  Ver conversa").
 */
export function ConsultHelpingTag({ consultation: c }: { consultation: RunConsultation }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  const from = agentGrammar(dir.liveAgentName(c.agentId) ?? t("channel.unknownAgent"));
  return (
    <span className="msg-reminder msg-talker">
      {withAgentFace(t("chat.consultPanel.helping", { name: from.name, context: from.context }), from.name, c.agentId)}
      {actions?.openConsultation && (
        <>
          {" "}
          <button type="button" className="cn-line__toggle" onClick={() => actions.openConsultation?.(c.id)}>
            {t("chat.consultPanel.see")}
          </button>
        </>
      )}
    </span>
  );
}
