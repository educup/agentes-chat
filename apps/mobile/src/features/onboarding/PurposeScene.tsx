import { type PurposeKind, SCENE_COLOR, SCENE_FACES, type SceneFace } from "@agenteschat/client/lib/purpose-scene";
import { Image, Platform, StyleSheet, View } from "react-native";
import { AgentAvatar } from "@/agent/AgentAvatar";
import { PersonAvatar } from "@/agent/PersonAvatar";
import type { PhotoSource } from "@/lib/photo";
import { Sky } from "@/sky/Sky";
import { useTheme } from "@/ui";

/** A pixel portrait of someone on the team (anyone), as the web's. */
const TEAMMATE = require("../../../assets/images/onboarding-teammate.jpg");

/** The strip's height: a row of faces on a band of sky, the tile's whole width. */
export const STRIP_H = 96;
/** The faces on it. */
const FACE = 40;
/** Between the faces. */
const FACE_GAP = 12;
/**
 * The tile's padding around the strip, and the strip's corner: the tile's own less that padding, so the two corners
 * run parallel (the tile is 14 on iOS, Material's 12 on Android).
 */
export const PURPOSE_PAD = 8;
const STRIP_RADIUS = (Platform.OS === "android" ? 12 : 14) - PURPOSE_PAD;

const present = (f: SceneFace | undefined): f is SceneFace => f !== undefined;

/**
 * Who each answer brings, from the web's own drawing (`SCENE_FACES`) in a row: for me, you and two of your agents; for
 * a team, you, someone on the team and two agents.
 */
const ROW: Record<PurposeKind, readonly SceneFace[]> = {
  personal: [SCENE_FACES.personal[0], SCENE_FACES.personal[1], SCENE_FACES.personal[3]].filter(present),
  team: [SCENE_FACES.team[0], SCENE_FACES.team[2], SCENE_FACES.team[1], SCENE_FACES.team[3]].filter(present),
};

/**
 * The drawing of an answer to "what will you use agentes.chat for?" (ADR 0159) as a wide strip across its tile: the
 * people and agents it brings, side by side on the answer's own sky (the web's horizon colors). The answer not chosen
 * rests: its agents sleep. Decorative: the tile's words say it.
 */
export function PurposeStrip({
  kind,
  chosen,
  you,
}: {
  kind: PurposeKind;
  chosen: boolean;
  /** Who is signing up: their account's name and photo (Google's), else their initial. */
  you: { name: string; photo: PhotoSource | null };
}) {
  const { colors: c } = useTheme();
  return (
    <View
      style={[styles.strip, { backgroundColor: c.raised }]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Sky color={SCENE_COLOR[kind]} surface="raised" depth={0.9} fade={0.75} style={StyleSheet.absoluteFill} />
      <View style={styles.row}>
        {ROW[kind].map((f) =>
          "look" in f ? (
            <AgentAvatar
              key={`${f.x}:${f.y}`}
              agent={{ ...f.look, id: `purpose-${kind}-${f.x}-${f.y}` }}
              size={FACE}
              framed
              mode={chosen ? "idle" : "sleep"}
            />
          ) : "you" in f ? (
            <PersonAvatar key="you" name={you.name} size={FACE} photo={you.photo} />
          ) : (
            <Image key="teammate" source={TEAMMATE} style={styles.teammate} />
          ),
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { height: STRIP_H, borderRadius: STRIP_RADIUS, overflow: "hidden", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: FACE_GAP },
  teammate: { width: FACE, height: FACE, borderRadius: FACE * 0.3 },
});
