import { useMessageCard } from "@agenteschat/client";
import { type MessageLink, messageRefLabel } from "@agenteschat/client/lib/message-links";
import type { Href } from "expo-router";
import { Text as RNText, StyleSheet } from "react-native";
import { serverUrl } from "@/lib/server";
import { useOrg } from "@/providers/org";
import { Icon } from "@/ui";
import { router } from "@/ui/navigation";
import { os } from "@/ui/Text";
import { weightOn, weights } from "@/ui/type-scale";
import { messageRefHref } from "../links/app-links";
import { useColors } from "../shared/hooks";
import { messageRefWords } from "./logic";
import { useRowEnv } from "./row-env";
import { UnreachableRef } from "./UnreachableRef";

/**
 * A message's link in a message (the web's `MessageRef`): "#general › 💬", "@Ana › 💬" in a DM, "#general › Thread ›
 * 💬" for a reply; a tap opens the conversation at that message. One the viewer can't see is a plain "Mensagem sem
 * acesso" that names nothing of its place (`UnreachableRef`).
 */
export function MessageRefText({ link }: { link: MessageLink }) {
  const { t } = useRowEnv();
  const c = useColors();
  const { orgId } = useOrg();
  const card = useMessageCard(link.orgId, link.messageId);
  const icon = <Icon name="chat" size={14} color={c.ink} />;
  if (card.isPending) {
    return (
      <RNText accessibilityLabel={t("messageRefs.message")} style={[styles.ref, { backgroundColor: c.sunken }]}>
        {icon}
      </RNText>
    );
  }
  const m = card.data;
  if (!m) return <UnreachableRef label={messageRefLabel(t, null)} />;
  return (
    <RNText
      accessibilityRole="link"
      accessibilityLabel={messageRefLabel(t, m)}
      onPress={() => router.push(messageRefHref(link.orgId, m, orgId, serverUrl()) as Href)}
      style={[styles.ref, { backgroundColor: c.sunken, color: c.ink }]}
    >
      {messageRefWords(t, m)}
      {icon}
    </RNText>
  );
}

const styles = StyleSheet.create({
  // Raw text in the message's paragraph, which the kit's `Text` doesn't reach: semibold on iOS, Material's medium on
  // Android.
  ref: { fontWeight: weightOn(os, weights.semibold), borderRadius: 4 },
});
