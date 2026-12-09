import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { useColors } from "../shared/hooks";

/** What a store row is, beside its name, as the web says it: a plugin goes on one agent, MCP is the workspace's. */
export type StoreKind = "plugin" | "mcp";

/**
 * The kind beside a name in the store (ADR 0280): its icon and its word, in text with no fill, centered on the name's
 * line (never on its baseline: a small word low beside a larger name reads as fallen).
 */
export function KindTag({ kind }: { kind: StoreKind }) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <View style={styles.tag} accessible={false}>
      <Icon name={kind === "plugin" ? "agent" : "plug"} size={13} color={c.faint} />
      <Text variant="caption" tone="faint" numberOfLines={1}>
        {t(`plugins.kind.${kind}`)}
      </Text>
    </View>
  );
}

/** The kind's word, for a row's spoken label. */
export function useKindWord() {
  const { t } = useTranslation();
  return (kind: StoreKind) => t(`plugins.kind.${kind}`);
}

const styles = StyleSheet.create({
  tag: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
});
