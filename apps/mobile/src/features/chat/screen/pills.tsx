import type { DirectMessage, LiveConsult, LiveRun, RosterMember, RunConsultation } from "@agenteschat/client";
import { activityVerb } from "@agenteschat/client/lib/activity";
import { capitalize } from "@agenteschat/client/lib/format";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import { LivePause } from "@/agent/live";
import { markChatOpening, PERF_BENCH } from "@/lib/perf-bench";
import { Icon, type IconName } from "@/ui";
import { AgentFace, Face } from "../../shared/Face";
import { GroupFace } from "../../shared/GroupFace";
import { useColors, useDirectory } from "../../shared/hooks";
import { useDmStatusLine } from "../../status/hooks";
import { HeaderPill, LEAD_AURA, LEAD_RADIUS } from "../HeaderPill";
import { workingEntries } from "../logic";
import { useValueOf, type ValueStore } from "./hooks";
import { useLineConsults } from "./work-line";

/** "Revisor, Dev" for a screen reader, or just "Revisor" while there is no role or status (never "Revisor, ."). */
export const who = (name: string, status: string) => (status ? `${name}, ${status}` : name);

/** What every header pill of a conversation is handed: its presses keep their identity (`useLatest`). */
interface PillHands {
  onPress: () => void;
  /** Our counted views' width first in the bar's buttons (`pillRoom`, and a pane's bar's room). */
  leadRoom: number;
  /**
   * The bar's items on each side (`HeaderPill`'s `sides`): iOS's own bar holds one a side, the back button and "…",
   * so it stands every conversation's pill in the middle of the screen.
   */
  sides?: { left: number; right: number } | undefined;
  /** The conversation switcher ("Switch conversation"). */
  onHold: () => void;
  holdHint: string;
}

/**
 * The pills in the header (`HeaderPill`), each on its own: the header shows them outside the screen, and the
 * conversation redrawing (an agent's step, someone typing) handed the header a new element each time. Each redraws
 * when what it shows changes.
 */
export const ThreadPill = memo(function ThreadPill({
  title,
  subtitle,
  label,
  icon = "reply",
  ...hands
}: PillHands & {
  title: string;
  subtitle: string | undefined;
  label: string;
  extraActions: number;
  /** Its mark: a thread's reply, a code session's code (ADR 0215), whose pill opens its code. */
  icon?: IconName;
}) {
  if (PERF_BENCH) markChatOpening("pill");
  const c = useColors();
  const lead = useMemo(() => <Icon name={icon} size={18} color={c.muted} />, [c.muted, icon]);
  return <HeaderPill lead={lead} title={title} subtitle={subtitle} label={label} {...hands} />;
});

/**
 * A DM's pill: who it is with and how they are (ADR 0084), an agent's presence and what it does (its step, from its
 * runs here and the questions it asks), a person's line. The face moves only while the screen shows:
 * the header is drawn outside the screen's pause (`FocusLive`), and it moved under every screen pushed over it.
 * The agent's face wears its aura while any of its tasks works (`aura`) or it works here, and its "working" badge goes:
 * one sign of work on a face, as in the lists, on every bar (ADR 0084 §26). Its face (a person's too) is round, in its
 * sky, with its aura round around it, so both follow the pill's curve (`LEAD_RADIUS`, `LEAD_AURA`), in a frame the
 * face keeps as the aura comes and goes.
 */
export const DmPill = memo(function DmPill({
  name,
  withType,
  withId,
  agentId,
  says,
  roleLine,
  runs,
  consults,
  consultData,
  far,
  quietBelow,
  extraActions,
  inView,
  aura,
  ...hands
}: PillHands & {
  name: string;
  withType: DirectMessage["with"]["type"];
  withId: string;
  /** An agent's DM: the agent. */
  agentId: string | null;
  /** Its own line (not a thread of the DM, whose pill shows while the thread loads). */
  says: boolean;
  /** An agent's role, or the right hand's line: what shows while it says nothing more. */
  roleLine: string | undefined;
  runs: LiveRun[];
  consults: LiveConsult[];
  consultData: RunConsultation[] | undefined;
  /** More than a screen above the end (`far`) with nothing new below (`quietBelow`): only the face stays. */
  far: ValueStore<boolean>;
  quietBelow: boolean;
  extraActions: number;
  inView: boolean;
  /** Any of the agent's tasks at work here or elsewhere (ADR 0128): its face wears its aura, as at work here. */
  aura: boolean;
}) {
  // Measuring builds only: the bar draws the pill in its own pass, right after the screen's commit (`perf-bench`).
  if (PERF_BENCH) markChatOpening("pill");
  const { t, i18n } = useTranslation();
  const c = useColors();
  const dir = useDirectory();
  const lineConsults = useLineConsults(consults, consultData);
  // An agent's DM while it works: the pill's quiet line says what it does (its current step).
  const doing = useMemo(() => {
    if (!agentId || !says) return null;
    const entry = workingEntries(runs, lineConsults, (id) => dir.liveAgentName(id) ?? "").find(
      (e) => e.type === "agent" && e.id === agentId,
    );
    if (!entry) return null;
    return capitalize(activityVerb(t, entry.activity), i18n.language);
  }, [agentId, says, runs, lineConsults, dir.liveAgentName, t, i18n.language]);
  const line = useDmStatusLine(says ? { type: withType, id: withId } : null, doing, agentId ? roleLine : undefined);
  const isFar = useValueOf(far);
  const busy = Boolean(doing);
  // The presence badge's ring is what the face stands on: the pill's glass on iOS, the bar itself on Android (its
  // opaque band, in the bars' tone).
  const ring = Platform.OS === "android" ? c.chrome : c.glassSolid;
  // The aura comes and goes with the agent's work, here at the start and end of each reply.
  const glowing = Boolean(agentId) && (aura || busy);
  const lead = useMemo(() => {
    if (!agentId)
      return (
        <Face who={{ type: withType, id: withId }} size={32} live={false} presence ring={ring} radius={LEAD_RADIUS} />
      );
    // Sized for the pill's curve, the face keeps one frame whether it wears its aura or not (`auraSize`, `inAura`):
    // its aura and its "working" badge come and go in it, and it is never made anew.
    const face = (
      <AgentFace
        agentId={agentId}
        size={32}
        framed
        radius={LEAD_RADIUS}
        mode={busy ? "run" : "idle"}
        presence
        ring={ring}
        live={inView}
        aura={glowing}
        auraSize={LEAD_AURA}
      />
    );
    // The bar draws the pill outside the screen's pause (`FocusLive`): the aura holds still while it doesn't show.
    // Always in the pause, aura or not, so the pause itself never comes and goes around the face.
    return <LivePause paused={!inView}>{face}</LivePause>;
  }, [agentId, busy, ring, inView, glowing, withType, withId]);
  return (
    <HeaderPill
      lead={lead}
      title={name}
      subtitle={line ?? doing ?? roleLine}
      working={busy}
      collapsed={isFar && quietBelow}
      extraActions={extraActions}
      label={
        agentId
          ? t("mobile.chat.headerAgent", { who: who(name, line ?? doing ?? roleLine ?? "") })
          : t("mobile.chat.headerChannel", { who: who(name, line ?? "") })
      }
      {...hands}
    />
  );
});

/**
 * A channel's pill: its name, how many are in it and the first faces; a tap opens who is in it. A personal workspace's
 * group conversation (`group`, ADR 0159) leads with its agents as its face, where a DM's face is, and has no faces after
 * its name. Plain glass: the sky is an agent's, and a channel is no one agent's (one of its agents' colors read as a
 * stray tint behind the faces).
 */
export const ChannelPill = memo(function ChannelPill({
  title,
  subtitle,
  label,
  group,
  roster,
  extraActions,
  locked = false,
  ...hands
}: PillHands & {
  title: string;
  subtitle: string | undefined;
  /** A private channel: a lock where a public one has its #. */
  locked?: boolean;
  label: string;
  group: { agentIds: string[]; count: number } | null;
  roster: RosterMember[] | undefined;
  extraActions: number;
}) {
  if (PERF_BENCH) markChatOpening("pill");
  const c = useColors();
  // A group's "+N" and empty tiles take the sunken tone, which in light is the bars' tone too: on Android's opaque bar
  // they take the tonal step off it instead, as the kit's fills on a bar do.
  const tile = Platform.OS === "android" ? c.tonal : undefined;
  // A pair's second face is ringed in what the pill stands on, as the DM's presence badge is.
  const ring = Platform.OS === "android" ? c.chrome : c.glassSolid;
  const lead = useMemo(
    () =>
      group ? (
        <GroupFace agentIds={group.agentIds} count={group.count} size={32} tile={tile} ring={ring} />
      ) : (
        <Icon name={locked ? "lock" : "hash"} size={18} color={c.muted} />
      ),
    [c.muted, group, tile, ring, locked],
  );
  const trailing = useMemo(
    () =>
      !group && roster && roster.length > 0 ? (
        <View style={styles.faces}>
          {roster.slice(0, 3).map((r, i) => (
            // Every face the same size and shape box, ringed in the pill's glass: an agent in its tile
            // (its body alone stood lower than a person's circle), a person in a circle.
            <View
              key={`${r.type}:${r.id}`}
              style={[
                styles.pillFace,
                i > 0 && styles.pillOverlap,
                { borderColor: c.glassSolid },
                r.type !== "agent" && styles.round,
              ]}
            >
              <Face who={r} size={20} live={false} />
            </View>
          ))}
        </View>
      ) : undefined,
    [group, roster, c.glassSolid],
  );
  return (
    <HeaderPill
      lead={lead}
      title={title}
      subtitle={subtitle}
      trailing={trailing}
      extraActions={extraActions}
      label={label}
      {...hands}
    />
  );
});

const styles = StyleSheet.create({
  pillFace: { borderWidth: 2, borderRadius: 8 },
  pillOverlap: { marginLeft: -6 },
  faces: { flexDirection: "row" },
  round: { borderRadius: 12 },
});
