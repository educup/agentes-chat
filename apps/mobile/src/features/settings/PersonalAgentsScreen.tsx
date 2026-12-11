import type { PersonalAgentAdminRow, PersonalAgentsSettings } from "@agenteschat/client";
import { usePersonalAgentsAdminActions, usePersonalAgentsOverview } from "@agenteschat/client";
import { settingsFrozen } from "@agenteschat/client/lib/deletion";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatUsd } from "@agenteschat/client/lib/format";
import {
  opensPersonalAgentsAdmin,
  personalAdminGroups,
  personalAgentFacts,
  personalBudgetChoices,
  personalCapChoices,
  personalStatusText,
  personalUsageLine,
  utcDay,
} from "@agenteschat/client/lib/personal-agents-admin";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  AgentAvatar,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  SearchField,
  SkeletonList,
  useToast,
} from "@/ui";
import { LoadFailed } from "../shared/FirstUse";
import { useDirectory } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { errorHaptic, Loaded, successHaptic } from "../shared/parts";
import { chooseAction, confirmAction, SettingsPage } from "./parts";

/**
 * Configurações › Agentes pessoais (ADR 0283 §9), the web's section on the phone: the workspace's three switches, then
 * every member's live personal agents by person with what the workspace paid for them this month, and per agent only
 * what admins may know. A row's actions pause, resume or delete it. For `administrator` and `manage_agents`.
 */
export function PersonalAgentsScreen() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const dir = useDirectory();
  const overview = usePersonalAgentsOverview(orgId, opensPersonalAgentsAdmin(org));
  const actions = usePersonalAgentsAdminActions(orgId);
  const [q, setQ] = useState("");
  const title = t("settings.section.personal_agents");
  if (!overview.data) {
    return (
      <SettingsPage title={title}>
        {overview.isError ? <LoadFailed onRetry={() => void overview.refetch()} /> : <SkeletonList rows={4} />}
      </SettingsPage>
    );
  }
  const data = overview.data;
  const failed = (err: unknown) => {
    errorHaptic();
    toast({ title: errorText(t, err), icon: "x" });
  };
  // What is being saved shows at once.
  const pending: Partial<PersonalAgentsSettings> = actions.settings.isPending ? (actions.settings.variables ?? {}) : {};
  const shown = { ...data.settings, ...pending };
  const save = (patch: Partial<PersonalAgentsSettings>) => actions.settings.mutate(patch, { onError: failed });
  const budgetLabel = (usd: number | null) =>
    usd === null ? t("personalAgents.admin.noBudget") : formatUsd(i18n.language, usd);
  const cap = shown.perPerson ?? data.limits.perPerson;
  const pickBudget = () =>
    chooseAction(
      t("personalAgents.admin.budget"),
      personalBudgetChoices(data.settings.monthlyBudgetUsd).map((usd) => ({
        label: budgetLabel(usd),
        onPress: () => save({ monthlyBudgetUsd: usd }),
      })),
      t("common.cancel"),
    );
  const pickCap = () =>
    chooseAction(
      t("personalAgents.admin.perPerson"),
      personalCapChoices(data.limits.perPerson, data.settings.perPerson).map((n) => ({
        label: String(n),
        onPress: () => save({ perPerson: n === data.limits.perPerson ? null : n }),
      })),
      t("common.cancel"),
    );
  const act = (a: PersonalAgentAdminRow) =>
    chooseAction(
      a.name,
      [
        {
          label: a.hold ? t("personalAgents.release") : t("personalAgents.pause"),
          onPress: () =>
            actions.hold.mutate(
              { agentId: a.id, held: !a.hold },
              {
                onSuccess: () => {
                  successHaptic();
                  toast({ title: t(a.hold ? "personalAgents.released" : "personalAgents.paused"), icon: "check" });
                },
                onError: failed,
              },
            ),
        },
        {
          label: t("agentPage.delete.button"),
          destructive: true,
          onPress: () =>
            confirmAction({
              title: t("personalAgents.admin.deleteTitle", { name: a.name }),
              text: t("personalAgents.admin.deleteText", { owner: a.ownerName }),
              action: t("agentPage.delete.button"),
              cancel: t("common.cancel"),
              onConfirm: () =>
                actions.remove.mutate(a.id, {
                  onSuccess: () => {
                    successHaptic();
                    toast({ title: t("personalAgents.admin.deleted"), icon: "check" });
                  },
                  onError: failed,
                }),
            }),
        },
      ],
      t("common.cancel"),
    );
  const nameOf = (userId: string) => dir.memberById.get(userId)?.name ?? null;
  const groups = personalAdminGroups(data, q);
  const any = data.people.length > 0;
  return (
    <SettingsPage
      title={title}
      frozen={settingsFrozen(org, "general")}
      keyboard={any}
      onRefresh={() => overview.refetch()}
    >
      <Loaded>
        <GroupedFooter>{t("settings.sectionText.personal_agents")}</GroupedFooter>
        <GroupedHeader>{t("personalAgents.admin.switches")}</GroupedHeader>
        <GroupedList>
          <GroupedRow
            icon="agent"
            label={t("personalAgents.admin.enabled")}
            hint={{
              name: t("common.about", { label: t("personalAgents.admin.enabled") }),
              text: t("personalAgents.admin.enabledHelp"),
            }}
            toggle={shown.enabled}
            onPress={() => save({ enabled: !shown.enabled })}
          />
          <GroupedRow
            icon="key"
            label={t("personalAgents.admin.workspaceKey")}
            hint={{
              name: t("common.about", { label: t("personalAgents.admin.workspaceKey") }),
              text: t("personalAgents.admin.workspaceKeyHelp"),
            }}
            toggle={shown.workspaceKey}
            onPress={() => save({ workspaceKey: !shown.workspaceKey })}
          />
          {shown.workspaceKey ? (
            <GroupedRow
              icon="wallet"
              label={t("personalAgents.admin.budget")}
              value={budgetLabel(shown.monthlyBudgetUsd)}
              hint={{
                name: t("common.about", { label: t("personalAgents.admin.budget") }),
                text: t("personalAgents.admin.budgetHelp"),
              }}
              onPress={pickBudget}
            />
          ) : null}
          <GroupedRow
            icon="members"
            label={t("personalAgents.admin.perPerson")}
            value={String(cap)}
            hint={{
              name: t("common.about", { label: t("personalAgents.admin.perPerson") }),
              text: t("personalAgents.admin.perPersonHelp"),
            }}
            onPress={pickCap}
          />
        </GroupedList>
        {!any ? (
          <>
            <GroupedHeader>{t("personalAgents.admin.emptyTitle")}</GroupedHeader>
            <GroupedFooter>{t("personalAgents.admin.empty")}</GroupedFooter>
          </>
        ) : (
          <>
            <View style={styles.search}>
              <SearchField
                value={q}
                onChangeText={setQ}
                placeholder={t("personalAgents.admin.search")}
                accessibilityLabel={t("personalAgents.admin.search")}
                autoCorrect={false}
                autoCapitalize="none"
              />
            </View>
            {groups.length === 0 ? (
              <GroupedFooter>{t("personalAgents.admin.noMatch", { query: q })}</GroupedFooter>
            ) : null}
            {groups.map(({ person, agents }) => (
              <View key={person.userId}>
                <GroupedHeader>{person.name}</GroupedHeader>
                {agents.length > 0 ? (
                  <GroupedList>
                    {agents.map((a) => {
                      const status = personalStatusText(t, a, nameOf);
                      const facts = `@${a.handle} · ${personalAgentFacts(t, i18n.language, a)}`;
                      return (
                        <GroupedRow
                          key={a.id}
                          label={a.name}
                          belowText={status ? `${status} · ${facts}` : facts}
                          leading={<AgentAvatar agent={{ ...agentLook(a), id: a.id }} size={28} live={false} />}
                          more
                          disabled={actions.hold.isPending || actions.remove.isPending}
                          onPress={() => act(a)}
                        />
                      );
                    })}
                  </GroupedList>
                ) : null}
                <GroupedFooter>
                  {agents.length > 0
                    ? personalUsageLine(t, i18n.language, person, data.settings)
                    : `${t("personalAgents.admin.noneLive")} · ${personalUsageLine(t, i18n.language, person, data.settings)}`}
                </GroupedFooter>
              </View>
            ))}
            <GroupedFooter>
              {t("personalAgents.admin.usageNote", { date: utcDay(i18n.language, data.since) })}
            </GroupedFooter>
          </>
        )}
      </Loaded>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  search: { paddingTop: 4, paddingBottom: 8 },
});
