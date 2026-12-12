import { brand } from "@agenteschat/i18n/brand";
import { useLocalSearchParams } from "expo-router";
import { useTranslation } from "react-i18next";
import { NewAgentScreen } from "@/features/agents/NewAgentScreen";
import { SettingsPage } from "@/features/settings/parts";
import { GroupedList, GroupedRow } from "@/ui";
import { router } from "@/ui/navigation";

/**
 * "Criar agente", its first screen: where it starts, its card pushed over it (`card` here). `?what=` (the examples of
 * an empty Conversas) opens a card from scratch with that sentence; `?proposal=` (an agent's proposal card, ADR 0081)
 * opens the card filled in with its draft; `?channel=` (a channel's Adicionar sheet) starts the agent in that channel;
 * `?account=` (Connect AI's "Criar um agente com este plano") thinks with that plan account. Bringing agents from
 * another app is `import` (Configurações › Importar e exportar).
 */
export default function NewAgentRoute() {
  const { t } = useTranslation();
  const { hosted, what, proposal, channel, account } = useLocalSearchParams<{
    hosted?: string;
    what?: string;
    proposal?: string;
    channel?: string;
    account?: string;
  }>();
  if (!hosted && !what && !proposal && !channel && !account)
    return (
      <SettingsPage title={t("newAgent.title")}>
        <GroupedList>
          <GroupedRow
            label={t("mobile.agentHubMobile.create", { productName: brand.name })}
            sub={t("mobile.agentHubMobile.createHint")}
            subLines={4}
            chevron
            onPress={() => router.push("/new-agent?hosted=1")}
          />
          <GroupedRow
            label={t("mobile.agentHubMobile.connect")}
            sub={t("mobile.agentHubMobile.connectHint")}
            subLines={4}
            chevron
            onPress={() => router.push("/new-agent/connect")}
          />
        </GroupedList>
      </SettingsPage>
    );
  return (
    <NewAgentScreen
      initialWhat={typeof what === "string" ? what.slice(0, 500) : ""}
      proposalId={typeof proposal === "string" && proposal ? proposal : null}
      channelId={typeof channel === "string" && channel ? channel : null}
      accountId={typeof account === "string" && account ? account : null}
    />
  );
}
