import type { Agent, Message } from "@agenteschat/client";
import { keys, useSurfaceLinks } from "@agenteschat/client";
import { APP_BRANDS } from "@agenteschat/client/lib/apps";
import { seesDetails } from "@agenteschat/client/lib/audience";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatTime, joinNames } from "@agenteschat/client/lib/format";
import {
  joinLineOf,
  type NoticeView,
  noticeOf,
  noticeView,
  type StoppedNotice,
  stopLine,
  stoppedNoticeOf,
  stopperOf,
} from "@agenteschat/client/lib/notices";
import type { RoutineReply } from "@agenteschat/client/lib/routines";
import { surfaceViaName } from "@agenteschat/client/lib/surface-links";
import { talkNoticeOf } from "@agenteschat/client/lib/talk-line";
import type { AppVia, SurfaceVia } from "@agenteschat/client/lib/via";
import { stopsMovedOn } from "@agenteschat/client/lib/work";
import {
  AgentSticker,
  cx,
  EventPill,
  EventPillAction,
  EventPillMore,
  Icon,
  type IconName,
  PixelStop,
  ProviderLogo,
  RoleMark,
  WAVE_SECONDS,
} from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { MessageBody } from "@/chat/MessageBody";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOpenAgentPanel } from "@/components/agent-panel-context";
import { ConsultPairRow } from "@/components/ConsultGroup";
import { DetailsLink } from "@/components/details-link";
import { useOrg } from "@/components/org-context";
import { SurfaceMark } from "@/components/SurfaceLink";
import { SayWhy } from "@/components/tasks/TaskBits";
import { useDirectory } from "@/hooks/useDirectory";
import { lookOf } from "@/lib/look";
import { useToast } from "@/lib/toast";
import "./chat-notices.css";

const NOTICE_ICON: Record<string, IconName> = {
  routine_handoff: "routines",
  consult_reply: "agent",
  agent_note: "message",
  wait_result: "check",
  wake_skipped: "alert",
};

/**
 * One event pill (`EventPill`) with its text on demand ("Ver"): an automatic event of the conversation, not a voice.
 */
function EventLine({
  message,
  mark,
  label,
  detail,
  labels,
  action,
}: {
  message: Message;
  /** Its icon, or the service's own logo (GitHub's). */
  mark: ReactNode;
  label: ReactNode;
  /** What "Ver" opens (`noticeView`): never the words written for the agent. */
  detail: NoticeView["detail"];
  labels: { show: string; hide: string };
  /** What a person can still do about it ("Pedir resposta" on GitHub): an `EventPillAction`. */
  action?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [open, setOpen] = useState(false);
  const text = detail
    ? "content" in detail
      ? detail.content
      : t(detail.words.key as "chat.notice.wakeSkippedAudience", detail.words.values as { name: string })
    : "";
  return (
    <EventPill
      className="cn-pill"
      data-message-id={message.id}
      mark={mark}
      time={formatTime(i18n.language, message.createdAt)}
      actions={
        action || text ? (
          <>
            {action}
            {text && (
              <EventPillMore open={open} onClick={() => setOpen((o) => !o)}>
                {open ? labels.hide : labels.show}
              </EventPillMore>
            )}
          </>
        ) : undefined
      }
      below={
        open && text ? (
          <div className="cn-line__body">
            <MessageBody body={text} resolveMention={dir.mentionName} mentionTone={dir.mentionTone} />
          </div>
        ) : undefined
      }
    >
      {label}
    </EventPill>
  );
}

/**
 * In place of a conversation row, or a `part` of a message (a card, its receipts), that failed to draw
 * (`ErrorBoundary`): one pill, the rest keeps working.
 */
export function UnshownLine({ part = false }: { part?: boolean }) {
  const { t } = useTranslation();
  return (
    <EventPill className={cx("cn-pill", part && "cn-pill--part")} mark={<Icon name="alert" size={14} />}>
      {t(part ? "chat.unshownPart" : "chat.unshown")}
    </EventPill>
  );
}

/**
 * What reached an agent's conversation while it wasn't looking (`meta.notice`): "Rotina «Sentry»
 * entregou um relatório", "Infra respondeu", "Nota de Dev", "Chegou o resultado que Ada esperava".
 * The agent's own reply (if it has something to say) follows as a normal message.
 */
export function NoticeLine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const notice = noticeOf(message.meta);
  if (!notice) return null;
  if (notice.kind === "joined" || notice.kind === "left") return <JoinLine message={message} />;
  // A person stopped one of the agent's tasks (ADR 0128): its pill, with "Add a reason" for who stopped it. The
  // conversation hides it while the stopped reply is here: the reply's own pill says it (`Timeline`).
  const stopped = stoppedNoticeOf(message.meta);
  if (stopped) return <StoppedLine message={message} notice={stopped} />;
  // Another agent's request in this agent's DM, or another agent's answer with its question, its reply not here: the
  // one talk line ("Theo ⇄ Atlas"), never the text written for the agents; a click opens what they said.
  const talk = talkNoticeOf(message.meta);
  if (talk)
    return <ConsultPairRow askerId={talk.askerId} items={[talk.item]} handed={talk.handed} messageId={message.id} />;
  const view = noticeView(message, {
    author: dir.authorName(message.author, message.meta),
    agentByHandle: (handle) => dir.agentByHandle.get(handle.toLowerCase())?.name ?? null,
  });
  if (!view) return null;
  return (
    <EventLine
      message={message}
      mark={
        notice.kind === "github_event" || notice.kind === "github_check" ? (
          <ProviderLogo id="github" size="xs" />
        ) : (
          <Icon name={NOTICE_ICON[notice.kind] ?? "info"} size={14} />
        )
      }
      label={t(view.key as "chat.notice.other", view.values as { name: string })}
      detail={view.detail}
      labels={{ show: t("chat.notice.show"), hide: t("chat.notice.hide") }}
      action={view.answer ? <AnswerGitHub messageId={message.id} /> : undefined}
    />
  );
}

/** How long after a join its line still arrives with the newcomer waving. */
const JUST_JOINED_MS = 15_000;

/**
 * Who joined or left the channel, and who added them: one pill for everyone, with the first newcomer's face. Arriving
 * now, an agent's face waves (the kit's wave sticker) for a moment.
 */
function JoinLine({ message }: { message: Message }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const join = joinLineOf(message.meta);
  // Decided when it mounts: a line read later stays still.
  const [fresh] = useState(() => Date.now() - Date.parse(message.createdAt) < JUST_JOINED_MS);
  if (!join) return null;
  const nameOf = (m: { type: "person" | "agent"; id: string }) =>
    m.type === "agent" ? (dir.agentName(m.id) ?? null) : (dir.memberById.get(m.id)?.name ?? null);
  const view = noticeView(message, {
    author: dir.authorName(message.author, message.meta),
    agentByHandle: () => null,
    nameOf,
    list: (names) => joinNames(names, t),
  });
  if (!view) return null;
  const first = join.members[0];
  const agent = first?.type === "agent" ? dir.anyAgent(first.id) : undefined;
  const mark = agent ? (
    fresh && join.kind === "joined" ? (
      <AgentSticker appearance={lookOf(agent)} mood="wave" playFor={WAVE_SECONDS} size={JOIN_FACE} />
    ) : (
      <AgentAvatar agentId={agent.id} name={agent.name} size="xs" />
    )
  ) : (
    // A person: the people mark, as other lines' icons (their initials would read as the line's first letter).
    <Icon name={join.kind === "joined" ? "personAdd" : "person"} size={14} />
  );
  return (
    <EventPill
      className="cn-pill"
      mark={mark}
      time={formatTime(i18n.language, message.createdAt)}
      data-message-id={message.id}
    >
      {/* Its plural form needs the count as a number. */}
      {t(
        view.key as "chat.notice.left",
        { ...view.values, count: Number(view.values.count) } as unknown as { who: string },
      )}
    </EventPill>
  );
}

/** The waving face in a join's pill: the size of the pill's other marks' faces. */
const JOIN_FACE = 18;

/** Under a reply that came at standard speed because Fast was refused (`meta.speedFallback`), with the way to the agent. */
export function SpeedFallbackLine({ agent }: { agent: Agent | undefined }) {
  const { t } = useTranslation();
  const openPanel = useOpenAgentPanel();
  return (
    <EventPill
      className="cn-pill cn-pill--part"
      mark={<Icon name="info" size={14} />}
      actions={
        openPanel && agent && seesDetails(agent) ? (
          <EventPillAction onClick={() => openPanel(agent.id)}>{t("chat.speedFallback.action")}</EventPillAction>
        ) : undefined
      }
    >
      {t("chat.speedFallback.text")}
    </EventPill>
  );
}

/** Under a reply that thought on another computer because the agent's own was full or away (`meta.spilled`). */
export function SpilledLine({ text }: { text: string }) {
  return (
    <EventPill className="cn-pill cn-pill--part" mark={<Icon name="computer" size={14} />}>
      {text}
    </EventPill>
  );
}

/** Who stopped a task, as its pill says it: the notice when there is one, else what the stopped reply knows. */
export interface StopWho {
  /** The notice the agent got (ADR 0128): who, their name, the reason, and "Dizer o motivo" for who stopped it. */
  notice?: StoppedNotice | null;
  /** When the notice came. */
  at?: string;
  /** Without a notice: the person in the reply's meta. */
  byUserId?: string | null;
  /** Without a notice: the agent that stopped it at that person's word (the right hand). */
  byAgentId?: string | null;
}

/**
 * A stopped task as one pill: "You stopped Ada" only for who stopped it, "Ana stopped Ada" for anyone else, "Lodi
 * stopped Ada" when the right hand did at someone's word (with the reason once said), its time, and its actions:
 * Continuar (`cont`, where the task can pick up again) and, for who stopped it (or asked for it) while it has no
 * reason, "Add a reason" opening a field under it; the agent reads the reason on its next turn. `fallback`: its words
 * when no person stopped it (the step limit, stuck, its cause). Under the stopped reply when it is here
 * (`run-canceled`), else in the notice's place.
 */
export function StopPill({
  agent,
  who,
  fallback,
  cont,
  channelId,
  className,
}: {
  agent: string;
  who: StopWho;
  fallback?: string | null;
  cont?: ReactNode;
  channelId: string;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  // Shown at once; the notice's own copy follows when the conversation hears of it.
  const [sent, setSent] = useState<string | null>(null);
  const notice = who.notice ?? null;
  const byUserId = notice?.byUserId || who.byUserId || null;
  const stopper = stopperOf({ byUserId, byAgentId: notice?.byAgentId || who.byAgentId }, me.user.id);
  const reason = notice?.reason ?? sent;
  const sentence =
    stopLine(t, agent, stopper, {
      agent: (id) => notice?.byAgentName || dir.agentName(id),
      person: (id) => notice?.byName || dir.memberById.get(id)?.name,
    }) ?? (byUserId || !fallback ? t("run.stopped") : fallback);
  // The person it was stopped for says why, also when the right hand did it at their word.
  const sayWhy = Boolean(notice) && byUserId === me.user.id && !reason && !asking;
  return (
    <EventPill
      className={cx("cn-pill", className)}
      mark={<PixelStop size={12} dim />}
      time={who.at ? formatTime(i18n.language, who.at) : undefined}
      actions={
        cont || sayWhy ? (
          <>
            {cont}
            {sayWhy && (
              <EventPillAction onClick={() => setAsking(true)}>{t("taskManager.stopped.sayWhy")}</EventPillAction>
            )}
          </>
        ) : undefined
      }
      below={
        notice && asking && !reason ? (
          <SayWhy
            runId={notice.runId}
            className="cn-stopped__why"
            autoFocus
            onCancel={() => setAsking(false)}
            onSent={(why) => {
              setSent(why);
              setAsking(false);
              void qc.invalidateQueries({ queryKey: keys.messages(org.id, channelId) });
            }}
          />
        ) : undefined
      }
    >
      {sentence}
      {reason && ` · ${t("taskManager.stopped.reason", { reason })}`}
    </EventPill>
  );
}

/**
 * The stopped tasks of a conversation: each notice by run, the runs whose stopped reply is drawn here, and the
 * stopped runs with nothing left to continue (`stopsMovedOn`).
 */
export interface StopsHere {
  notices: ReadonlyMap<string, { notice: StoppedNotice; at: string }>;
  replied: ReadonlySet<string>;
  movedOn: ReadonlySet<string>;
}

const StopsContext = createContext<StopsHere>({ notices: new Map(), replied: new Set(), movedOn: new Set() });
export const StopsProvider = StopsContext.Provider;

/**
 * One stop, one pill: a notice whose stopped reply is here (a saved reply that says it was canceled, or the run's live
 * block) is drawn in that reply's pill, never as a line of its own.
 */
export function stopsOf(
  messages: readonly Message[],
  live: readonly { runId: string; agentId: string; provisional?: boolean; goneAt?: number | null }[],
): StopsHere {
  const notices = new Map<string, { notice: StoppedNotice; at: string }>();
  const replied = new Set<string>(live.map((r) => r.runId));
  for (const m of messages) {
    const notice = stoppedNoticeOf(m.meta);
    if (notice) notices.set(notice.runId, { notice, at: m.createdAt });
    else if (m.author.type === "agent" && m.agentRunId && m.meta?.canceled) replied.add(m.agentRunId);
  }
  return {
    notices,
    replied,
    // At work for real: not a guess at who will answer, nor a block that ended and waits for its message.
    movedOn: stopsMovedOn(
      messages,
      live.filter((r) => !r.provisional && !r.goneAt).map((r) => r.agentId),
    ),
  };
}

/** The notice of the run a stopped reply belongs to, when the conversation has it. */
export const useStopNotice = (runId: string | null | undefined) => {
  const stops = useContext(StopsContext);
  return runId ? stops.notices.get(runId) : undefined;
};

/** Whether a stopped run's agent went on here (it works now, or wrote again): nothing left for "Continuar". */
export const useStopMovedOn = (runId: string | null | undefined) => useContext(StopsContext).movedOn.has(runId ?? "");

/** Whether a stopped task's notice has its reply's pill here, so draws nothing. */
export const useStopShownInReply = (runId: string) => useContext(StopsContext).replied.has(runId);

/** A stopped task's notice where its reply isn't in the conversation (stopped before it wrote): its pill alone. */
function StoppedLine({ message, notice }: { message: Message; notice: StoppedNotice }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  if (useStopShownInReply(notice.runId)) return null;
  const agent =
    message.author.type === "agent" ? dir.authorName(message.author, message.meta) : t("channel.unknownAgent");
  return (
    <div data-message-id={message.id}>
      <StopPill
        agent={agent}
        who={{ notice, at: message.createdAt }}
        channelId={message.channelId}
        className="cn-stopped"
      />
    </div>
  );
}

/**
 * "Pedir resposta" on what someone the agent doesn't answer wrote on GitHub: the agent answers them there, with this
 * person behind it. The line changes in place once the server has it; a refusal says why.
 */
function AnswerGitHub({ messageId }: { messageId: string }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <EventPillAction
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void api.chat
          .answerGitHub(org.id, messageId)
          .catch((error: unknown) => toast.show(errorText(t, error), "error"))
          .finally(() => setBusy(false));
      }}
    >
      {t("chat.notice.github.ask")}
    </EventPillAction>
  );
}

/**
 * The routine an agent's message answers (ADR 0053 §7): a small tag next to its name, "Rotina «X»",
 * that opens the routine's details in place (`DetailsLink`); with the report it answers loaded here, "Ver relatório" unfolds it
 * (the report's own line is folded into this message).
 */
export function RoutineTag({
  routine,
  report,
  open,
  onToggle,
}: {
  routine: RoutineReply;
  report: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <DetailsLink
        item={{ kind: "routine", id: routine.id }}
        className="msg-reminder msg-reminder--link"
        title={t("channel.routineTagTip")}
      >
        <Icon name="routines" size={14} />
        {t("channel.routineTag", { name: routine.name })}
      </DetailsLink>
      {report && (
        <button type="button" className="cn-line__toggle cn-report__toggle" aria-expanded={open} onClick={onToggle}>
          {open ? t("channel.routineReportHide") : t("channel.routineReport")}
        </button>
      )}
    </>
  );
}

/** A reminder's tile: the bell's red on the phone's tiles (its `TILE_COLORS`), in the agents' dither. */
const REMINDER_TILE = "#e0453a";

/** What a message's head opens (`MessageHead`): a routine's run, or a reminder (`forName` null: for the viewer). */
export type MessageHeadOf =
  | { kind: "routine"; routine: RoutineReply; report: { open: boolean; onToggle: () => void } | null }
  | { kind: "reminder"; routineId: string | null; forName: string | null };

/**
 * The top of a message a routine left, as the phone draws it (its `RoutineHead`): the routine's tile (Routines' own
 * indigo, in the agents' dither) as tall as its name's line and beside it, "Routine" under the name ("Routine · See the
 * report" when the run left one), then a hairline over the words. A reminder's opens the same way with the bell's red
 * tile, "Reminder" and whom it is for: its routine is named with its own words, which follow. A link stretched over the
 * whole head opens the routine in its details; "See the report" unfolds the report.
 */
export function MessageHead({ of }: { of: MessageHeadOf }) {
  const { t } = useTranslation();
  const routine = of.kind === "routine";
  const id = routine ? of.routine.id : of.routineId;
  const title = routine ? of.routine.name : t("channel.reminder");
  const kind = routine
    ? t("channel.routineKind")
    : of.forName
      ? t("channel.reminderFor", { name: of.forName })
      : t("channel.reminderForYou");
  const report = routine ? of.report : null;
  const name = <span className="msg-head__name">{title}</span>;
  return (
    <div className="msg-head">
      <RoleMark
        color={routine ? "indigo" : REMINDER_TILE}
        icon={routine ? "routines" : "bell"}
        size={20}
        className="msg-head__tile"
      />
      <span className="msg-head__words">
        {id ? (
          <DetailsLink
            item={{ kind: "routine", id }}
            className="msg-head__open"
            title={t(routine ? "channel.routineTagTip" : "channel.reminderTip")}
          >
            {name}
          </DetailsLink>
        ) : (
          name
        )}
        <span className="msg-head__kind">
          {kind}
          {report && (
            <>
              {" · "}
              <button type="button" className="msg-head__report" aria-expanded={report.open} onClick={report.onToggle}>
                {report.open ? t("channel.routineReportHide") : t("channel.routineReport")}
              </button>
            </>
          )}
        </span>
      </span>
    </div>
  );
}

/**
 * An integration app's message (ADR 0251): its name, the "App" tag, and the outside sender it passed on, if any. Never a
 * profile: an app is no member.
 */
export function AppAuthorTags({ name, sender }: { name: string; sender: string | null }) {
  const { t } = useTranslation();
  return (
    <>
      <span title={t("integrations.appTip", { name })}>{name}</span>
      <span className="msg-reminder">{t("integrations.badge")}</span>
      {sender && (
        <span className="msg-reminder" title={t("integrations.senderTip", { sender, name })}>
          {t("integrations.sender", { sender })}
        </span>
      )}
    </>
  );
}

/** A person's message sent through a connected AI app (ADR 0119): "via Claude", with the app's mark when known. */
export function AppViaTag({ via, person }: { via: AppVia; person: string }) {
  const { t } = useTranslation();
  const mark = via.brand ? APP_BRANDS[via.brand] : undefined;
  return (
    <span className="msg-reminder msg-via" title={t("apps.viaTip", { person, name: via.name })}>
      {mark ? <ProviderLogo id={mark} size="xs" /> : <Icon name="link" size={14} />}
      {t("apps.via", { name: via.name })}
    </span>
  );
}

/**
 * A person's message written on the outside chat surface (ADR 0187): a glyph before the message's time (`Message`'s
 * `mark`), named "via <surface>", or "forwarded via" for someone else's words they passed on.
 */
export function SurfaceViaMark({ via, person }: { via: SurfaceVia; person: string }) {
  const { t, i18n } = useTranslation();
  const surface = surfaceViaName(via.surface, useSurfaceLinks().data?.surface?.name, i18n.language);
  const kind = via.forwarded ? "forwarded" : "via";
  return (
    <span
      className="msg-via"
      role="img"
      aria-label={t(`surface.${kind}`, { surface })}
      title={t(`surface.${kind}Tip`, { person, surface })}
    >
      {via.forwarded ? <Icon name="quote" size={14} /> : <SurfaceMark name={via.surface} size={14} />}
    </span>
  );
}

/** The report a routine's message answers, unfolded under it (its words, as the notice had them). */
export function RoutineReport({ text }: { text: string }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  return (
    <div className="cn-report">
      <MessageBody body={text} resolveMention={dir.mentionName} mentionTone={dir.mentionTone} />
    </div>
  );
}
