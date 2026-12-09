import type { ExternalAgent } from "@agenteschat/client";
import { useExternalAgentActions, useExternalAgents } from "@agenteschat/client";
import { settingsFrozen } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { externalAgentFacts, externalAgentsSettingsUrl } from "@agenteschat/client/lib/external-agents";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { serverUrl } from "@/lib/server";
import { useOrg } from "@/providers/org";
import { AgentAvatar, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SkeletonList, useToast } from "@/ui";
import { openPage } from "../ai/parts";
import { LoadFailed } from "../shared/FirstUse";
import { agentLook } from "../shared/logic";
import { errorHaptic, Loaded, successHaptic } from "../shared/parts";
import { CommandBlock, chooseAction, confirmAction, SettingsPage } from "./parts";

/**
 * Configurações › Agentes externos (ADR 0281), as the web's: where they connect, each one with how it is reached, a new
 * token shown once here and revoking it from each row's actions. Adding one and its webhook open the web, where the key
 * is typed. Every member's: their own personal external agents (ADR 0283 §10) are listed and managed here, tagged.
 */
export function ExternalAgentsScreen() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const list = useExternalAgents(orgId);
  const actions = useExternalAgentActions(orgId);
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);
  const title = t("settings.section.external");
  const onWeb = () => openPage(externalAgentsSettingsUrl(serverUrl(), orgId));
  if (!list.data) {
    return (
      <SettingsPage title={title}>
        {list.isError ? <LoadFailed onRetry={() => void list.refetch()} /> : <SkeletonList rows={3} />}
      </SettingsPage>
    );
  }
  const failed = (err: unknown) => {
    errorHaptic();
    toast({ title: errorText(t, err), icon: "x" });
  };
  const act = (x: ExternalAgent) =>
    chooseAction(
      x.agent.name,
      [
        { label: t("externalAgents.webhook"), onPress: onWeb },
        {
          label: t("externalAgents.newToken"),
          onPress: () =>
            confirmAction({
              title: t("externalAgents.confirm.newTokenTitle", { name: x.agent.name }),
              text: t("externalAgents.confirm.newTokenText"),
              action: t("externalAgents.newToken"),
              cancel: t("common.cancel"),
              destructive: false,
              onConfirm: () =>
                actions.newToken.mutate(x.agent.id, {
                  onSuccess: (out) => {
                    successHaptic();
                    setShown({ name: x.agent.name, token: out.token });
                  },
                  onError: failed,
                }),
            }),
        },
        ...(x.tokenHint
          ? [
              {
                label: t("externalAgents.revoke"),
                destructive: true,
                onPress: () =>
                  confirmAction({
                    title: t("externalAgents.confirm.revokeTitle", { name: x.agent.name }),
                    text: t("externalAgents.confirm.revokeText"),
                    action: t("externalAgents.revoke"),
                    cancel: t("common.cancel"),
                    onConfirm: () =>
                      actions.revokeToken.mutate(x.agent.id, {
                        onSuccess: () => {
                          successHaptic();
                          toast({ title: t("externalAgents.revoked"), icon: "check" });
                        },
                        onError: failed,
                      }),
                  }),
              },
            ]
          : []),
      ],
      t("common.cancel"),
    );
  const agents = list.data.externalAgents;
  return (
    <SettingsPage title={title} frozen={settingsFrozen(org, "connectors")}>
      <Loaded>
        <GroupedFooter>{t("settings.sectionText.external")}</GroupedFooter>
        {shown ? (
          <>
            <GroupedHeader>{t("externalAgents.tokenTitle", { name: shown.name })}</GroupedHeader>
            <CommandBlock command={shown.token} copiedTitle={t("apps.tokens.copied")} sensitive />
            <GroupedFooter>{t("apps.tokens.once")}</GroupedFooter>
            <GroupedList>
              <GroupedRow icon="check" label={t("apps.tokens.done")} onPress={() => setShown(null)} />
            </GroupedList>
          </>
        ) : null}
        <GroupedHeader>{t("externalAgents.server")}</GroupedHeader>
        <CommandBlock command={list.data.mcpUrl} copiedTitle={t("externalAgents.serverCopied")} />
        <GroupedFooter>{t("externalAgents.serverHelp")}</GroupedFooter>
        <GroupedList>
          <GroupedRow icon="plus" label={t("externalAgents.add")} chevron onPress={onWeb} />
        </GroupedList>
        {agents.length === 0 ? (
          <GroupedFooter>{t("externalAgents.empty")}</GroupedFooter>
        ) : (
          <>
            <GroupedHeader>{title}</GroupedHeader>
            <GroupedList>
              {agents.map((x) => (
                <GroupedRow
                  key={x.agent.id}
                  label={x.agent.name}
                  belowText={
                    x.agent.scope === "personal"
                      ? `${t("externalAgents.personal")} · ${externalAgentFacts(t, i18n.language, x)}`
                      : externalAgentFacts(t, i18n.language, x)
                  }
                  leading={<AgentAvatar agent={{ ...agentLook(x.agent), id: x.agent.id }} size={28} live={false} />}
                  more
                  onPress={() => act(x)}
                />
              ))}
            </GroupedList>
          </>
        )}
      </Loaded>
    </SettingsPage>
  );
}
