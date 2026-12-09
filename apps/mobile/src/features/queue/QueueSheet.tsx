import {
  type ComputerDevice,
  type ComputerQueue,
  type QueueWaiting,
  type QueueWorking,
  useAiAccounts,
  useChannels,
  useDms,
  useMachineQueue,
  useMachines,
} from "@agenteschat/client";
import {
  durationText,
  nthText,
  type QueueNames,
  type QueueRow,
  queueAllStartedText,
  queueButtonText,
  queueFillText,
  queueLeftText,
  queuePurposeText,
  queueStartText,
  queueStatusText,
  queueView,
  queueWhereText,
} from "@agenteschat/client/lib/computer-queue";
import { SPILL_USES, type SpillUse, spillOfUse, spillUseOf } from "@agenteschat/client/lib/devices";
import { errorText } from "@agenteschat/client/lib/errors";
import { devicePlanName } from "@agenteschat/client/lib/no-ai";
import { type ReactNode, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut, LayoutAnimationConfig, LinearTransition } from "react-native-reanimated";
import {
  Button,
  CHROME_MAX_SCALE,
  Chip,
  Count,
  GroupedList,
  GroupedRow,
  Icon,
  IconButton,
  type IconName,
  PressScale,
  SHEET_X,
  SkeletonList,
  Text,
  useReducedMotion,
  useToast,
} from "@/ui";
import { BadgedBarButton } from "@/ui/headerActions";
import { router } from "@/ui/navigation";
import { useComputerSays, useWatchableComputer } from "../chat/DmComputerButton";
import { openComputer } from "../computer/AgentComputerRow";
import { StatusLine } from "../devices/parts";
import { useDeviceMutation, useDevices } from "../devices/queries";
import { chooseAction } from "../settings/parts";
import { AgentFace, OpensAgent } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useColors, useDirectory, useMeId, useNow, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { useSheet } from "../shared/SheetHost";
import { askToStop, useStopper } from "../task-manager/hooks";
import { StopButton } from "../task-manager/parts";
import { machineOfAgents, queuePlace } from "./logic";

/** The line of the computer these agents share (the first one's), live; nothing while none has a computer. */
export function useAgentsQueue(agentIds: readonly string[]) {
  const orgId = useOrgId();
  const machines = useMachines(orgId);
  const machineId = machineOfAgents(machines.data, agentIds);
  const queue = useMachineQueue(orgId, machineId);
  return { machineId, queue: queue.data ?? null };
}

/** Opens a computer's line in the screen's sheet, over the conversation; `computer` adds the way on to it. */
export function useOpenQueue() {
  const sheet = useSheet();
  return useCallback(
    (machineId: string, computer?: OpenComputerProps) =>
      sheet.open(<QueueSheet machineId={machineId} computer={computer} />),
    [sheet],
  );
}

/**
 * The conversation bar's way into the line while turns wait for the computer: the waiting icon with how many wait.
 * The bar sits outside the screen's sheet host, so the screen opens the sheet (`onPress`). On Android it is one of the
 * bar's icon buttons with the count in Material 3's badge on its icon (`BadgedBarButton`).
 */
export function QueueButton({
  queue,
  onPress,
  icon = "wait",
  says = "",
}: {
  queue: ComputerQueue;
  onPress: () => void;
  icon?: IconName;
  /** The agent's computer state a screen reader hears too (`useComputerSays`). */
  says?: string;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const label = says ? `${queueButtonText(t, queue)}, ${says}` : queueButtonText(t, queue);
  if (Platform.OS === "android")
    return (
      <BadgedBarButton count={queue.waiting.length} max={99}>
        <IconButton icon={icon} label={label} onPress={onPress} />
      </BadgedBarButton>
    );
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      style={styles.button}
    >
      {/* The count beside the icon, as the tasks' button beside it: a badge on a 20 pt icon covered it. */}
      <View style={styles.counted}>
        <Icon name={icon} size={18} color={c.ink2} />
        <Count value={queue.waiting.length} size={15} color={c.ink2} max={99} />
      </View>
    </PressScale>
  );
}

/** An agent's DM header while turns wait: the laptop with the count, saying what its computer says. */
export function DmQueueButton({ agentId, ...props }: { agentId: string; queue: ComputerQueue; onPress: () => void }) {
  return <QueueButton {...props} icon="laptop" says={useComputerSays(agentId)} />;
}

/**
 * A computer's line, as on the web's dialog: how full it is and when the next starts, "Working now" (every turn
 * running: what for, where, for how long, the time left) and "In line" (the order, who asked, the estimated start;
 * my own request marked "You go first"), and the rule that keeps it. What a turn is for, never its content; a row
 * opens its task and stops it for who may.
 */
export function QueueSheet({ machineId, computer }: { machineId: string; computer?: OpenComputerProps }) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const meId = useMeId();
  const q = useMachineQueue(orgId, machineId);
  const now = useNow(30_000);
  const words = useQueueWords();
  const { stopping, stop } = useStopper();
  const sheet = useSheet();
  const act: RowActions = {
    stopping,
    // Asked first, in the task's own alert (what it is and whose): the work it ends can't be taken back.
    stop: (runId) => {
      const view = q.data ? queueView(q.data, meId ?? "") : null;
      const row = view ? [...view.working, ...view.waiting].find((w) => w.runId === runId) : undefined;
      if (!row) return;
      askToStop(t, { runId }, queuePurposeText(t, row.purpose, words.names), words.agentName(row.agentId), stop);
    },
    open: (runId) => {
      sheet.close();
      router.push(`/task-manager/${runId}` as const);
    },
  };
  const reduced = useReducedMotion();
  if (!q.data) {
    return q.isError ? (
      <LoadFailed onRetry={() => void q.refetch()} />
    ) : (
      // Loading: the line's own rows (a face and two lines), at the sheet's edges as a list's rows, never a spinner.
      <View style={styles.bleed}>
        <SkeletonList rows={3} />
      </View>
    );
  }
  const view = queueView(q.data, meId ?? "");
  const allStarted = queueAllStartedText(t, view, now);
  const fill = queueFillText(t, view.working);
  // A turn that starts or ends while the sheet shows fades and the line closes up; the first look just shows.
  const motion = reduced ? {} : { entering: ROW_IN, exiting: ROW_OUT, layout: LinearTransition };
  return (
    <>
      <View accessible accessibilityRole="header" accessibilityLabel={t("queue.label", { name: q.data.name })}>
        <SheetTitle title={q.data.name} subtitle={queueStatusText(t, view, q.data)} />
      </View>
      <View style={styles.group}>
        {/* What fills the computer now beside the head, as "In line" says when all of it starts: on a line of its own
            it read as a loose sentence over the rows. */}
        <GroupHead title={t("queue.workingNow", { n: view.working.length })} aside={fill || null} />
        {view.working.length === 0 ? (
          <Text variant="small" tone="muted">
            {t("queue.nothingWorking")}
          </Text>
        ) : (
          <LayoutAnimationConfig skipEntering skipExiting>
            <View style={styles.rows}>
              {view.working.map((w) => (
                <Animated.View key={w.runId} {...motion}>
                  <WorkingRow row={w} words={words} now={now} act={act} />
                </Animated.View>
              ))}
            </View>
          </LayoutAnimationConfig>
        )}
      </View>
      {view.waiting.length > 0 ? (
        <View style={[styles.group, styles.nextGroup, { borderTopColor: c.line }]}>
          <GroupHead title={t("queue.inLine", { n: view.waiting.length })} aside={allStarted} />
          <LayoutAnimationConfig skipEntering skipExiting>
            <View style={styles.rows}>
              {view.waiting.map((w) => (
                <Animated.View key={w.runId} {...motion}>
                  <WaitingRow row={w} words={words} now={now} act={act} />
                </Animated.View>
              ))}
            </View>
          </LayoutAnimationConfig>
        </View>
      ) : null}
      <Text variant="caption" tone="faint" style={styles.rule}>
        {t("queue.rule")}
      </Text>
      <SpillHere machineId={machineId} />
      {computer ? <OpenComputer {...computer} /> : null}
    </>
  );
}

/**
 * "Your computers": my other computers, each with how it helps (`spillUseOf`): not at all, while this one is full or
 * away (`spill.own`), or first for my agents' work (`spill.first`). Nothing when I have none, or while an admin turned
 * devices' help off for the workspace.
 */
function SpillHere({ machineId }: { machineId: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const meId = useMeId();
  const toast = useToast();
  const devices = useDevices();
  const accounts = useAiAccounts(useOrgId()).data;
  const spill = useDeviceMutation((api, orgId, input: { id: string; use: SpillUse }) =>
    api.devices.updateComputer(orgId, input.id, { spill: spillOfUse(input.use) }),
  );
  const choose = (d: ComputerDevice) =>
    chooseAction(
      t("queue.spill.use.label", { name: d.name }),
      SPILL_USES.map((use) => ({
        label: t(`queue.spill.use.${use}`),
        checked: use === spillUseOf(d),
        onPress: () => {
          if (use !== spillUseOf(d))
            spill.mutate({ id: d.id, use }, { onError: (err) => toast({ title: errorText(t, err), icon: "x" }) });
        },
      })),
      t("common.cancel"),
    );
  const mine = (devices.data?.devices ?? []).filter(
    (d) => d.id !== machineId && d.ownerUserId === meId && d.machineKind === "connected" && !d.systemMode,
  );
  if (mine.length === 0 || devices.data?.devicesHelp === false) return null;
  const plan = (name: string | null) => (name ? t("queue.spill.plan", { plan: name }) : undefined);
  return (
    <View style={[styles.group, styles.nextGroup, { borderTopColor: c.line }]}>
      <GroupHead title={t("queue.spill.title")} />
      <GroupedList>
        {mine.map((d) => (
          <GroupedRow
            key={d.id}
            icon="laptop"
            label={d.name}
            below={<StatusLine status={d.status} />}
            belowText={plan(devicePlanName(t, accounts, d.id))}
            value={t(`queue.spill.use.${spillUseOf(d)}`)}
            menu
            disabled={spill.isPending}
            onPress={() => choose(d)}
          />
        ))}
      </GroupedList>
      <Text variant="caption" tone="faint">
        {t("queue.spill.text")}
      </Text>
    </View>
  );
}

interface OpenComputerProps {
  agentId: string;
  /** The conversation keeps its place before the computer covers it. */
  onOpen?: () => void;
}

/** "Open the computer", for whoever may watch the agent's computer (as the DM header's own button). */
function OpenComputer({ agentId, onOpen }: OpenComputerProps) {
  const { t } = useTranslation();
  const sheet = useSheet();
  if (!useWatchableComputer(agentId)) return null;
  return (
    <Button
      variant="secondary"
      size="sm"
      icon="laptop"
      label={t("queue.openComputer")}
      onPress={() => {
        sheet.close();
        onOpen?.();
        openComputer(agentId);
      }}
    />
  );
}

/** Names and places as this person knows them: agents and people by name, conversations they can see. */
function useQueueWords() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const meId = useMeId();
  const dir = useDirectory();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  return useMemo(() => {
    const names: QueueNames = {
      viewerId: meId ?? "",
      agent: (id) => dir.agentName(id),
      person: (id) => dir.memberById.get(id)?.name,
    };
    return {
      names,
      agentName: (id: string) => names.agent(id) ?? t("channel.unknownAgent"),
      line: (r: QueueWorking | QueueWaiting) =>
        [queuePurposeText(t, r.purpose, names), queueWhereText(t, queuePlace(r.where, channels.data, dms.data))].join(
          " · ",
        ),
    };
  }, [t, meId, dir, channels.data, dms.data]);
}

type Words = ReturnType<typeof useQueueWords>;

/** What a row does for who may: opens its task, stops it. */
interface RowActions {
  stopping: ReadonlySet<string>;
  stop: (runId: string) => void;
  open: (runId: string) => void;
}

function GroupHead({ title, aside }: { title: string; aside?: string | null }) {
  return (
    <View style={styles.head}>
      <Text variant="small" tone="ink" accessibilityRole="header" style={styles.headTitle}>
        {title}
      </Text>
      {aside ? (
        <Text variant="caption" tone="faint" numberOfLines={1} maxFontSizeMultiplier={CHROME_MAX_SCALE}>
          {aside}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A line of the sheet with its stop beside it: the stop square on its round plate (`compact`), on the row's first
 * line. With the word, the button took a third of the row: the time was pushed off the name and the second line
 * wrapped under it.
 */
function ActiveLine({
  row,
  act,
  children,
}: {
  row: { runId: string; canStop?: boolean };
  act: RowActions;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.active}>
      <View style={styles.grow}>{children}</View>
      {row.canStop ? (
        <View style={styles.stop}>
          <StopButton
            compact
            label={t("taskManager.actions.stop")}
            stopping={act.stopping.has(row.runId)}
            onPress={() => act.stop(row.runId)}
          />
        </View>
      ) : null}
    </View>
  );
}

function WorkingRow({
  row: w,
  words,
  now,
  act,
}: {
  row: QueueRow<QueueWorking>;
  words: Words;
  now: number;
  act: RowActions;
}) {
  const { t } = useTranslation();
  // How long it has run stays whole on its line ("35 s" broke after the number where the line wrapped).
  const elapsed = durationText(t, Math.max(0, now - Date.parse(w.startedAt))).replaceAll(" ", NBSP);
  return (
    <ActiveLine row={w} act={act}>
      <QueueLine
        agentId={w.agentId}
        working
        position={null}
        name={words.agentName(w.agentId)}
        line={`${words.line(w)} · ${elapsed}`}
        time={queueLeftText(t, w, now)}
        mine={w.mine}
        onOpen={w.canOpen ? () => act.open(w.runId) : undefined}
      />
    </ActiveLine>
  );
}

function WaitingRow({
  row: w,
  words,
  now,
  act,
}: {
  row: QueueRow<QueueWaiting>;
  words: Words;
  now: number;
  act: RowActions;
}) {
  const { t } = useTranslation();
  return (
    <ActiveLine row={w} act={act}>
      <QueueLine
        agentId={w.agentId}
        position={w.position}
        name={words.agentName(w.agentId)}
        line={words.line(w)}
        time={queueStartText(t, w, words.names.agent, now)}
        mine={w.mine}
        first={w.mine && w.people}
        onOpen={w.canOpen ? () => act.open(w.runId) : undefined}
      />
    </ActiveLine>
  );
}

/**
 * One turn, two lines: the agent's face and name, its place in line ("1º") and the time, then what for and where
 * (wrapping). `mine` highlights my own request; `first` (waiting, a person waits on it) also says "You go first".
 * `working`: the turn the computer runs now, its face in its aura (ADR 0084 §26).
 */
export function QueueLine({
  agentId,
  working = false,
  position,
  name,
  line,
  time,
  mine,
  first = false,
  onOpen,
}: {
  agentId: string;
  working?: boolean;
  position: number | null;
  name: string;
  line: string;
  time: string | null;
  mine: boolean;
  first?: boolean;
  /** The text opens the task. Beside the face, not around it: a press around it would hide its own from VoiceOver. */
  onOpen?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const nth = position !== null ? nthText(t, i18n.language, position) : null;
  return (
    <View style={[styles.row, mine && { backgroundColor: c.sunken }]}>
      <OpensAgent agentId={agentId}>
        <AgentFace agentId={agentId} size={20} live={false} mode={working ? "run" : "idle"} />
      </OpensAgent>
      <Pressable
        style={styles.text}
        onPress={onOpen}
        disabled={!onOpen}
        accessibilityRole={onOpen ? "button" : undefined}
        accessibilityHint={onOpen ? t("queue.openTask") : undefined}
        accessibilityLabel={[name, nth, line, first ? t("queue.youFirst") : null, time].filter(Boolean).join(", ")}
      >
        <View style={styles.l1}>
          <Text variant="small" tone="ink" numberOfLines={1} style={styles.name}>
            {name}
          </Text>
          {nth ? (
            <Text variant="caption" tone="faint" style={styles.nums} maxFontSizeMultiplier={CHROME_MAX_SCALE}>
              {nth}
            </Text>
          ) : null}
          {time ? (
            <Text variant="caption" tone="faint" numberOfLines={1} style={[styles.nums, styles.time]}>
              {time}
            </Text>
          ) : null}
        </View>
        <Text variant="footnote" tone={mine ? "ink2" : "muted"}>
          {line}
        </Text>
        {first ? (
          <View style={styles.first}>
            <Chip icon="person" label={t("queue.youFirst")} />
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

/** A no-break space. */
const NBSP = "\u00A0";
const ROW_IN = FadeIn.duration(160);
const ROW_OUT = FadeOut.duration(120);

const styles = StyleSheet.create({
  bleed: { marginHorizontal: -SHEET_X },
  button: { height: 40, borderRadius: 20 },
  counted: { flexGrow: 1, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10 },
  head: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 },
  headTitle: { fontWeight: "600", flexShrink: 1 },
  // 16 between groups, on each side of the line (the sheet's own gap is 12).
  group: { gap: 4 },
  nextGroup: { marginTop: 4, paddingTop: 16, borderTopWidth: StyleSheet.hairlineWidth },
  // The rows' 8 of padding bleeds past the group's edge: faces line up with the group title.
  rows: { marginHorizontal: -8, gap: 2 },
  // The face (20) on the first line (small, 20 tall).
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10, padding: 8, borderRadius: 10 },
  active: { flexDirection: "row", alignItems: "flex-start", gap: 4 },
  // The stop's plate (32) centered on the row's first line (20 tall, under the row's 8 of padding).
  stop: { marginTop: 2 },
  grow: { flex: 1, minWidth: 0 },
  text: { flex: 1, minWidth: 0 },
  l1: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 20 },
  name: { fontWeight: "600", flexShrink: 1 },
  nums: { fontVariant: ["tabular-nums"] },
  time: { marginLeft: "auto", paddingLeft: 8, flexShrink: 0 },
  first: { flexDirection: "row", marginTop: 4 },
  rule: { marginTop: 4 },
});
