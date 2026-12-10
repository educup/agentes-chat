import { type Issue, type Message, useChannels, type WorkView } from "@agenteschat/client";
import { ownsAgentAs } from "@agenteschat/client/lib/agent-owner";
import { managesAgent } from "@agenteschat/client/lib/audience";
import { upperFirst } from "@agenteschat/client/lib/format";
import { heldBack } from "@agenteschat/client/lib/issues";
import {
  handedLine,
  handedRows,
  nextUpdateLine,
  workLine,
  workPlanProgress,
  workWaitsOnPerson,
} from "@agenteschat/client/lib/long-work";
import { can } from "@agenteschat/client/lib/permissions";
import { talkStateOfWork } from "@agenteschat/client/lib/talk-line";
import { agentGradient, WorkLine, WorkLineAction, WorkPlan } from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type CSSProperties, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentTalkLine } from "@/chat/AgentTalkLine";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useChannelActions } from "@/components/channel-actions";
import { useNow } from "@/components/missions/MissionBits";
import { useOrg } from "@/components/org-context";
import { colorOf } from "@/components/Sky";
import { StopTaskButton } from "@/components/tasks/TaskBits";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/** The line of a long work (ADR 0121) and its actions, the same under the anchor and on the card. */
function useWorkLine(work: WorkView, inUpdatesThread = false) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const live = work.status === "live" || work.status === "queued";
  // A live work's minutes move every half minute.
  const now = new Date(useNow(live, 30_000));
  const agent = dir.agentById.get(work.agentId);
  // As `mayStopRun` decides (who asked, the agent's owner, who manages it); the server has the last word, said in a
  // toast.
  const canStop =
    managesAgent(agent) ||
    (!!agent && ownsAgentAs(agent, me.user.id, dir.rolesOf(me.user.id))) ||
    work.requestedByUserId === me.user.id;
  const stop = useMutation({
    mutationFn: (runId: string) => api.agents.cancelRun(org.id, runId),
    onError: () => toast.show(t("work.stopFailed"), "error"),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["org", org.id, "channel", work.channelId] }),
  });
  const context = {
    locale: i18n.language,
    now,
    meId: me.user.id,
    agentName: agent?.name ?? t("channel.unknownAgent"),
    nameOf: (id: string) => dir.memberById.get(id)?.name ?? null,
    agentNameOf: (id: string) => dir.agentName(id),
    canStop,
    inUpdatesThread,
  };
  const view = workLine(t, work, context);
  return { view, handed: () => handedLine(t, work, context), agent, stop, t, now };
}

/**
 * Under the reply of the agent that handed work over (`askerId`): one talk line per hand-off ("Ada ⇄ Atlas", a
 * state word only until it is done), and two or more that failed for one reason as one line ("Ada ⇄ Atlas and
 * Rio", red, why in its tip) that opens each one's line under it. Their end is said here alone: the helper's own
 * report and the answer's notice give way to it (`handedReportsShown`, `consultNoticeFolds`).
 */
export function HandedWorkLines({ works, askerId }: { works: readonly WorkView[]; askerId: string }) {
  const { t } = useTranslation();
  return handedRows(t, works).map((row) =>
    row.kind === "one" ? (
      <HandedWorkLine key={row.work.id} work={row.work} askerId={askerId} />
    ) : (
      <HandedFailedLine key={row.works[0]?.id} works={row.works} text={row.text} askerId={askerId} />
    ),
  );
}

function HandedFailedLine({ works, text, askerId }: { works: WorkView[]; text: string; askerId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <AgentTalkLine
      askers={[askerId]}
      asked={works.map((w) => w.agentId)}
      state={{ key: "chat.consultPair.notFinished", tone: "failed" }}
      tip={text}
      expanded={open}
      onOpen={() => setOpen((o) => !o)}
      below={open ? works.map((w) => <HandedWorkLine key={w.id} work={w} askerId={askerId} />) : undefined}
    />
  );
}

/**
 * One hand-off as the one talk line: "Ada ⇄ Atlas", and while it isn't done, its state word in the delegate's
 * colour at work, amber when it waits on the reader, red when it failed (the reason in its tip). A click opens the two
 * agents' conversation (what was handed, how it ended, Stop while it runs); with no conversation of its own, its result.
 * `data-handoff` lets the bar above the composer leave it out while it is on screen.
 */
export function HandedWorkLine({ work, askerId }: { work: WorkView; askerId: string }) {
  const actions = useChannelActions();
  const { me } = useOrg();
  const { handed } = useWorkLine(work, true);
  const h = handed();
  const talk = work.handedBy?.consultationId;
  // The report's copy is posted in the thread the work was handed from (`homeThreadId`), never a row of the timeline:
  // a jump there finds no such row. That thread opens at it, as the phone's line does.
  const seeResult = (messageId: string) => {
    if (work.homeThreadId && actions?.openThread) actions.openThread(work.homeThreadId, messageId);
    else actions?.jumpTo?.(messageId);
  };
  const result = h.result?.messageId;
  const open =
    talk && actions?.openConsultation
      ? () => actions.openConsultation?.(talk)
      : result
        ? () => seeResult(result)
        : undefined;
  return (
    <AgentTalkLine
      askers={[work.handedBy?.agentId ?? askerId]}
      asked={[work.agentId]}
      state={talkStateOfWork(work, me.user.id)}
      tip={h.why || null}
      onOpen={open}
      handoff={talk}
    />
  );
}

/**
 * Under the agent's "Vou cuidar disso": how the work stands, its last update or what it asks, Tarefa #, Parar, Ver
 * resultado. Once its thread has replies, the thread's own line under it opens the thread (`threaded`): no second way
 * in, unless it waits on someone, who goes straight to the card in the panel. In a thread view (`inThread`) its
 * updates are the messages right under it: the line doesn't repeat the last one.
 */
export function MessageWorkLine({
  message,
  threaded,
  inThread,
}: {
  message: Message;
  threaded?: boolean;
  inThread?: boolean;
}) {
  const work = message.longWork;
  if (!work) return null;
  return <AnchorLine work={work} threaded={Boolean(threaded)} inThread={Boolean(inThread)} />;
}

/**
 * The agent's own long work under its "Vou cuidar disso", as the phone draws it: the conversation's card (the hairline
 * and the cut corner, as the reply's tools) with the agent's face (in its aura while it works), "Em segundo plano" on
 * its top with the stop square at that line's end, its state as a badge with its facts and its ways in ("Trabalhando
 * 2 min  Tarefa #5") under it; under a hairline, what it asks or its last update, and when it says more. Its slot is
 * the body's width, which a narrow card reads.
 */
function AnchorLine({ work, threaded, inThread }: { work: WorkView; threaded: boolean; inThread: boolean }) {
  const { org } = useOrg();
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const actions = useChannelActions();
  const { view, handed, agent, stop, t, now } = useWorkLine(work, inThread);
  const state = handed();
  const working = state.tone === "working";
  const color = agent ? colorOf(agent) : undefined;
  const next = working ? nextUpdateLine(t, work, now, i18n.language) : null;
  const question = view.question?.text ?? null;
  const ways = [
    view.threadId && (!threaded || workWaitsOnPerson(work)) && actions?.openThread && (
      <WorkLineAction
        key="thread"
        onClick={() => actions.openThread?.(view.threadId as string, view.question?.messageId ?? undefined)}
      >
        {t("work.openThread")}
      </WorkLineAction>
    ),
    view.task && (
      <WorkLineAction
        key="task"
        onClick={() =>
          void navigate({
            to: "/org/$orgId/issues/$number",
            params: { orgId: org.id, number: String(view.task?.number) },
          })
        }
      >
        {view.task.label}
      </WorkLineAction>
    ),
    view.result && (
      <WorkLineAction key="result" onClick={() => actions?.jumpTo?.(view.result?.messageId as string)}>
        {view.result.label}
      </WorkLineAction>
    ),
  ].filter(Boolean);
  const facts = [state.why, ...state.facts].filter(Boolean).join(" · ");
  return (
    <div className="work-slot">
      <div
        className="work-card"
        data-tone={state.tone}
        role="status"
        style={color ? ({ "--work-tone": agentGradient(color)[1] } as CSSProperties) : undefined}
      >
        <div className="work-card__row">
          <span className="work-card__face">
            <AgentAvatar agentId={work.agentId} name={agent?.name ?? ""} running={working} />
          </span>
          <p className="work-card__title ac-captop">{t("work.working")}</p>
          <p className="work-card__state">
            <span className="work-card__badge">{upperFirst(state.state, i18n.language)}</span>
            {facts && <span className="work-card__facts">{facts}</span>}
            {ways.length > 0 && <span className="work-card__ways">{ways}</span>}
          </p>
          {view.stop && (
            <span className="work-card__end ac-captail ac-captop">
              <StopTaskButton
                compact
                label={t("work.stop")}
                title={work.title}
                stopping={stop.isPending}
                onClick={() => stop.mutate(view.stop?.runId as string)}
              />
            </span>
          )}
        </div>
        {(question || view.update || next) && (
          <div className="work-card__detail">
            {question ? (
              <p className="work-card__question" title={question}>
                {question}
              </p>
            ) : view.update ? (
              <p className="work-card__update">{view.update}</p>
            ) : null}
            {next && <p className="work-card__next">{next}</p>}
          </div>
        )}
      </div>
    </div>
  );
}

/** On a card that tracks background work: its line, the agent's plan, Abrir conversa, Parar, Mostrar para todos. */
export function IssueWorkBlock({ issue }: { issue: Issue }) {
  const work = issue.backgroundWork;
  if (!work) return null;
  return <CardBlock issue={issue} work={work} />;
}

function CardBlock({ issue, work }: { issue: Issue; work: WorkView }) {
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const channels = useChannels(org.id);
  const { view, stop, t } = useWorkLine(work);
  const progress = workPlanProgress(work);
  const share = useMutation({
    mutationFn: () => api.issues.share(org.id, issue.id),
    onSuccess: () => {
      toast.show(t("work.shared"));
      void qc.invalidateQueries({ queryKey: ["org", org.id, "issues"] });
    },
    onError: () => toast.show(t("work.shareFailed"), "error"),
  });
  // Only a card a DM or a private channel holds back, for who may show it (who asked, its creator, an admin).
  const held = heldBack(issue, channels.data);
  const mayShare =
    work.requestedByUserId === me.user.id ||
    (issue.createdBy.type === "person" && issue.createdBy.id === me.user.id) ||
    can(org, "manage_agents");
  const openConversation = () =>
    view.threadId
      ? void navigate({
          to: "/org/$orgId/threads/$threadId",
          params: { orgId: org.id, threadId: view.threadId },
          search: view.question?.messageId ? { m: view.question.messageId } : {},
        })
      : void navigate({
          to: "/org/$orgId/c/$channelId",
          params: { orgId: org.id, channelId: work.channelId },
          search: { m: work.anchorMessageId },
        });
  return (
    <div className="issue-work-block">
      <WorkLine
        tone={view.tone}
        text={view.text}
        update={view.update ? `${t("work.lastUpdate")}: ${view.update}` : null}
        question={view.question?.text}
        actions={
          <>
            <WorkLineAction onClick={openConversation}>{t("work.openThread")}</WorkLineAction>
            {view.stop && (
              <WorkLineAction danger disabled={stop.isPending} onClick={() => stop.mutate(view.stop?.runId as string)}>
                {t("work.stop")}
              </WorkLineAction>
            )}
            {held && mayShare && (
              <WorkLineAction disabled={share.isPending} onClick={() => share.mutate()}>
                {t("work.shareEveryone")}
              </WorkLineAction>
            )}
          </>
        }
      />
      {work.plan.length > 0 && (
        <WorkPlan
          label={t("work.plan")}
          progress={progress ? t("work.planProgress", progress) : undefined}
          items={work.plan.map((p) => ({ key: p.id, text: p.text, state: p.state }))}
        />
      )}
    </div>
  );
}
