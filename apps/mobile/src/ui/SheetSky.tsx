import type { AgentColorName } from "@agenteschat/ui/agent/engine";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Sky } from "@/sky/Sky";
import { SHEET_X } from "./rhythm";
import { SHEET_TOP } from "./Sheet";

/** How far what stands on a sheet's sky goes over its bottom edge: its feet on the words under it, as on the sign-in. */
export const SHEET_SKY_OVERLAP = 8;

/**
 * A sky at a sheet's top, out to the sheet's very edges: under the grabber and into the sheet's round corners, which
 * clip it, so no band of the sheet's gray shows beside it at a corner. First in a sheet's body (`useSheetBody`), whose
 * padding it takes back at the top and the sides. `height`: the sky under the grabber's room. What it holds (an agent,
 * the marks of what it joins) stands at its bottom, over the edge by `SHEET_SKY_OVERLAP`. Only a drawing: the sheet's
 * words say what it shows.
 */
export function SheetSky({
  height,
  color = "sky",
  children,
}: {
  height: number;
  color?: AgentColorName;
  children?: ReactNode;
}) {
  return (
    <View
      style={[styles.band, { height: SHEET_TOP + height }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Sky color={color} surface="grouped" style={StyleSheet.absoluteFill} />
      <View style={styles.stage}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  band: { marginTop: -SHEET_TOP, marginHorizontal: -SHEET_X },
  stage: { flex: 1, alignItems: "center", justifyContent: "flex-end", marginBottom: -SHEET_SKY_OVERLAP, zIndex: 1 },
});
