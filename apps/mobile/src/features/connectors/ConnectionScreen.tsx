import { useMoveConnectionToTeam, useRenameConnection } from "@agenteschat/client";
import { connectRoutineOf } from "@agenteschat/client/lib/connect-routines";
import { accountUnchecked, connectionActs, itemName, reconnectAddsText } from "@agenteschat/client/lib/connected";
import { knownErrorText } from "@agenteschat/client/lib/errors";
import { appAccountsText } from "@agenteschat/client/lib/github-app";
import { can } from "@agenteschat/client/lib/permissions";
import { connectorBrand } from "@agenteschat/client/lib/scopes";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  EmptyState,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  type HeaderAction,
  type HeaderMenuItem,
  SkeletonList,
  Text,
  useTheme,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { Note } from "../ai/parts";
import { RowBones } from "../roles/parts";
import { chooseAction, confirmAction, SettingsPage, useUnsavedGuard } from "../settings/parts";
import { LoadFailed } from "../shared/FirstUse";
import { useErrorToast, useMeId, useOrgId } from "../shared/hooks";
import { errorHaptic, goBack, successHaptic } from "../shared/parts";
import { SheetHostProvider, useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { AgentFaces, DisconnectSheet, useConnectionItem, useConnectionUsers } from "./Access";
import { ConnectionCover } from "./ConnectionCover";
import { openWho, useConnectNow } from "./connect";
import { GitHubAppGroup } from "./GitHubApp";
import { GithubOrgs } from "./GithubOrgs";
import { accountActions, headerNamesText, whoUsesValue } from "./logic";
import { connectorsHref } from "./nav";
import { Problem } from "./Problem";
import { RoutineRow } from "./RoutineRow";
import { RefreshToolsRow } from "./ToolReview";
import { openTools } from "./ToolsScreen";

/** Renomear, pushed over a connection's screen. */
const openRename = (id: string) => router.push(connectorsHref("/rename", { id }) as never);

/**
 * A connection, a screen pushed over Conectores (ADR 0016 addendum of 2026-12-10): connecting asked nothing, so this is
 * where its defaults change. Its service's art under a clear bar (a plug's for a server by address), its mark, its
 * name (`ConnectionCover`), the account it signed in as (or that it needs signing in again, with the one button that
 * does it), then a row each: who uses it (their faces, a screen with every agent or only the ones picked), what they
 * can do (a screen of its tools by how they work) and the routine the app brought (ADR 0242), with its switch.
 * Everything else is in the bar's "…": sign in again, rename, another account of a server by address, to the team,
 * disconnect (the app's sheet, with the faces of who loses it).
 * Each change saves at once. Who can't change it reads the rows. GitHub also lists the agentes.chat app's accounts and
 * the organizations its account reaches.
 */
export function ConnectionScreen({ id }: { id: string }) {
  return (
    <SheetHostProvider>
      <Connection id={id} />
    </SheetHostProvider>
  );
}

function Connection({ id }: { id: string }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const { org } = useOrg();
  const orgId = useOrgId();
  const me = useMeId() ?? "";
  const move = useMoveConnectionToTeam(orgId);
  const failed = useErrorToast();
  const toast = useToast();
  const sheet = useSheet();
  const connect = useConnectNow();
  const { item, loading, failed: notLoaded, retry } = useConnectionItem(id);
  const { using, total } = useConnectionUsers(item);
  // The team's: who manages connectors changes it. One's own: its person, who may also hand it to the team.
  const acts = connectionActs(item ?? {}, me, can(org, "manage_connectors"));
  const name = item ? itemName(t, item) : "";
  const actions = item ? accountActions(item) : [];
  // GitHub through the agentes.chat app alone has no sign-in to renew: its accounts are the app's installations.
  const mayReconnect = Boolean(item) && acts.change && actions.includes("reconnect");
  const need = item?.needsReconnect
    ? t("connectors.composio.needsReconnect")
    : item
      ? reconnectAddsText(t, item)
      : null;
  const account =
    item?.viaGithubApp && item.account
      ? appAccountsText(t, item.account)
      : item?.account
        ? t("connectors.connectedAs", { account: item.account })
        : null;
  // The request headers a server by address is also sent, by name: their values are never shown.
  const sent = item?.server?.headerNames ?? [];
  const reconnect = () => void (item && connect.run({ def: item.def, item, mode: "reconnect" }));
  const toTeam = () =>
    confirmAction({
      title: t("connectors.personal.moveTitle", { name }),
      text: t("connectors.personal.moveText"),
      action: t("connectors.personal.moveToTeam"),
      cancel: t("common.cancel"),
      destructive: false,
      onConfirm: () =>
        item &&
        move.mutate(item.id, {
          onSuccess: () => {
            successHaptic();
            toast({ title: t("connectors.personal.moved", { name }), icon: "check" });
          },
          onError: failed,
        }),
    });
  const disconnect = () =>
    item && sheet.open(<DisconnectSheet item={item} using={using} onDone={() => goBack("/connectors")} />);
  const choices: HeaderMenuItem[] = item
    ? [
        ...(mayReconnect && !need
          ? [
              {
                icon: "replay" as const,
                sf: "arrow.clockwise" as const,
                label: t("connectors.detail.reconnect"),
                onPress: reconnect,
              },
            ]
          : []),
        ...(acts.rename && actions.includes("rename")
          ? [
              {
                icon: "pen" as const,
                sf: "pencil" as const,
                label: t("connectors.rename"),
                onPress: () => openRename(item.id),
              },
            ]
          : []),
        ...(acts.change && actions.includes("add")
          ? [
              {
                icon: "plus" as const,
                sf: "plus" as const,
                label: t("connectorUse.addAccountOf", { name: item.def ? connectorBrand(item.def) : name }),
                onPress: () => void connect.run({ def: item.def, item, mode: "add" }),
              },
            ]
          : []),
        ...(acts.moveToTeam
          ? [
              {
                icon: "members" as const,
                sf: "person.2" as const,
                label: t("connectors.personal.moveToTeam"),
                onPress: toTeam,
              },
            ]
          : []),
        ...(acts.remove
          ? [
              {
                icon: "plug" as const,
                sf: "powerplug" as const,
                label: t("connectors.disconnect"),
                destructive: true,
                onPress: disconnect,
              },
            ]
          : []),
      ]
    : [];
  const more: HeaderAction | null =
    choices.length > 0
      ? {
          icon: "more",
          sf: "ellipsis",
          label: t("connectors.actionsName", { name }),
          disabled: move.isPending || connect.busy,
          onPress: () => chooseAction(name, choices, t("common.cancel")),
          menu: choices,
        }
      : null;
  const routine = Boolean(connectRoutineOf(item?.def?.id)) && acts.change;
  const github = item?.def?.id === "github" && !item.viaComposio;

  return (
    <ConnectionCover
      item={item}
      title={name}
      {...(more ? { actions: [more] } : {})}
      head={
        <>
          {/* Its state in its own color, as words: no tag. */}
          {need ? (
            <Text variant="small" style={[styles.center, { color: c.amberInk }]}>
              {need}
            </Text>
          ) : null}
          {account ? (
            <Text variant="small" tone="muted" numberOfLines={2} style={styles.center}>
              {account}
            </Text>
          ) : null}
          {sent.length > 0 ? (
            <Text variant="footnote" tone="faint" style={styles.center}>
              {headerNamesText(t, "connectors.sendsToo", sent)}
            </Text>
          ) : null}
          {need && mayReconnect ? (
            <View style={styles.button}>
              <Button
                variant="primary"
                size="md"
                wide
                label={t("connectors.detail.reconnect")}
                hint={t("connectors.reconnectName", { name })}
                loading={connect.busy}
                onPress={reconnect}
              />
            </View>
          ) : null}
        </>
      }
    >
      {loading ? (
        // The rows' shape while they load: nothing jumps when they come.
        <GroupedList>
          <RowBones />
          <RowBones name={56} />
        </GroupedList>
      ) : notLoaded ? (
        // Not loaded is not gone: what happened, and the way to ask again.
        <LoadFailed onRetry={retry} />
      ) : !item ? (
        // Disconnected meanwhile (here, on the web, by someone else): said, never a blank page.
        <EmptyState size="inline" title={t("common.gone")} />
      ) : (
        <>
          {item.ownerUserId ? (
            <Note icon="lock" inset>
              {t("connectors.personal.noteOne")}
            </Note>
          ) : null}
          <GroupedList>
            <GroupedRow
              label={t("connectors.who")}
              valueLeading={<AgentFaces agents={using} ground={c.raised} />}
              value={whoUsesValue(
                t,
                using.map((a) => a.name),
                total,
              )}
              {...(acts.giveToAgents ? { chevron: true, onPress: () => openWho(item.id) } : {})}
            />
            <GroupedRow
              label={t("connectorUse.tools")}
              value={t("connectors.toolsCount", { count: item.tools })}
              chevron
              onPress={() => openTools(item.id)}
            />
            {routine ? <RoutineRow item={item} /> : null}
          </GroupedList>
          {item.custom && accountUnchecked([item.server]) ? (
            <GroupedFooter>{t("connectFlow.replaceUnchecked")}</GroupedFooter>
          ) : null}
          {item.toolsError ? (
            <View style={styles.block}>
              <Problem text={t("mobile.connectors.noTools", { name })} />
              {acts.change && item.server ? (
                <GroupedList>
                  <RefreshToolsRow server={item.server} />
                </GroupedList>
              ) : null}
            </View>
          ) : null}
          {/* Everyone sees the accounts the app is installed on; only admins get its actions. */}
          {github ? (
            <GitHubAppGroup onConnectAccount={() => void connect.run({ def: item.def, account: true })} />
          ) : null}
          {/* GitHub's sign-in asks about organizations only the first time: more are granted on its own page. */}
          {github && !item.viaGithubApp && acts.change ? (
            <View style={styles.orgs}>
              <GithubOrgs />
            </View>
          ) : null}
        </>
      )}
    </ConnectionCover>
  );
}

/**
 * Renomear, pushed over a connection's screen: the account's name, which people and agents tell it apart by (its tools
 * keep their names), the field on one line with the line under it saying so; "Salvar" in the bar saves and goes back,
 * and back with a new name not saved asks first.
 */
export function RenameConnectionScreen({ id }: { id: string }) {
  const { t } = useTranslation();
  const rename = useRenameConnection(useOrgId());
  const { item, loading, failed, retry } = useConnectionItem(id);
  const [label, setLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const value = label ?? item?.label ?? "";
  const wanted = value.trim();
  const ready = Boolean(item) && wanted.length > 0 && wanted !== item?.label && !rename.isPending;
  const leave = useUnsavedGuard(Boolean(item) && label !== null && wanted !== item?.label);
  const save = () => {
    if (!item || !ready) return;
    rename.mutate(
      { id: item.id, label: wanted },
      {
        onSuccess: () => {
          successHaptic();
          leave();
          goBack();
        },
        onError: (err) => {
          errorHaptic();
          setError(knownErrorText(t, err) ?? t("mobile.connectors.renameFailed"));
        },
      },
    );
  };
  return (
    <SettingsPage
      title={t("connectors.rename")}
      {...(item ? { subtitle: itemName(t, item) } : {})}
      action={{ label: t("common.save"), disabled: !ready, onPress: save }}
      locked={rename.isPending}
    >
      {item ? (
        <>
          <GroupedHeader>{t("connectFlow.name")}</GroupedHeader>
          <TextArea
            value={value}
            onChangeText={(v) => {
              setLabel(v);
              setError(null);
            }}
            multiline={false}
            minHeight={50}
            maxLength={80}
            returnKeyType="done"
            onSubmitEditing={save}
            accessibilityLabel={t("connectFlow.name")}
          />
          {error ? (
            <Text variant="footnote" tone="danger" style={styles.error} accessibilityLiveRegion="polite">
              {error}
            </Text>
          ) : (
            <GroupedFooter>{t("connectors.renameHelp")}</GroupedFooter>
          )}
        </>
      ) : loading ? (
        <SkeletonList rows={1} />
      ) : failed ? (
        <LoadFailed onRetry={retry} />
      ) : (
        <EmptyState size="inline" title={t("common.gone")} />
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: "center" },
  button: { alignSelf: "stretch", marginTop: 12 },
  // What isn't a grouped list (what went wrong, GitHub's organizations) keeps the lists' rhythm.
  block: { gap: 12, paddingTop: 16 },
  orgs: { paddingTop: 16, paddingHorizontal: 16 },
  error: { paddingTop: 8, paddingHorizontal: 16 },
});
