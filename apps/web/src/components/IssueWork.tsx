import { type Agent, type Message, useIssue } from "@agenteschat/client";
import { formatTime } from "@agenteschat/client/lib/format";
import {
  type HandedTask,
  handedTasksOf,
  type IssueWorkRef,
  issueTakenOf,
  STATUS_ICON,
} from "@agenteschat/client/lib/issues";
import { viewRefsOf } from "@agenteschat/client/lib/surface-view";
import { Chip, EventPill, Icon } from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useChannelActions } from "@/components/channel-actions";
import { useOpensComputer } from "@/components/computer/facts";
import { useOpenComputer } from "@/components/computer/open";
import { useInPlace } from "@/components/InPlace";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { inPlaceClick } from "@/lib/navigate";
import "./issue-work.css";

/**
 * The root of an issue's work thread, in the requester's DM with the agent:
 * "Você pediu a issue #24", its title, its status (live) and "Ver issue" (its dialog, over the conversation).
 * The agent's instructions never show here: they live in its run's context.
 */
export function IssueWorkCard({ work, authorId }: { work: IssueWorkRef; authorId: string | null }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const issue = useIssue(org.id, work.number);
  const status = issue.data?.id === work.issueId ? issue.data.status : null;
  const agent = work.agentId ? dir.agentById.get(work.agentId) : undefined;
  const asker = authorId && authorId !== me.user.id ? dir.memberById.get(authorId)?.name : null;
  const inPlace = useInPlace();
  return (
    <section className="iw-card" aria-label={t("chat.issueWork.label")}>
      <div className="iw-card__h">
        <span className="iw-card__ic">
          <Icon name="issues" size={16} />
        </span>
        <span className="iw-card__who">
          {asker ? t("chat.issueWork.askedBy", { name: asker }) : t("chat.issueWork.asked")}{" "}
          <span className="tabular">#{work.number}</span>
        </span>
        {status && <Chip icon={STATUS_ICON[status]}>{t(`issues.status.${status}`)}</Chip>}
      </div>
      <div className="iw-card__t">{issue.data?.title ?? work.title}</div>
      <div className="iw-card__f">
        {agent && (
          <span className="iw-card__agent small muted">
            <AgentAvatar agentId={agent.id} name={agent.name} state="idle" size="xs" />
            {t("chat.issueWork.agent", { name: agent.name })}
          </span>
        )}
        <Link
          to="/org/$orgId/issues/$number"
          params={{ orgId: org.id, number: String(work.number) }}
          className="ac-link iw-card__open"
          onClick={inPlace ? (e) => inPlaceClick(e, () => inPlace.issue(work.number)) : undefined}
        >
          {t("chat.issueWork.view")}
          <Icon name="arrowRight" size={14} />
        </Link>
      </div>
    </section>
  );
}

/** Where the issue came from (a channel message): one event pill, "Ada took task #24 · its title", linking to it. */
export function IssueTakenLine({ message }: { message: Message }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const inPlace = useInPlace();
  const taken = issueTakenOf(message.meta);
  if (!taken) return null;
  const name = dir.authorName(message.author);
  return (
    <EventPill
      className="iw-line"
      data-message-id={message.id}
      mark={<Icon name="issues" size={14} />}
      time={formatTime(i18n.language, message.createdAt)}
    >
      {t("chat.issueWork.taken", { name })}{" "}
      <Link
        to="/org/$orgId/issues/$number"
        params={{ orgId: org.id, number: String(taken.number) }}
        className="iw-line__link"
        onClick={inPlace ? (e) => inPlaceClick(e, () => inPlace.issue(taken.number)) : undefined}
      >
        <span className="tabular">#{taken.number}</span> · {taken.title}
      </Link>
    </EventPill>
  );
}

/**
 * The tasks the right hand handed on in this reply (ADR 0137 §13), one chip each: "#42 Campanha de Natal · Ada · em
 * andamento", live. It opens the task's conversation in the column beside the chat, where the work happens; with no
 * column there, the task itself.
 */
export function HandedTaskChips({ message }: { message: Message }) {
  const tasks = handedTasksOf(message.meta);
  if (tasks.length === 0) return null;
  return (
    <div className="iw-chips">
      {tasks.map((task) => (
        <HandedTaskChip key={task.issueId} task={task} />
      ))}
    </div>
  );
}

function HandedTaskChip({ task }: { task: HandedTask }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const issue = useIssue(org.id, task.number);
  const live = issue.data?.id === task.issueId ? issue.data : null;
  const status = live?.status ?? "in_progress";
  const agent = dir.agentById.get(task.agentId);
  const openThread = useChannelActions()?.openThread;
  const inPlace = useInPlace();
  return (
    <Link
      to="/org/$orgId/issues/$number"
      params={{ orgId: org.id, number: String(task.number) }}
      className="iw-chip"
      aria-label={t("chat.issueWork.chipLabel", { number: task.number, title: live?.title ?? task.title })}
      onClick={(e) =>
        openThread
          ? inPlaceClick(e, () => openThread(task.rootId))
          : inPlace
            ? inPlaceClick(e, () => inPlace.issue(task.number))
            : undefined
      }
    >
      <Icon name="issues" size={14} />
      <span className="iw-chip__t">
        <span className="tabular">#{task.number}</span> {live?.title ?? task.title}
      </span>
      {agent && (
        <span className="iw-chip__agent">
          <AgentAvatar agentId={agent.id} name={agent.name} state="idle" size="xs" />
          {agent.name}
        </span>
      )}
      <Chip icon={STATUS_ICON[status]}>{t(`issues.status.${status}`)}</Chip>
    </Link>
  );
}

/**
 * The pages a reply sent a link to on the outside chat (`meta.views`), as buttons on the same reply here: each opens
 * that page in the app, for whoever the app lets open it. The board, a task (in place) and an agent's computer (its
 * dialog, in place).
 */
export function ViewChips({ message }: { message: Message }) {
  const views = viewRefsOf(message.meta);
  if (views.length === 0) return null;
  return (
    <div className="iw-chips">
      {views.map((v) =>
        v.kind === "screen" ? (
          <ScreenViewChip key={`${v.kind}-${v.id}`} agentId={v.id} />
        ) : v.kind === "task" && v.number ? (
          <TaskViewChip key={`${v.kind}-${v.id}`} id={v.id} number={v.number} />
        ) : (
          <BoardViewChip key={`${v.kind}-${v.id}`} />
        ),
      )}
    </div>
  );
}

function BoardViewChip() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <Link to="/org/$orgId/issues" params={{ orgId: org.id }} className="iw-chip">
      <Icon name="issues" size={14} />
      <span className="iw-chip__t iw-chip__t--wrap">{t("surface.view.title.board")}</span>
    </Link>
  );
}

function TaskViewChip({ id, number }: { id: string; number: number }) {
  const { org } = useOrg();
  const issue = useIssue(org.id, number);
  const inPlace = useInPlace();
  // A task this person may not open, or one deleted since, has no button, nor one still being checked.
  if (!issue.data || issue.data.id !== id) return null;
  return (
    <Link
      to="/org/$orgId/issues/$number"
      params={{ orgId: org.id, number: String(number) }}
      className="iw-chip"
      onClick={inPlace ? (e) => inPlaceClick(e, () => inPlace.issue(number)) : undefined}
    >
      <Icon name="issues" size={14} />
      <span className="iw-chip__t iw-chip__t--wrap">
        <span className="tabular">#{number}</span> {issue.data?.title}
      </span>
    </Link>
  );
}

function ScreenViewChip({ agentId }: { agentId: string }) {
  const { org } = useOrg();
  const agent = useDirectory(org.id).agentById.get(agentId);
  return agent ? <AgentScreenChip agent={agent} /> : null;
}

function AgentScreenChip({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const opens = useOpensComputer(agent);
  const openComputer = useOpenComputer();
  if (!opens) return null;
  return (
    <Link
      to="/org/$orgId/agents/$agentId"
      params={{ orgId: org.id, agentId: agent.id }}
      className="iw-chip"
      onClick={(e) => inPlaceClick(e, () => openComputer(agent.id))}
    >
      <Icon name="computer" size={14} />
      <span className="iw-chip__t iw-chip__t--wrap">{t("surface.view.title.screen", { name: agent.name })}</span>
    </Link>
  );
}
