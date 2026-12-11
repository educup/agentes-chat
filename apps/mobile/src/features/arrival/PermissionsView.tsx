import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import Animated, { Keyframe } from "react-native-reanimated";
import { Button, FADE_OUT, GroupedList, GroupedRow, type IconName, SHEET_X, Text, useTheme } from "@/ui";
import { SheetLists } from "@/ui/Grouped";
import { motion } from "@/ui/theme";
import { PermissionArt } from "./art";
import { type PermissionKind, permissionCount } from "./logic";
import { type ArrivalAgent, Eyebrow, Head } from "./parts";
import { SkyPage } from "./SkyPage";

/** The sky over a question's words. */
export const PERMISSION_ART = 208;

const ANDROID = Platform.OS === "android";

const ICON: Record<PermissionKind, IconName> = { mic: "mic", photos: "photos", location: "pin" };

/** The next question comes in from the side it is read toward, as a page does; the one answered fades. */
const PAGE_IN = new Keyframe({
  0: { opacity: 0, transform: [{ translateX: 24 }] },
  100: { opacity: 1, transform: [{ translateX: 0 }], easing: motion.easeOut },
}).duration(motion.base);

/**
 * A page before one of the system's questions (ADR 0264's addendum), one per question the system has never asked: why
 * the app asks, in the page's words over one row of what it is for, and Continue, which opens the system's own alert
 * (no button that says no here: the system's alert has its own). "N of M" while more than one is asked; the footnote
 * says where to change it, in each system's words. Only words and taps: the sheet (`ArrivalPermissionsSheet`) asks.
 */
export function PermissionsView({
  kind,
  index,
  total,
  agent,
  busy,
  onContinue,
}: {
  kind: PermissionKind;
  /** This question's place among the ones asked (from 0) and how many there are. */
  index: number;
  total: number;
  agent: ArrivalAgent;
  /** The system's alert is up: Continue waits. */
  busy: boolean;
  onContinue: () => void;
}) {
  const { t } = useTranslation();
  const { reducedMotion } = useTheme();
  const count = permissionCount(index, total);
  const words = `mobile.arrival.perm.${kind}` as const;
  const text = t(`${words}.text`);
  return (
    <View>
      {/* In the flow, so the sheet is as tall as the page; the one answered fades where it stood as the next comes in. */}
      <View>
        <Animated.View
          key={kind}
          {...(reducedMotion ? {} : { entering: index > 0 ? PAGE_IN : undefined, exiting: FADE_OUT })}
        >
          <SkyPage art={<PermissionArt kind={kind} agent={agent} />} height={PERMISSION_ART}>
            <Head
              line={<Eyebrow text={count ? t("mobile.arrival.perm.whyCount", count) : t("mobile.arrival.perm.why")} />}
              title={t(`${words}.title`)}
              lead={text}
            />
            <SheetLists inset={SHEET_X}>
              <GroupedList>
                <GroupedRow icon={ICON[kind]} label={t(`${words}.row`)} sub={t(`${words}.rowLine`)} subLines={2} />
              </GroupedList>
            </SheetLists>
          </SkyPage>
        </Animated.View>
      </View>
      <View style={styles.foot}>
        <Button variant="primary" wide label={t("mobile.common.continue")} loading={busy} onPress={onContinue} />
        <Text variant="footnote" tone="muted" style={styles.center}>
          {ANDROID ? t("mobile.arrival.perm.footAndroid") : t("mobile.arrival.perm.footIos")}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: "center" },
  foot: { paddingHorizontal: SHEET_X, paddingTop: 16, paddingBottom: 24, gap: 12 },
});
