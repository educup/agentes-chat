import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { SHEET_GAP, SHEET_SKY_OVERLAP, SHEET_X, Sky } from "@/ui";
import { SHEET_TOP } from "@/ui/Sheet";

/**
 * A page of a welcome's sheet sized to what it holds (the system's questions, the tour): the sky from the sheet's very
 * top (under the grabber, into its round corners, so no gray shows at a corner) across its whole width, its picture
 * standing on the sky's edge, and the words under it on the sheet's margins, `SHEET_GAP` under the sky as in a sheet's
 * body (the AI's and the photo's sheets): the figures' feet never touch the first line. `art`: the sky's height under
 * the grabber's room. Made taller than it needs (a pager's pages are as tall as its tallest), the sky takes the rest,
 * so the words stay on the foot and no empty band opens under them; on a short phone the sky gives way first (down to
 * `MIN_ART`), never the words.
 */
export function SkyPage({ art, height, children }: { art: ReactNode; height: number; children: ReactNode }) {
  return (
    <View style={styles.page}>
      <View
        style={[styles.sky, { height: SHEET_TOP + height }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Sky surface="grouped" style={StyleSheet.absoluteFill} />
        <View style={styles.art}>{art}</View>
      </View>
      <View style={styles.words}>{children}</View>
    </View>
  );
}

/** The least of a page's sky its picture needs. */
const MIN_ART = 120;

const styles = StyleSheet.create({
  // Grows, never `flex: 1`: in a sheet sized to its content a zero basis would fold the page.
  page: { flexGrow: 1 },
  sky: { flexGrow: 1, flexShrink: 1, minHeight: SHEET_TOP + MIN_ART },
  // The picture under the grabber's room, its figures 8 over the sky's edge, on the words' side of the sheet.
  art: {
    flex: 1,
    marginTop: SHEET_TOP,
    marginBottom: -SHEET_SKY_OVERLAP,
    alignItems: "center",
    justifyContent: "flex-end",
    zIndex: 1,
  },
  words: { flexShrink: 0, paddingTop: SHEET_GAP, paddingHorizontal: SHEET_X, gap: 12 },
});
