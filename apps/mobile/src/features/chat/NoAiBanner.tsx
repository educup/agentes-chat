import { useAiStatus } from "@agenteschat/client";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { mayConnectAi, noAiLockedLine, noAiStatusKey } from "@agenteschat/client/lib/no-ai";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native";
import { useOrg } from "@/providers/org";
import { InfoHint, Notice, Text } from "@/ui";
import { BRAIN_LIST, opensAgentBrain } from "../ai/brain-flow";
import { openAgentBrain, openConnectAi } from "../ai/NoAiCard";
import { useDirectory, useMeId, useOwnerRoles } from "../shared/hooks";
import { ownerNameIn } from "../shared/owner";
import type { NoAiBannerView } from "./no-ai-banner";

/**
 * Above the box, as on the web (ADR 0061): an agent's DM whose agent has no AI says so, and a conversation
 * with agents in a workspace with no AI at all says the agents don't have one yet, each with "Connect"
 * (./no-ai-banner.ts decides which, and when the agent's no-AI card right above says it already): the DM's agent's
 * own "Thinks with" for who may change its AI, else Connect an AI. Who may do neither reads who can behind the ⓘ
 * (`noAiLockedLine`), never a notice with no way out. On iOS 26's glass the notice stands on the box's ground with no
 * plate of its own (`Notice`).
 */
export function NoAiBanner({ banner }: { banner: NoAiBannerView }) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const { orgId, org } = useOrg();
  const status = useAiStatus(orgId);
  const meId = useMeId();
  const roles = useOwnerRoles();
  const agent = banner.kind === "agent" ? dir.agentById.get(banner.agentId) : undefined;
  const name = banner.kind === "agent" ? (agent?.name ?? t("channel.unknownAgent")) : "";
  const action = banner.kind === "agent" ? t("noAi.action") : t("noAi.banner.orgAction");
  // The DM's agent, for who may change its AI: its own "Thinks with", its accounts and "Add account" (the web's
  // "Who thinks"). Anyone else, and the whole workspace without an AI, Connect.
  const connect = () =>
    banner.kind === "agent" && opensAgentBrain(agent, meId, dir.memberById)
      ? openAgentBrain(banner.agentId, BRAIN_LIST)
      : openConnectAi(banner.agentId ? { agentId: banner.agentId } : {});
  const acts = banner.kind === "org" || mayConnectAi(agent, meId, org);
  const line =
    banner.kind === "agent" ? (
      <Text variant="small" tone="ink2" style={styles.strong}>
        {t(noAiStatusKey(status.data, banner.agentId), agentGrammar(name))}
      </Text>
    ) : null;
  return (
    <Notice icon="bolt" action={acts ? { label: action, onPress: connect } : undefined}>
      {banner.kind === "agent" ? (
        acts || !agent ? (
          line
        ) : (
          <InfoHint
            name={t("common.about", { label: t("noAi.banner.orgAction") })}
            text={noAiLockedLine(t, agent, ownerNameIn(agent, dir.memberById, roles))}
            variant="small"
          >
            {line}
          </InfoHint>
        )
      ) : banner.askInChat ? (
        <InfoHint name={t("common.about", { label: action })} text={t("noAi.banner.orgHint")} variant="small">
          <Text variant="small" tone="ink2" style={styles.strong}>
            {t("noAi.banner.org")}
          </Text>
        </InfoHint>
      ) : (
        <Text variant="small" tone="ink2" style={styles.strong}>
          {t("noAi.banner.org")}
        </Text>
      )}
    </Notice>
  );
}

const styles = StyleSheet.create({
  strong: { fontWeight: "600" },
});
