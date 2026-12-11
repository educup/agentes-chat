import {
  type Channel,
  channelsQuery,
  type Issue,
  type Message,
  useApi,
  useRoutineAction,
  useRoutineRun,
  type WorkView,
} from "@agenteschat/client";
import { managesAgent } from "@agenteschat/client/lib/audience";
import { relativeTime } from "@agenteschat/client/lib/format";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { handedFinished, heldBack } from "@agenteschat/client/lib/issues";
import {
  blockedText,
  handedLine,
  handedRows,
  nextUpdateLine,
  workLine,
  workPlanProgress,
  workWaitsOnPerson,
} from "@agenteschat/client/lib/long-work";
import { can } from "@agenteschat/client/lib/permissions";
import { type RoutineRunRef, routineRunLine, routineRunsOf } from "@agenteschat/client/lib/routine-run-line";
import { isRunAtWork } from "@agenteschat/client/lib/routine-view";
import { plainWords, talkCardFailedFoot, talkCardWorkFoot, talkStateOfWork } from "@agenteschat/client/lib/talk-line";
import { resolveLocale } from "@agenteschat/i18n/locale";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { createContext, type ReactNode, useCallback, useContext, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Alert, Pressable, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, haptics, Icon, IconButton, LineIcon, MESSAGE_CARD_X, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chatHref, consultationHref, routineHref } from "../links/logic";
import { AgentFace } from "../shared/Face";
import { useColors, useNow, useOrgId } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { ownsIn } from "../shared/owner";
import { tapHaptic, useSurface } from "../shared/parts";
import { StatusBadge } from "../shared/StatusBadge";
import { AgentTalkCard } from "./AgentTalkCard";
import { RowPartContext, useCardTop, useMessageCardFrame } from "./look";
import { useRowDirectory, useRowMeId } from "./row-data";

/** The conversation's list scrolls to one of its messages (false: it doesn't show it). */
export const JumpToMessageContext = createContext<((messageId: string) => boolean) | null>(null);

/** A live work's minutes move every half minute; a finished one's line barely needs the clock (`useNow`). */
const LIVE_TICK_MS = 30_000;
const STILL_TICK_MS = 3_600_000;

/** The phone's long-work line (ADR 0121), as the web's WorkLine: how it stands, its last update and its actions. */
function useLine(work: WorkView, inUpdatesThread = false) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const meId = useRowMeId();
  const dir = useRowDirectory();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const live = work.status === "live" || work.status === "queued";
  const now = new Date(useNow(live ? LIVE_TICK_MS : STILL_TICK_MS));
  const agent = dir.agentById.get(work.agentId);
  // As `mayStopRun` decides (who asked, the agent's owner, who manages it); the server has the last word, in a toast.
  const stop = useMutation({
    mutationFn: (runId: string) => api.agents.cancelRun(orgId, runId),
    // A failure's toast, in the failure's tone (the ×), as every refusal in the app.
    onError: () => toast({ title: t("work.stopFailed"), icon: "x" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", work.channelId] }),
  });
  const context = {
    locale: resolveLocale(i18n.language),
    now,
    meId,
    agentName: agent?.name ?? "",
    nameOf: (id: string) => dir.memberById.get(id)?.name ?? null,
    agentNameOf: (id: string) => dir.agentName(id),
    // Its owner, or one who holds the role that answers for it (ADR 0085, addendum of 2026-11-21).
    canStop: managesAgent(agent) || ownsIn(dir.memberById, meId, agent) || work.requestedByUserId === meId,
    inUpdatesThread,
  };
  const view = workLine(t, work, context);
  return { view, handed: () => handedLine(t, work, context), agentName: agent?.name ?? "", stop, t };
}

/** The work's thread, where its updates are, on the question it waits on. */
const threadHref = (work: WorkView) =>
  chatHref(work.channelId, work.threadId ?? work.anchorMessageId, work.question?.messageId);

/** At most this many actions under the line: one row at the default text size, never a ragged second one. */
const MAX_ACTIONS = 3;

/**
 * The work as a card that matches where it stands. In a message's body, the conversation's own card (as the tool
 * block's, the receipts' and the team checks': a hairline, radius 14, the cut corner) on the body's edges, off the part
 * above by the body's card gap (`useCardTop`). On a task's screen, the screen's card (radius 20 with the cut corner,
 * the raised surface and its lit top), as the work card over it; the screen places it. Its text and the plan under it
 * (`below`) share one column, 14 + mark 16 + 10 = 40 from the card's left edge; its actions are the card's foot in a
 * message (equal buttons under a hairline) and words in that column on a task's screen.
 */
function Line({
  work,
  onThread,
  onSee,
  below,
  inUpdatesThread,
  handed: asHanded,
}: {
  work: WorkView;
  onThread?: () => void;
  /** "Ver" on a hand-off still out: the two agents' talk, as the working line's. */
  onSee?: () => void;
  below?: ReactNode;
  inUpdatesThread?: boolean;
  /** Under the reply that handed it: "Handed to Atlas · working on it · step 3 of 5 · 2 min", Stop or the result. */
  handed?: boolean;
}) {
  const c = useColors();
  const surface = useSurface();
  const inBody = useContext(RowPartContext) !== null;
  const line = useLine(work, inUpdatesThread);
  const { stop, t } = line;
  const h = asHanded ? line.handed() : null;
  // Handed: no task, thread or repeated question on the line (the chip, the messages and the card below say them).
  const view = h ? { ...line.view, ...h, task: null, threadId: null, question: null, update: null } : line.view;
  const jump = useContext(JumpToMessageContext);
  // An icon per state, never a colored dot: the shape says it without the color.
  const mark =
    view.tone === "done"
      ? { icon: "check" as const, color: c.ok }
      : view.tone === "failed"
        ? { icon: "x" as const, color: c.danger }
        : view.tone === "stopped"
          ? { icon: "pause" as const, color: c.muted }
          : { icon: "clock" as const, color: c.warn };
  // Ver resultado: the report where it was asked, scrolled to when this conversation shows it.
  const seeResult = (messageId: string) => {
    if (!jump?.(messageId)) router.push(chatHref(work.channelId, work.homeThreadId));
  };
  // Priority when more than MAX_ACTIONS apply: stopping, then the result, the task, the thread; shown in reading order.
  const all: (WorkAction & { rank: number })[] = [];
  if (onThread && view.threadId) all.push({ key: "thread", rank: 3, label: t("work.openThread"), onPress: onThread });
  if (onSee) all.push({ key: "see", rank: 1, label: t("run.strip.see"), onPress: onSee });
  if (view.task) {
    const number = view.task.number;
    all.push({ key: "task", rank: 2, label: view.task.label, onPress: () => router.push(`/issues/${number}`) });
  }
  // A failed hand-off's report gives way to its line (`handedReportsShown`): its Ver is the two agents' talk.
  if (view.result && !(onSee && work.status === "failed")) {
    const messageId = view.result.messageId;
    all.push({ key: "result", rank: 1, label: view.result.label, onPress: () => seeResult(messageId) });
  }
  if (view.stop) {
    const runId = view.stop.runId;
    all.push({
      key: "stop",
      rank: 0,
      label: t("work.stop"),
      danger: true,
      disabled: stop.isPending,
      // Asked first, in the system's alert, as a task's stop: it ends work that can't be taken back.
      onPress: () =>
        Alert.alert(
          t("mobile.taskManager.stopTitle", { title: work.title }),
          t("mobile.taskManager.stopBody", agentGrammar(line.agentName)),
          [
            { text: t("common.cancel"), style: "cancel" },
            {
              text: t("taskManager.confirm.stop", { count: 1 }),
              style: "destructive",
              onPress: () => {
                haptics.firm();
                stop.mutate(runId);
              },
            },
          ],
        ),
    });
  }
  const kept = new Set(
    [...all]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, MAX_ACTIONS)
      .map((a) => a.key),
  );
  const actions = all.filter((a) => kept.has(a.key));
  // The state's words, the handed work's or the work's own, at the given size.
  const said = (variant: "small" | "caption") =>
    h ? (
      <>
        <Trans i18nKey="work.handed.lead" values={{ name: line.agentName }} components={[<Text key="face" />]} />
        {" · "}
        <Text
          variant={variant}
          style={[styles.bold, { color: h.tone === "working" ? c.agent : h.tone === "waiting" ? c.warn : c.ink }]}
        >
          {h.state}
        </Text>
        {h.facts.map((fact) => ` · ${fact}`).join("")}
      </>
    ) : (
      view.text
    );
  // At work, the agent's face in its aura is the line's mark (ADR 0084 §26); otherwise the state's own.
  const markOf = (variant: "small" | "footnote" | "caption", size: number) =>
    view.tone === "working" ? (
      <LineIcon variant={variant} size={size} mark>
        <AgentFace agentId={work.agentId} size={size} live={false} mode="run" />
      </LineIcon>
    ) : (
      <LineIcon variant={variant} name={mark.icon} size={size} color={mark.color} />
    );
  if (inBody) {
    // In a message, a second bubble of the turn (the message's fill, joined to it; the conversation's card in the other
    // looks): the agent at work on its face, what the work is ("Passado para o Atlas", or the agent's own long work
    // "Em segundo plano"), its state as a badge with its facts and the way to it ("Trabalhando · 5 min · Ver"); the
    // agent's own work adds its last update (or the question it waits on) and when the next one comes. Loose words
    // under the bubble read as small print; the bubble says it is part of what the agent said. Stop is the kit's round
    // button with the stop square, asked first; a tap on the card opens the work.
    const state = h ?? line.handed();
    const go = actions.filter((a) => !a.danger).sort((a, b) => a.rank - b.rank)[0];
    const halt = actions.find((a) => a.danger);
    const g = agentGrammar(line.agentName);
    const working = state.tone === "working";
    // Its state as a badge, as the web's line draws it; its facts and the way to it after it.
    const badgeTone =
      view.tone === "done" ? "done" : working ? "working" : state.tone === "waiting" ? "you" : "neutral";
    // A hand-off: after its badge, why it failed or its time alone, never a chain of dots (the chevron says Ver).
    const after = h ? (h.why ?? h.facts.at(-1) ?? "") : [...state.facts, go?.label].filter(Boolean).join(" · ");
    const title = h ? t("mobile.chat.handedTo", { name: g.name, context: g.context }) : t("mobile.chat.inBackground");
    // The agent's own work: what it last said (or asks), and when it says more.
    const detail = h ? null : (view.question?.text ?? view.update);
    const next = h || !working ? null : nextUpdateLine(t, work);
    return (
      <WorkBubble
        agentId={work.agentId}
        working={working}
        title={title}
        state={state.state}
        badgeTone={badgeTone}
        after={after}
        go={go}
        halt={halt}
        detail={detail ? { text: detail, asks: Boolean(view.question) } : null}
        next={next}
      />
    );
  }
  return (
    <View style={[styles.card, surface]} accessibilityRole="summary">
      <View style={styles.line}>
        {/* On the first line's reading middle. */}
        <View style={styles.mark}>{markOf("small", MARK)}</View>
        <View style={styles.body}>
          <Text variant="small" tone="ink2">
            {said("small")}
          </Text>
          {view.question ? (
            <Text variant="small" tone="ink" numberOfLines={2}>
              {view.question.text}
            </Text>
          ) : null}
          {view.update ? (
            <Text variant="small" tone="muted">
              {view.update}
            </Text>
          ) : null}
          {actions.length > 0 ? (
            <View style={styles.actions}>
              {actions.map((a) => (
                <Action key={a.key} action={a} />
              ))}
            </View>
          ) : null}
          {below}
        </View>
      </View>
    </View>
  );
}

/** One of the work's actions: what it says, what it does, and whether it stops the work (`danger`). */
interface WorkAction {
  key: string;
  label: string;
  onPress: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/**
 * A work's bubble in a message: the agent at work on its face, what the work is, its state as a badge with what comes
 * after it, Stop as the kit's round button (or the chevron of the tap's way in), and under a hairline what it last said
 * or asks and when it says more. The agent's own long work, a hand-off and a routine it started draw it.
 */
function WorkBubble({
  agentId,
  working,
  title,
  state,
  badgeTone,
  after,
  go,
  halt,
  detail,
  next,
}: {
  agentId: string;
  working: boolean;
  title: string;
  state: string;
  badgeTone: "done" | "working" | "you" | "neutral";
  after: string;
  go?: WorkAction;
  halt?: WorkAction;
  detail?: { text: string; asks: boolean } | null;
  next?: string | null;
}) {
  const c = useColors();
  const cardTop = useCardTop();
  const card = useMessageCardFrame();
  const dir = useRowDirectory();
  const agentColor = agentLook(dir.agentById.get(agentId)).color;
  const frame = [styles.handed, card.style];
  return (
    <View style={cardTop}>
      <Pressable
        onPress={go?.onPress}
        disabled={!go}
        accessibilityRole={go ? "button" : "summary"}
        {...(go ? { accessibilityHint: go.label } : {})}
        style={({ pressed }) => [frame, pressed && go && styles.pressed]}
      >
        <View style={styles.handedRow}>
          <AgentFace agentId={agentId} size={HANDED_FACE} live={false} mode={working ? "run" : "idle"} />
          <View style={styles.handedWords}>
            <Text variant="cardTitle" numberOfLines={1}>
              {title}
            </Text>
            <View style={styles.handedState}>
              <StatusBadge text={state} tone={badgeTone} color={agentColor} />
              {after ? (
                <Text variant="footnote" numberOfLines={1} style={[styles.shrink, { color: c.muted }]}>
                  {after}
                </Text>
              ) : null}
            </View>
          </View>
          {halt ? (
            // Stop as the kit's round button with the stop square, centred on the bubble's row: a word there took the
            // room the state's words needed and sat off their middle.
            <IconButton icon="stop" small label={halt.label} disabled={halt.disabled} onPress={halt.onPress} />
          ) : go ? (
            <Icon name="right" size={16} color={c.faint} />
          ) : null}
        </View>
        {detail || next ? (
          <View style={[styles.handedDetail, { borderTopColor: c.line }]}>
            {detail ? (
              <Text variant="small" tone={detail.asks ? "ink" : "ink2"} numberOfLines={3}>
                {detail.text}
              </Text>
            ) : null}
            {next ? (
              <Text variant="footnote" tone="faint">
                {next}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

/**
 * Under the reply of an agent that started one of its routines (`meta.routineRuns`): each run's bubble, as its own
 * long work's. The routine works in its own room (ADR 0053 §4), so this is all the conversation sees of it until it
 * reports: the face in its aura while it works, the routine's name, its state and time, Stop for who manages the
 * routine (asked first), and a tap that opens the result once it reported, else the routine.
 */
export function RoutineRunLines({ message }: { message: Message }) {
  return routineRunsOf(message.meta).map((ref) => <RoutineRunBubble key={ref.runId} routineRef={ref} />);
}

function RoutineRunBubble({ routineRef }: { routineRef: RoutineRunRef }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const dir = useRowDirectory();
  const jump = useContext(JumpToMessageContext);
  const { routine, run } = useRoutineRun(orgId, routineRef);
  const stop = useRoutineAction(orgId);
  const toast = useToast();
  const atWork = run ? isRunAtWork(run.status) : false;
  const now = useNow(atWork ? LIVE_TICK_MS : STILL_TICK_MS);
  if (!routine || !run) return null;
  const line = routineRunLine(t, run, now, (id) => dir.memberById.get(id)?.name ?? null);
  const result = line.result;
  const agentName = dir.anyAgent(routine.agentId)?.name ?? "";
  const go: WorkAction = result
    ? {
        key: "result",
        label: t("work.result"),
        // Scrolled to when this conversation shows it, else opened where it is.
        onPress: () => {
          if (!jump?.(result.messageId)) router.push(chatHref(result.channelId, result.threadId, result.messageId));
        },
      }
    : { key: "routine", label: t("channel.routineTagTip"), onPress: () => router.push(routineHref(routine.id)) };
  const halt: WorkAction | undefined =
    line.atWork && routine.canManage
      ? {
          key: "stop",
          label: t("work.stop"),
          danger: true,
          disabled: stop.isPending,
          // Asked first, in the system's alert, as a task's stop: it ends work that can't be taken back.
          onPress: () =>
            Alert.alert(
              t("mobile.taskManager.stopTitle", { title: routine.name }),
              t("mobile.taskManager.stopBody", agentGrammar(agentName)),
              [
                { text: t("common.cancel"), style: "cancel" },
                {
                  text: t("taskManager.confirm.stop", { count: 1 }),
                  style: "destructive",
                  onPress: () => {
                    haptics.firm();
                    stop.mutate(
                      { type: "stop", id: routine.id },
                      { onError: () => toast({ title: t("work.stopFailed"), icon: "x" }) },
                    );
                  },
                },
              ],
            ),
        }
      : undefined;
  const working = line.tone === "working";
  const badgeTone = line.tone === "done" ? "done" : working ? "working" : line.tone === "waiting" ? "you" : "neutral";
  return (
    <WorkBubble
      agentId={routine.agentId}
      working={working}
      title={t("channel.routineTag", { name: routine.name })}
      state={line.state}
      badgeTone={badgeTone}
      after={line.facts.join(" · ")}
      go={go}
      halt={halt}
    />
  );
}

/** The status mark beside the line, on its first line's middle (the work's card on a task's screen). */
const MARK = 16;
/** A work's bubble in a message: the agent's face, as large as the faces of the conversation's other cards. */
const HANDED_FACE = 40;

/** A state's words opening a line ("pronto em 1 min" → "Pronto em 1 min"). */

/** One action in words, on a task's screen: neutral, the stop in the danger color. */
function Action({ action: a }: { action: WorkAction }) {
  const c = useColors();
  return (
    // 44 tall to the finger; across, no more than the gap to the next action.
    <Pressable
      onPress={a.onPress}
      disabled={a.disabled}
      accessibilityRole="button"
      hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
      style={({ pressed }) => pressed && styles.pressed}
    >
      <Text variant="small" style={[styles.action, { color: a.disabled ? c.faint : a.danger ? c.danger : c.ink }]}>
        {a.label}
      </Text>
    </Pressable>
  );
}

/**
 * Under the agent's "Vou cuidar disso": the work's line. Abrir thread only where nothing else opens it: not under a
 * root whose thread link shows (`threaded`), unless it waits on someone, nor inside that thread, where its updates
 * are the messages under it and the line doesn't repeat the last one.
 */
export function MessageWorkLine({ message, threaded }: { message: Message; threaded?: boolean }) {
  const { thread } = useLocalSearchParams<{ thread?: string }>();
  const work = message.longWork;
  if (!work) return null;
  const inside = thread === (work.threadId ?? work.anchorMessageId);
  const hidden = inside || (threaded && !workWaitsOnPerson(work));
  return (
    <Line work={work} inUpdatesThread={inside} onThread={hidden ? undefined : () => router.push(threadHref(work))} />
  );
}

/**
 * Under the reply of the agent that handed work over: one talk card per hand-off ("Ada › Atlas", what was handed, its
 * state while it says something), and two or more that failed for one reason as one card ("Ada ›
 * Atlas e Rio", red, why read to a screen reader) whose tap lists each one's card. A tap on a card opens the two
 * agents' conversation. Their end is said here alone: the helper's report and the answer's notice give way to it
 * (`handedReportsShown`, `placeConsults`).
 */
export function HandedWorkLines({ message, works }: { message: Message; works: readonly WorkView[] }) {
  const { t } = useTranslation();
  const meId = useRowMeId();
  const [open, setOpen] = useState<string | null>(null);
  const askerId = message.author.id ?? "";
  const one = (w: WorkView) => {
    const talk = w.handedBy?.consultationId;
    const state = talkStateOfWork(w, meId);
    return (
      <AgentTalkCard
        key={w.id}
        askers={[w.handedBy?.agentId ?? askerId]}
        asked={[w.agentId]}
        working={state?.tone === "working" && w.status === "live" && w.state === "working" ? [w.agentId] : []}
        question={plainWords(w.title) || null}
        foot={talkCardWorkFoot(t, state)}
        onOpen={talk ? () => router.push(consultationHref(talk, message.channelId)) : undefined}
      />
    );
  };
  return (
    <>
      {handedRows(t, works).map((row) => {
        if (row.kind === "one") return one(row.work);
        const id = row.works[0]?.id ?? "";
        return (
          <AgentTalkCard
            key={id}
            askers={[askerId]}
            asked={row.works.map((w) => w.agentId)}
            foot={talkCardFailedFoot(t)}
            hint={row.text}
            onOpen={() => setOpen((o) => (o === id ? null : id))}
            below={open === id ? row.works.map(one) : undefined}
          />
        );
      })}
    </>
  );
}

/** On a task's screen: the work's line and the agent's plan. */
export function IssueWorkLine({ issue, style }: { issue: Issue; style?: StyleProp<ViewStyle> }) {
  const { t } = useTranslation();
  const c = useColors();
  const work = issue.backgroundWork;
  const blocked = blockedText(t, issue.blocked);
  if (work?.how === "handed")
    return <HandedWork work={work} finished={handedFinished(issue)} style={[styles.block, style]} />;
  if (!work && !blocked) return null;
  const progress = work ? workPlanProgress(work) : null;
  return (
    <View style={[styles.block, style]}>
      {/* A state is its words in the state's color, never a label on a tinted plate. */}
      {blocked ? (
        <Text variant="small" style={[styles.blocked, { color: c.warn }]}>
          {blocked}
        </Text>
      ) : null}
      {work ? (
        <Line
          work={work}
          onThread={() => router.push(threadHref(work))}
          below={
            progress ? (
              <View style={styles.plan}>
                <Text variant="cardKind">
                  {t("work.plan")} · {t("work.planProgress", progress)}
                </Text>
                {work.plan.map((p) => (
                  <View key={p.id} style={styles.step}>
                    <LineIcon
                      name={p.state === "done" ? "check" : p.state === "doing" ? "bolt" : "circle"}
                      size={15}
                      color={p.state === "done" ? c.ok : p.state === "doing" ? c.agent : c.faint}
                      variant="small"
                    />
                    <Text variant="small" tone={p.state === "todo" ? "muted" : "ink2"} style={styles.grow}>
                      {p.text}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null
          }
        />
      ) : null}
    </View>
  );
}

/**
 * A handed task's work on its screen, as the web's box: its line while it works; its question with Answer (full width)
 * when it waits on the reader, which opens the card where it was asked; once done with every criterion met, who finished
 * it, when, who handed it and the first line of what came of it.
 */
function HandedWork({ work, finished, style }: { work: WorkView; finished: boolean; style?: StyleProp<ViewStyle> }) {
  const { t, i18n } = useTranslation();
  const dir = useRowDirectory();
  const surface = useSurface();
  if (work.status === "done") {
    if (!finished) return null;
    const name = dir.agentName(work.agentId) ?? t("channel.unknownAgent");
    const by = work.handedBy ? dir.agentName(work.handedBy.agentId) : null;
    const when = relativeTime(t, i18n.language, work.finishedAt ?? work.startedAt);
    return (
      <View style={[style, styles.done, surface]}>
        <Text variant="cardTitle">{t("issues.work.finishedTitle", { name })}</Text>
        <Text variant="footnote" tone="muted">
          {by ? t("issues.work.finishedMeta", { when, name: by }) : when}
        </Text>
        {work.result ? (
          <Text variant="small" tone="ink2">
            {work.result.text}
          </Text>
        ) : null}
      </View>
    );
  }
  const asked = work.state === "waiting_input" ? work.question : null;
  return (
    <View style={style}>
      <Line work={work} handed />
      {asked ? (
        <View style={styles.ask}>
          <Text variant="small" tone="ink">
            {asked.text}
          </Text>
          <Button
            variant="primary"
            wide
            label={t("issues.work.answer")}
            onPress={() => router.push(chatHref(work.channelId, work.homeThreadId, asked.messageId))}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Mostrar para todos, for the task's "…" menu: a card a DM or a private channel holds back, for who may show it to the
 * whole workspace (who asked for the work, its creator, an admin). Null when it isn't held back or isn't yours to show.
 */
export function useShareWork(issue: Issue): { share: () => void; pending: boolean } | null {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const meId = useRowMeId();
  const admin = can(useOrg().org, "manage_agents");
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  // Only whether its conversation holds it back, from the channel list: the list is read again for any message.
  const channelId = issue.channelId;
  const holds = useCallback((all: Channel[]) => heldBack({ channelId }, all), [channelId]);
  const held = useQuery({ ...channelsQuery(api, orgId), select: holds }).data === true;
  const share = useMutation({
    mutationFn: () => api.issues.share(orgId, issue.id),
    onSuccess: () => {
      toast({ title: t("work.shared"), icon: "check" });
      void qc.invalidateQueries({ queryKey: ["org", orgId, "issues"] });
    },
    onError: () => toast({ title: t("work.shareFailed"), icon: "x" }),
  });
  const work = issue.backgroundWork;
  const mayShare =
    !work ||
    work.requestedByUserId === meId ||
    (issue.createdBy.type === "person" && issue.createdBy.id === meId) ||
    admin;
  if (!held || !mayShare) return null;
  return {
    share: () => {
      tapHaptic();
      share.mutate();
    },
    pending: share.isPending,
  };
}

const styles = StyleSheet.create({
  // The app's card: radius 20 with the cut corner.
  card: { borderRadius: 20, borderTopLeftRadius: 6 },
  // The mark and the words: text at 14 + 16 + 10 = 40 from the card's left edge.
  line: { flexDirection: "row", gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  // A work's bubble: the face, its two lines and the stop (or the chevron) on one row, as wide as the column allows;
  // the agent's own work's last update under a hairline.
  handed: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    minWidth: 240,
    paddingVertical: 10,
    paddingHorizontal: MESSAGE_CARD_X,
    // Outside a bubble group, the cards' hairline (the frame takes it off in one).
    borderWidth: StyleSheet.hairlineWidth,
  },
  // As wide as its words (the bubble grows with them up to the column), shrinking only when the column runs out: with
  // no width of its own (`flex: 1`) the bubble stayed at its least and cut the words that had room.
  handedRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  handedWords: { flexShrink: 1, flexGrow: 1, minWidth: 0, gap: 1 },
  // The last update on the words' column's full width, under a hairline, as the card's second part.
  handedDetail: {
    gap: 4,
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  handedState: { flexDirection: "row", alignItems: "center", gap: 4 },
  shrink: { flexShrink: 1 },
  mark: { width: 16, alignItems: "center" },
  body: { flex: 1, minWidth: 0, gap: 4 },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 4, marginTop: 4 },
  action: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
  flipped: { transform: [{ rotate: "180deg" }] },
  block: { gap: 12 },
  blocked: { fontWeight: "600" },
  // Under the actions, on the card's text column.
  plan: { gap: 6, marginTop: 8 },
  step: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  done: { gap: 4, padding: 14, borderRadius: 20 },
  ask: { gap: 10, marginTop: 10 },
});
