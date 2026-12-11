import type { ReactNode } from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import type { AgentLookInput } from "@/agent/looks";
import { Icon, Text, useTheme } from "@/ui";

/*
 * The welcome's shared pieces (ADR 0264's addendum): every sheet has one frame, a sky at its top with someone standing
 * on its edge, then a line, a title and a lead, each 8 apart, the first 12 under the feet; the pictures drawn on the
 * sky are the app's own parts in small (a card, a notification, a bubble), never photographs.
 */

/** An agent as the welcome draws it: its look and its name (said to screen readers, and in the words). */
export interface ArrivalAgent {
  id: string;
  look: AgentLookInput;
  name: string;
}

/** A person as the photo draws them. */
export interface ArrivalPerson {
  name: string;
  photo: { uri: string; headers?: Record<string, string> } | null;
}

/**
 * The words under a sky: what stands over the title (a state, where they are), the title and its lead, 8 apart. The
 * sky's figures stand 8 over its edge (`SHEET_SKY_OVERLAP`) and the sheet's blocks are 12 apart: 8 more here puts the
 * first line 12 under their feet.
 */
export function Head({
  line,
  title,
  lead,
  style,
}: {
  line?: ReactNode;
  title: string;
  lead?: string;
  style?: ViewStyle;
}) {
  return (
    <View style={[styles.head, style]}>
      {line}
      <Text variant="title2" accessibilityRole="header" style={styles.center}>
        {title}
      </Text>
      {lead ? (
        <Text variant="small" tone="muted" style={styles.center}>
          {lead}
        </Text>
      ) : null}
    </View>
  );
}

/** A state said over the title ("✓ Team plan on"): the check and the words in the state's green. */
export function StatusLine({ text }: { text: string }) {
  const { colors } = useTheme();
  return (
    <View style={styles.status}>
      <Icon name="check" size={16} color={colors.ok} />
      <Text variant="footnote" tone="ok" style={styles.statusText}>
        {text}
      </Text>
    </View>
  );
}

/** A quiet line over the title (where and since when, which page of how many). */
export function Eyebrow({ text }: { text: string }) {
  return (
    <Text variant="footnote" tone="muted" style={styles.center}>
      {text}
    </Text>
  );
}

/** What someone on the sky says: a bubble on the raised surface, its words in ink. */
export function Bubble({ text, style }: { text: string; style?: ViewStyle }) {
  const { colors, shadows } = useTheme();
  return (
    <View style={[styles.bubble, { backgroundColor: colors.raised, boxShadow: shadows.e1 }, style]}>
      <Text variant="footnote">{text}</Text>
    </View>
  );
}

/** A part of the app drawn small on the sky: the raised surface, the cards' corner and a soft shadow. */
export function ArtCard({ children, style }: { children: ReactNode; style?: ViewStyle | ViewStyle[] }) {
  const { colors, shadows } = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: colors.raised, boxShadow: shadows.e1 }, style]}>{children}</View>
  );
}

/** A grey bar standing for a line of text in a picture. */
export function TextBar({ width, strong = false }: { width: number | `${number}%`; strong?: boolean }) {
  const { colors } = useTheme();
  return <View style={[styles.bar, { width, backgroundColor: strong ? colors.line2 : colors.line }]} />;
}

const styles = StyleSheet.create({
  head: { gap: 8, marginTop: 8 },
  center: { textAlign: "center" },
  status: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 },
  statusText: { fontWeight: "600" },
  bubble: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    maxWidth: 260,
  },
  card: { borderRadius: 16, overflow: "hidden" },
  bar: { height: 8, borderRadius: 4 },
});
