import { connectionActs, itemName } from "@agenteschat/client/lib/connected";
import { can } from "@agenteschat/client/lib/permissions";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { EmptyState, GroupedList } from "@/ui";
import { router } from "@/ui/navigation";
import { RowBones } from "../roles/parts";
import { SettingsPage } from "../settings/parts";
import { LoadFailed } from "../shared/FirstUse";
import { useMeId } from "../shared/hooks";
import { useConnectionItem } from "./Access";
import { connectorsHref } from "./nav";
import { ConnectionTools, ServerInstructions } from "./ToolReview";

/** Opens what a connection's agents can do, from its screen. */
export const openTools = (id: string) => router.push(connectorsHref("/tools", { id }) as never);

/** Opens a server's own instructions, pushed over its tools. */
const openInstructions = (id: string) => router.push(connectorsHref("/instructions", { id }) as never);

/**
 * "O que podem fazer", pushed over a connection's screen (ADR 0016 addendum of 2026-12-10): its tools grouped by how
 * they work, each one's use changed in its row and saved at once (no Salvar), our catalog services' shown as they
 * are; under them, a server's own instructions (a screen of their own) and asking it for new tools. Tools work as
 * they come in: nothing here waits on a decision, a "Nova" tool only says no one picked its use yet. Who can't change
 * the connection reads the same groups.
 */
export function ToolsScreen({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const me = useMeId() ?? "";
  const { item, loading, failed, retry } = useConnectionItem(connectionId);
  const name = item ? itemName(t, item) : "";
  const editable = Boolean(item) && connectionActs(item ?? {}, me, can(org, "manage_connectors")).change;
  return (
    <SettingsPage title={t("connectorUse.tools")} {...(name ? { subtitle: name } : {})}>
      {item ? (
        <View style={styles.stack}>
          <ConnectionTools
            connectionId={connectionId}
            def={item.def}
            name={name}
            editable={editable}
            onInstructions={() => openInstructions(connectionId)}
          />
        </View>
      ) : loading ? (
        // The rows' shape while the connection is read, never a bare spinner.
        <GroupedList>
          <RowBones />
          <RowBones name={56} />
        </GroupedList>
      ) : failed ? (
        // Not loaded is not gone: what happened, and the way to ask again.
        <LoadFailed onRetry={retry} />
      ) : (
        // Disconnected meanwhile (here, on the web, by someone else): said, never a blank page.
        <EmptyState size="inline" title={t("common.gone")} />
      )}
    </SettingsPage>
  );
}

/**
 * A server's own instructions, pushed over its tools: the switch that gives them to agents (saved as it flips) over
 * the text as the server sent it, on the settings' page under the native bar.
 */
export function InstructionsScreen({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const { item, loading, failed, retry } = useConnectionItem(connectionId);
  const name = item ? itemName(t, item) : "";
  return (
    <SettingsPage title={t("toolReview.instructions.title")} {...(name ? { subtitle: name } : {})}>
      {item?.server ? (
        <ServerInstructions server={item.server} name={name} />
      ) : loading ? (
        <GroupedList>
          <RowBones />
        </GroupedList>
      ) : failed ? (
        <LoadFailed onRetry={retry} />
      ) : (
        <EmptyState size="inline" title={t("common.gone")} />
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  // The room between the stacked blocks of the page (the groups, what went wrong, the server's own rows).
  stack: { gap: 16 },
});
