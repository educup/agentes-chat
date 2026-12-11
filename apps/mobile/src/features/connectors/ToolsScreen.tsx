import { useCatalog, useConnections, useCustomServers } from "@agenteschat/client";
import { brandLook } from "@agenteschat/client/lib/brand-look";
import { connectedItems, itemName } from "@agenteschat/client/lib/connected";
import { appAccountsText } from "@agenteschat/client/lib/github-app";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { EmptyState, GroupedList, Text, useTheme } from "@/ui";
import { CoverBarBackdrop, CoverParallax, FadingHeaderTitle, useCoverScroll } from "@/ui/cover";
import { NavBarScrim, router } from "@/ui/navigation";
import { RowBones } from "../roles/parts";
import { SettingsPage } from "../settings/parts";
import { AgentFace } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useDirectory, useOrgId } from "../shared/hooks";
import { PushedHeader } from "../shared/parts";
import { BrandArt } from "./BrandArt";
import { ConnectorIcon } from "./ConnectorIcon";
import { KindTag } from "./KindTag";
import { connectorsHref } from "./nav";
import { ConnectionTools, ServerInstructions } from "./ToolReview";

/** Opens a connection's Ferramentas (from its screen, or the gallery when its tools wait for a decision). */
export const openTools = (id: string) => router.push(connectorsHref("/tools", { id }) as never);

/** Opens a server's own instructions, pushed over its Ferramentas. */
const openInstructions = (id: string) => router.push(connectorsHref("/instructions", { id }) as never);

/** The soft brand art behind the bar and the connection's mark, going into the page under it. */
const SKY = 280;
/** The connection's mark over its art. */
const MARK = 64;

/** The connection, its name and its servers' lists, as Ferramentas and its instructions read them. */
function useConnection(connectionId: string) {
  const orgId = useOrgId();
  const catalog = useCatalog();
  const connections = useConnections(orgId);
  const servers = useCustomServers(orgId);
  const item = connectedItems(connections.data ?? [], servers.data ?? [], catalog.data?.connectors ?? []).find(
    (i) => i.id === connectionId,
  );
  // Until the connection is known, a catalog one can't tell its tools yet (it would read as none).
  const loading = !item && (catalog.isPending || connections.isPending || servers.isPending);
  const failed = !item && !loading && (catalog.isError || connections.isError || servers.isError);
  const retry = () => void Promise.all([catalog.refetch(), connections.refetch(), servers.refetch()]);
  return { item, loading, failed, retry };
}

/**
 * Ferramentas, a screen pushed over a connection (ADR 0016 addendum of 2026-12-09): whose tools these are on top, as
 * the connection's own screen says it (its mark with the check over its soft brand art, its name, MCP and its
 * account, the agents that use it), the clear bar's title coming in as the name scrolls away under it. Then the tools
 * as one list, filtered by level, each one's level changed in its row and saved at once (no Salvar), our catalog
 * services' shown as they are; under it, a server's own instructions (a screen of their own) and asking it for new
 * tools. Tools work as they come in: nothing here waits on a decision, a "Nova" tool only says no one picked its
 * level yet.
 */
export function ToolsScreen({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const { colors: c, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const dir = useDirectory();
  const { item, loading, failed, retry } = useConnection(connectionId);
  const { y, onScroll } = useCoverScroll();
  // Where the name sits under the clear bar: the bar's own title comes in only as it scrolls away under it, never
  // the same words twice on screen.
  const [nameBox, setNameBox] = useState({ top: 0, bottom: 0 });
  const name = item ? itemName(t, item) : "";
  const def = item?.def ?? null;
  // The account when it says something the name doesn't (a server's host often is its name), as its screen says it.
  const account =
    item?.viaGithubApp && item.account
      ? appAccountsText(t, item.account)
      : item?.account && item.account !== name
        ? item.account
        : null;
  const users = (item?.agentIds ?? []).filter((a) => dir.agentById.has(a));
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={
          <FadingHeaderTitle y={y} from={nameBox.top - headerHeight} to={nameBox.bottom - headerHeight} text={name} />
        }
        plate
        solid={false}
        grouped
      />
      <Animated.ScrollView
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <View>
          {/* The service's own art, soft: the page is its list, the art only says whose it is. */}
          <CoverParallax y={y} style={styles.sky}>
            <BrandArt
              look={brandLook(def?.iconUrl, def?.brandColor)}
              template="pattern"
              soft
              surface={c.grouped}
              dark={scheme === "dark"}
              words="down"
            />
          </CoverParallax>
          {/* Under the clear bar: on Android as tall as the navigator says it is (Material 3's 64 under the clock). */}
          <View style={[styles.head, { paddingTop: Platform.OS === "android" ? headerHeight : insets.top + 56 }]}>
            <ConnectorIcon def={def} image={item?.image} label={name || "·"} size={MARK} check={Boolean(item)} />
            <Text
              variant="title2"
              numberOfLines={2}
              style={styles.center}
              onLayout={(e) => {
                const { y: top, height } = e.nativeEvent.layout;
                setNameBox({ top, bottom: top + height });
              }}
            >
              {name}
            </Text>
            {item ? (
              <View style={styles.kind}>
                <KindTag kind="mcp" />
                {account ? (
                  <Text variant="caption" tone="faint" numberOfLines={1} style={styles.shrink}>
                    {`· ${account}`}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {users.length > 0 ? (
              <View style={styles.users}>
                <View style={styles.faces}>
                  {users.slice(0, 3).map((a, i) => (
                    <View key={a} style={i > 0 ? [styles.over, { borderColor: c.grouped }] : null}>
                      <AgentFace agentId={a} size={18} live={false} />
                    </View>
                  ))}
                </View>
                <Text variant="footnote" tone="muted" numberOfLines={1} style={styles.shrink}>
                  {t("mobile.connectors.usedBy", {
                    count: users.length,
                    names: users.map((a) => dir.agentById.get(a)?.name ?? "").join(", "),
                  })}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
        <View style={styles.body}>
          {loading ? (
            // The rows' shape while the connection is read, never a bare spinner.
            <GroupedList>
              <RowBones />
              <RowBones name={56} />
            </GroupedList>
          ) : failed ? (
            // Not loaded is not gone: what happened, and the way to ask again.
            <LoadFailed onRetry={retry} />
          ) : !item ? (
            // Disconnected meanwhile (here, on the web, by someone else): said, never a blank page.
            <EmptyState size="inline" title={t("common.gone")} />
          ) : (
            <ConnectionTools
              connectionId={connectionId}
              def={def}
              name={name}
              onInstructions={() => openInstructions(connectionId)}
            />
          )}
        </View>
      </Animated.ScrollView>
      <CoverBarBackdrop y={y} from={SKY - headerHeight - 24} to={SKY - headerHeight} height={headerHeight} />
      <NavBarScrim color={c.grouped} />
    </View>
  );
}

/**
 * A server's own instructions, pushed over its Ferramentas: the switch that gives them to agents (saved as it flips)
 * over the text as the server sent it, on the settings' page under the native bar.
 */
export function InstructionsScreen({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const { item, loading, failed, retry } = useConnection(connectionId);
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
  screen: { flex: 1 },
  sky: { position: "absolute", top: 0, left: 0, right: 0, height: SKY },
  head: { alignItems: "center", gap: 8, paddingHorizontal: 24, paddingBottom: 16 },
  center: { textAlign: "center" },
  shrink: { flexShrink: 1 },
  kind: { flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" },
  users: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "100%" },
  faces: { flexDirection: "row", alignItems: "center" },
  // Each face over the one before it, cut out of it by a ring of the page's color.
  over: { marginLeft: -4, borderWidth: 1.5, borderRadius: 6 },
  // The pushed screens' side margin, and the room between the stacked blocks of the list (search, filter, list,
  // the server's group).
  body: { paddingHorizontal: 16, gap: 16 },
});
