import { formatShortDate, formatTime } from "@agenteschat/client/lib/format";
import { issueEventText, STATUS_ICON } from "@agenteschat/client/lib/issues";
import {
  type ViewActor,
  type ViewApi,
  type ViewBoardTask,
  type ViewTask,
  viewColumns,
} from "@agenteschat/client/lib/surface-view";
import { catalogLabel } from "@agenteschat/client/lib/tool-labels";
import { toolLabel } from "@agenteschat/client/lib/work";
import { Avatar, Chip, codeAndBold, EmptyState, Icon } from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AgentWho } from "@/components/AgentAvatar";
import { ErrorState, LoadingList, LoadingPage } from "@/components/Loading";
import { lookOf } from "@/lib/look";
import { Markdown } from "@/lib/markdown";

/** How often an open page asks again: a board or a task changes while someone looks at it. */
const REFRESH_MS = 30_000;

/** A read of the page's own: what it tells the page when it fails (its link or its time may have ended). */
function useViewData<T>(key: string[], read: () => Promise<T>, onError: (error: unknown) => void) {
  const query = useQuery({
    queryKey: ["surface-view", "data", ...key],
    queryFn: read,
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const { error } = query;
  useEffect(() => {
    if (error) onError(error);
  }, [error, onError]);
  return query;
}

/** Someone who opens a line of words: the face at the text's size, then the name. No presence: nobody signed in. */
function Who({ who, named }: { who: ViewActor; named?: boolean }) {
  const face =
    who.type === "agent" ? (
      <AgentWho name={who.name} appearance={lookOf(who)} />
    ) : (
      <span className="ac-who" data-lead="">
        <Avatar kind="person" name={who.name} size="xs" />
        <b>{who.name}</b>
      </span>
    );
  return named ? <span className="sv-name">{face}</span> : face;
}

/** Who has a task: the first by face and name, the others counted. */
function Assignees({ all }: { all: ViewActor[] }) {
  const [first, ...others] = all;
  if (!first) return null;
  return (
    <span className="sv-who">
      <Who who={first} />
      {others.length > 0 && <span className="sv-who__more tabular">+{others.length}</span>}
    </span>
  );
}

function TaskCard({ task }: { task: ViewBoardTask }) {
  const { t } = useTranslation();
  return (
    <Link
      to="/v/$kind"
      params={{ kind: "board" }}
      search={{ task: task.id }}
      hash
      className="sv-card"
      data-status={task.status}
    >
      <span className="sv-card__title">{codeAndBold(task.title)}</span>
      <span className="sv-card__facts">
        <span className="tabular">#{task.number}</span>
        {task.priority === "high" && <span>{t("issues.priority.high")}</span>}
        <Assignees all={task.assignees} />
      </span>
    </Link>
  );
}

/** The board of the workspace's tasks: read only, each column a group down the page, a tap opens a task. */
export function BoardView({ api, onError }: { api: ViewApi; onError: (error: unknown) => void }) {
  const { t } = useTranslation();
  const board = useViewData(["board"], api.board, onError);
  if (board.isPending) return <LoadingList avatar={false} />;
  // A refresh that failed leaves what the page already shows.
  if (!board.data) return <ErrorState error={board.error} onRetry={() => void board.refetch()} />;
  const columns = viewColumns(board.data).filter((c) => c.tasks.length > 0);
  if (columns.length === 0) return <EmptyState icon="issues" title={t("surface.view.board.empty")} />;
  return (
    <div className="sv-board">
      {columns.map((column) => {
        const name = column.name ?? t(`issues.status.${column.stage}`);
        return (
          <section key={column.id} className="sv-col" aria-label={name}>
            <h2 className="sv-col__head ac-iconline">
              <Icon name={STATUS_ICON[column.stage]} size={16} />
              <span>{name}</span>
              <span className="sv-col__count tabular">{column.tasks.length}</span>
            </h2>
            {column.tasks.map((task) => (
              <TaskCard key={task.id} task={task} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="sv-part" aria-label={title}>
      <h3 className="sv-part__title">{title}</h3>
      {children}
    </section>
  );
}

/** When something happened, short: the day and the time. */
function When({ at }: { at: string }) {
  const { i18n } = useTranslation();
  return (
    <time className="sv-when tabular" dateTime={at}>
      {formatShortDate(i18n.language, at)} {formatTime(i18n.language, at)}
    </time>
  );
}

/** `titled`: the page's bar names the board, so the task says its own name and number. */
function TaskBody({ task, titled }: { task: ViewTask; titled: boolean }) {
  const { t } = useTranslation();
  const work = task.work;
  // What an agent does on it now, after all that was done before.
  const steps = work?.agent && work.state !== "stalled" ? work.steps : [];
  return (
    <>
      <header className="sv-task__head">
        {titled && <h2 className="sv-task__title">{codeAndBold(task.title)}</h2>}
        <p className="sv-task__facts">
          <Chip icon={STATUS_ICON[task.status]}>{t(`issues.status.${task.status}`)}</Chip>
          {titled && <span className="tabular">#{task.number}</span>}
          <Assignees all={task.assignees} />
        </p>
      </header>
      {task.description.trim() && <Markdown source={task.description} variant="message" />}
      {task.criteria.length > 0 && (
        <Part title={t("issues.criteria")}>
          <ul className="sv-list">
            {task.criteria.map((c) => (
              <li key={c.text} className="ac-iconline" data-done={c.done || undefined}>
                <Icon name={c.done ? "check" : "stageTodo"} size={16} />
                <span>{c.text}</span>
              </li>
            ))}
          </ul>
        </Part>
      )}
      <Part title={t("issues.activity")}>
        {task.activity.length === 0 && steps.length === 0 ? (
          <p className="sv-none">{t("issues.noActivity")}</p>
        ) : (
          <ul className="sv-list">
            {task.activity.map((a) => (
              <li key={a.id} className="sv-line">
                <span>
                  {a.author && <Who who={a.author} named />}{" "}
                  {a.kind === "comment"
                    ? a.text
                    : issueEventText(t, { ...a, assignee: a.assignee ?? undefined }, () => a.assignee?.name ?? "")}
                </span>
                <When at={a.createdAt} />
              </li>
            ))}
            {steps.map((step) => (
              <li key={`${step.at}-${step.tool}`} className="sv-line">
                <span>
                  {work?.agent && <Who who={work.agent} named />} {catalogLabel(t, step.tool) ?? toolLabel(step.tool)}
                </span>
                <When at={step.at} />
              </li>
            ))}
          </ul>
        )}
      </Part>
      {task.files.length > 0 && (
        <Part title={t("issues.files.title")}>
          <ul className="sv-list">
            {task.files.map((f) => (
              <li key={f.id} className="ac-iconline">
                <Icon name="file" size={16} />
                <span>{f.title}</span>
              </li>
            ))}
          </ul>
        </Part>
      )}
      {task.messages.length > 0 && (
        <Part title={t("issues.conversation.button")}>
          <ul className="sv-list">
            {task.messages.map((m) => (
              <li key={m.id} className="sv-said">
                <p className="sv-said__by">
                  <span>{m.author && <Who who={m.author} named />}</span>
                  <When at={m.createdAt} />
                </p>
                <Markdown source={m.body} variant="message" />
              </li>
            ))}
          </ul>
        </Part>
      )}
    </>
  );
}

/**
 * One task, read only: its state, what was done on it, its files and the end of its conversation. `onBoard`: opened
 * from a board's page, which it leads back to.
 */
export function TaskView({
  api,
  taskId,
  onBoard,
  onError,
}: {
  api: ViewApi;
  taskId: string;
  onBoard: boolean;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const task = useViewData(["task", taskId], () => api.task(taskId), onError);
  return (
    <article className="sv-task">
      {onBoard && (
        <Link to="/v/$kind" params={{ kind: "board" }} search={{}} hash className="ac-link sv-task__back">
          <span className="ac-iconline sv-task__way">
            <Icon name="chevronLeft" size={16} />
            {t("surface.view.task.all")}
          </span>
        </Link>
      )}
      {task.isPending ? (
        <LoadingPage rows={2} />
      ) : !task.data ? (
        <ErrorState error={task.error} onRetry={() => void task.refetch()} />
      ) : (
        <TaskBody task={task.data} titled={onBoard} />
      )}
    </article>
  );
}
