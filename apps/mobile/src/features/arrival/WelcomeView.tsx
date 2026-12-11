import type { AgentColorName } from "@agenteschat/ui/agent/engine";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { AgentAvatar, Button, GroupedList, GroupedRow, Icon, PersonAvatar, PixelOrbit, SheetSky, useTheme } from "@/ui";
import { type ArrivalAgent, type ArrivalPerson, Bubble, Eyebrow, Head } from "./parts";

/** The sky over the words: the bubble, then the agent and the person on its edge. */
const SKY = 168;
const AGENT = 72;
const PERSON = 56;
/** How long the agent stays happy as the sheet comes up. */
const HAPPY_MS = 1400;

/** One line of what is in place: done, still to do (with its way there), or the first delivery under way. */
export interface WelcomeRow {
  key: string;
  state: "done" | "todo" | "working" | "waiting";
  text: string;
  /** A second line (the first delivery's "in a few minutes"). */
  sub?: string;
  action?: { label: string; onPress: () => void };
}

/**
 * "Welcome to the team" (ADR 0264's addendum), the web's photo on the phone: the first agent beside the person on the
 * sky, the agent's hello in a bubble, where and since when, the title, then what is in place (the plan, the AI, the
 * first delivery under way with the kit's working sign), "Get to know the workspace" and "Change your photo". The
 * agent cheers for a moment and the words rise in once, unless the phone asks for less motion. Only words and taps:
 * the sheet (`ArrivalPhotoSheet`) and the preview hand it what it shows.
 */
export function WelcomeView({
  agent,
  person,
  say,
  eyebrow,
  title,
  rows,
  onEnter,
  onPhoto,
  photoBusy = false,
}: {
  agent: ArrivalAgent | null;
  person: ArrivalPerson;
  say: string;
  eyebrow: string;
  title: string;
  rows: readonly WelcomeRow[];
  onEnter: () => void;
  onPhoto: () => void;
  photoBusy?: boolean;
}) {
  const { t } = useTranslation();
  const { motion, reducedMotion } = useTheme();
  // Decided once, as it appears: a later render never starts the cheer again.
  const [cheer] = useState(!reducedMotion);
  const [happy, setHappy] = useState(cheer);
  const words = useSharedValue(cheer ? 0 : 1);
  useEffect(() => {
    if (!cheer) return;
    words.set(withDelay(120, withTiming(1, { duration: 220, easing: motion.easeOut })));
    const timer = setTimeout(() => setHappy(false), HAPPY_MS);
    return () => clearTimeout(timer);
  }, [cheer, motion, words]);
  const rise = useAnimatedStyle(() => ({
    opacity: words.get(),
    transform: [{ translateY: (1 - words.get()) * 8 }],
  }));
  return (
    <>
      <SheetSky height={SKY}>
        <View style={styles.stage}>
          <Bubble text={say} />
          <View style={styles.pair}>
            {agent ? (
              <AgentAvatar
                agent={agent.look}
                size={AGENT}
                framed={false}
                name={agent.name}
                {...(happy ? { expression: "happy" as const } : {})}
              />
            ) : null}
            <View style={styles.person}>
              <PersonAvatar name={person.name} size={PERSON} photo={person.photo} />
            </View>
          </View>
        </View>
      </SheetSky>
      <Animated.View style={[styles.words, rise]}>
        <Head line={<Eyebrow text={eyebrow} />} title={title} />
        {rows.length > 0 ? (
          <GroupedList>
            {rows.map((row) => (
              <GroupedRow
                key={row.key}
                leading={<RowMark state={row.state} color={agent?.look.color ?? "sky"} />}
                label={row.text}
                labelLines={0}
                {...(row.sub ? { sub: row.sub, subLines: 0 } : {})}
                faint={row.state === "waiting"}
                {...(row.action ? { action: row.action } : {})}
              />
            ))}
          </GroupedList>
        ) : null}
        <View style={styles.acts}>
          <Button variant="primary" wide label={t("onboarding.celebrate.enter")} onPress={onEnter} />
          <Button
            variant="ghost"
            wide
            label={t("onboarding.celebrate.yourPhoto")}
            loading={photoBusy}
            onPress={onPhoto}
          />
        </View>
      </Animated.View>
    </>
  );
}

/**
 * What leads a row: the check of what is done, the kit's working sign, or an open ring for what is still to do, in the
 * outline (3:1: it says the row's state).
 */
export function RowMark({ state, color }: { state: WelcomeRow["state"]; color: AgentColorName }) {
  const { colors } = useTheme();
  return (
    <View style={styles.mark}>
      {state === "done" ? (
        <Icon name="check" size={20} color={colors.ok} />
      ) : state === "working" ? (
        <PixelOrbit size={16} color={color} />
      ) : (
        <View style={[styles.open, { borderColor: colors.outline }]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  stage: { alignItems: "center", gap: 8 },
  pair: { flexDirection: "row", alignItems: "flex-end", gap: 12 },
  // The person's tile stands on the same ground as the agent's feet.
  person: { marginBottom: 4 },
  words: { gap: 12 },
  acts: { gap: 4, marginTop: 4 },
  mark: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  open: { width: 16, height: 16, borderRadius: 8, borderWidth: 1.5 },
});
