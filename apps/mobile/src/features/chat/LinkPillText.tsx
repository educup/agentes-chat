import { type LinkPill, linkPillLabel, linkPillText, type SitePill } from "@agenteschat/client/lib/link-pills";
import { Image } from "expo-image";
import { Text as RNText, StyleSheet } from "react-native";
import { serverUrl } from "@/lib/server";
import { Icon, type IconName } from "@/ui";
import { os } from "@/ui/Text";
import { weightOn, weights } from "@/ui/type-scale";
import { brandOf, iconUri } from "../connectors/logic";
import { openLink } from "../links/open-link";
import { useColors } from "../shared/hooks";
import { SiteIcon } from "../shared/SiteIcon";
import { useRowLook } from "./look";
import { useRowEnv } from "./row-env";

/**
 * The plate behind a pill: none on a bubble, where the sunken gray made a third gray on the bubble's (ADR 0259), but
 * on a solid bubble, whose dark words a pill keeps on its plate; the plate everywhere else.
 */
function usePillPlate(sunken: string): string {
  const look = useRowLook();
  return look.style === "bubbles" && look.tone !== "strong" ? "transparent" : sunken;
}

const KIND_ICON: Record<NonNullable<LinkPill["kind"]>, IconName> = {
  pull: "gitPull",
  merge: "gitPull",
  issue: "issue",
};

/**
 * A bare address of a known service (the web's `LinkPill`): the service's logo and a few words on a #channel's plate;
 * a tap opens the page, as any link. The message sheet's "Copiar texto" copies the message as written, address and all.
 */
export function LinkPillText({ href, pill }: { href: string; pill: LinkPill }) {
  const { t } = useRowEnv();
  const c = useColors();
  const uri = iconUri(serverUrl(), pill.iconUrl);
  const plate = usePillPlate(c.sunken);
  return (
    <RNText
      accessibilityRole="link"
      accessibilityLabel={linkPillLabel(t, pill)}
      accessibilityHint={href}
      onPress={() => openLink(href)}
      style={[styles.pill, { backgroundColor: plate, color: c.ink }]}
    >
      {uri ? (
        <Image
          source={{ uri }}
          cachePolicy="memory-disk"
          tintColor={brandOf(pill.brandColor) ?? c.ink}
          contentFit="contain"
          style={styles.mark}
        />
      ) : null}{" "}
      {pill.kind ? (
        <>
          {pill.name} <Icon name={KIND_ICON[pill.kind]} size={14} color={c.muted} />
          {pill.ref}
        </>
      ) : (
        linkPillText(t, pill)
      )}
    </RNText>
  );
}

/**
 * A bare address of any other site (`sitePill`), drawn as a known service's pill: the site's icon as the server keeps it
 * (a globe without one) and a few words ("tiktok.com/@trips/…"); a tap opens the page in the in-app browser's sheet. The
 * full address is its hint and stays in "Copiar texto".
 */
export function SitePillText({ href, pill }: { href: string; pill: SitePill }) {
  const c = useColors();
  const plate = usePillPlate(c.sunken);
  return (
    <RNText
      accessibilityRole="link"
      accessibilityLabel={pill.text}
      accessibilityHint={href}
      onPress={() => openLink(href)}
      style={[styles.pill, styles.site, { backgroundColor: plate, color: c.ink }]}
    >
      <SiteIcon host={new URL(href).hostname} size={14} fallback={<Icon name="globe" size={14} color={c.muted} />} />{" "}
      {pill.text}
    </RNText>
  );
}

const styles = StyleSheet.create({
  // Raw text in the message's paragraph, which the kit's `Text` doesn't reach: semibold on iOS, Material's medium on
  // Android.
  pill: { fontWeight: weightOn(os, weights.semibold), borderRadius: 4 },
  mark: { width: 14, height: 14 },
  // A site's few words are an address, not a name: the words' own weight.
  site: { fontWeight: "400" },
});
