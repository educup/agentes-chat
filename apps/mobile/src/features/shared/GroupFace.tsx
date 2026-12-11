import { memo, useContext } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { RowGround } from "@/ui/Grouped";
import { AgentFace, Face } from "./Face";
import { cellPlace, groupCells } from "./group-face";
import { useColors } from "./hooks";

/** The most faces a group's face shows: four, or three and how many else. */
const FACES = 4;

/**
 * A conversation of several as one face: a personal workspace's group conversation (ADR 0159, amendment
 * of 2026-11-26) and, on the phone, every channel in place of a # (amendment of 2026-11-29). Its agents' own tiles
 * first, then its people's faces, in the box of one face (`groupCells`): two overlapping, the second ringed in what the
 * box stands on (`ring`), three as two over one, four as two by two, more as three and "+N". With no one, an empty tile
 * with the people mark. Still frames: it sits in lists and bars.
 * Each agent at work in it (`working`) wears its own aura, never one sign for the group (ADR 0084 §26).
 */
export const GroupFace = memo(function GroupFace({
  agentIds,
  personIds = [],
  count,
  size,
  tile,
  ring,
  working,
}: {
  /** Its agents, in the order they joined (the channel list's `agentIds`). */
  agentIds: readonly string[];
  /** Its people other than the viewer, in the order they joined (the channel list's `personIds`). */
  personIds?: readonly string[];
  /** How many it has in all, when the ids hold only the first ones. */
  count?: number;
  size: number;
  /**
   * The fill of the "+N" tile and of the empty one: the sunken tone, a step off a list's page, unless what it stands on
   * is in that tone (Android's bar, `ChannelPill`) and hands it one of its own.
   */
  tile?: string | undefined;
  /** What the box stands on, around a pair's second face (default its list row's ground, else the page's color). */
  ring?: string | undefined;
  /** Its agents at work now: their faces wear their aura. */
  working?: readonly string[] | undefined;
}) {
  const c = useColors();
  const ground = useContext(RowGround);
  // On Android the bar, sheets and lists all sit on surfaces as light as the sunken tone: the tonal fill is a step
  // off any of them.
  const fill = tile ?? (Platform.OS === "android" ? c.tonal : c.sunken);
  const members = [
    ...agentIds.map((id) => ({ type: "agent" as const, id })),
    ...personIds.map((id) => ({ type: "person" as const, id })),
  ];
  const total = Math.max(count ?? members.length, members.length);
  const shown = members.slice(0, total > FACES ? FACES - 1 : FACES);
  const more = total - shown.length;
  const box = { width: size, height: size };
  if (shown.length === 0)
    return (
      <View
        style={[styles.empty, box, { borderRadius: Math.round(size * 0.3), backgroundColor: fill }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Icon name="members" size={Math.round(size * 0.4)} color={c.faint} />
      </View>
    );
  const cells = shown.length + (more > 0 ? 1 : 0);
  const g = groupCells(cells, size);
  const { cell } = g;
  const place = (i: number) => {
    const at = cellPlace(g, i);
    return "padding" in at ? [styles.cell, at, { backgroundColor: ring ?? ground ?? c.bg }] : [styles.cell, at];
  };
  return (
    <View style={box} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {shown.map((m, i) => (
        <View key={`${m.type}:${m.id}`} style={place(i)}>
          {m.type === "agent" ? (
            <AgentFace agentId={m.id} size={cell} live={false} framed aura={working?.includes(m.id) ?? false} />
          ) : (
            <Face who={m} size={cell} live={false} />
          )}
        </View>
      ))}
      {more > 0 ? (
        <View style={place(cells - 1)}>
          <View
            style={[
              styles.more,
              { width: cell, height: cell, borderRadius: Math.round(cell * 0.3), backgroundColor: fill },
            ]}
          >
            <Text
              variant="caption"
              tone="muted"
              style={[styles.count, { fontSize: Math.max(9, Math.round(size * 0.22)) }]}
            >
              {`+${more}`}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  empty: { alignItems: "center", justifyContent: "center" },
  cell: { position: "absolute" },
  more: { alignItems: "center", justifyContent: "center" },
  count: { fontWeight: "600", fontVariant: ["tabular-nums"] },
});
