import { type Agent, keys, useAgentDetail, useApi } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { firstName } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import {
  adminHoldOf,
  isPersonalAgent,
  ownPersonalAgent,
  personalLastActiveText,
} from "@agenteschat/client/lib/personal-agents";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedFooter, GroupedList, GroupedRow, useToast } from "@/ui";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { openAgentDelete } from "./DeleteAgentScreen";

/**
 * A personal agent on its profile (ADR 0283 §9, §12), the web's chips and ⋯ as rows: "Pessoal" to its owner, with who
 * paused it when an admin did; "Pessoal · de Ana" to an admin, who only pauses it, lets it work again or deletes it.
 * Nothing for a workspace agent.
 */
export function PersonalAgentGroup({ agent }: { agent: Agent }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const { org } = useOrg();
  const meId = useMeId();
  const dir = useDirectory();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const hold = useMutation({
    mutationFn: (held: boolean) => api.agents.setAdminHold(orgId, agent.id, held),
    onSuccess: (_out, held) => {
      toast({ title: t(held ? "personalAgents.paused" : "personalAgents.released") });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
    },
    onError: (e) => toast({ title: errorText(t, e), icon: "x" }),
  });
  const restricted = isPersonalAgent(agent) && !ownPersonalAgent(agent, meId);
  // To an admin, someone else's personal agent says only the day it was last active (ADR 0283 §9).
  const lastActive = useAgentDetail(orgId, agent.id, restricted).data?.lastActivityAt ?? null;
  if (!isPersonalAgent(agent)) return null;
  const own = ownPersonalAgent(agent, meId);
  const admin = !own && (can(org, "administrator") || can(org, "manage_agents"));
  const owner = agent.ownerName ?? (agent.ownerUserId ? dir.memberById.get(agent.ownerUserId)?.name : undefined);
  const held = adminHoldOf(agent);
  const by = held?.by ? dir.memberById.get(held.by)?.name : undefined;
  return (
    <>
      <GroupedList>
        <GroupedRow
          icon="lock"
          label={own || !owner ? t("personalAgents.chip") : t("personalAgents.chipOf", { owner: firstName(owner) })}
        />
        {restricted && lastActive ? (
          <GroupedRow icon="clock" label={personalLastActiveText(t, i18n.language, lastActive)} />
        ) : null}
        {held ? (
          <GroupedRow
            icon="pause"
            label={by ? t("personalAgents.heldBy", { name: firstName(by) }) : t("personalAgents.held")}
          />
        ) : null}
        {admin ? (
          <GroupedRow
            icon={held ? "play" : "pause"}
            label={held ? t("personalAgents.release") : t("personalAgents.pause")}
            disabled={hold.isPending}
            onPress={() => hold.mutate(!held)}
          />
        ) : null}
        {admin ? (
          <GroupedRow
            icon="x"
            label={t("agentPage.delete.button")}
            danger
            chevron
            onPress={() => openAgentDelete(agent.id)}
          />
        ) : null}
      </GroupedList>
      {own ? <GroupedFooter>{t("personalAgents.new.forMeHint")}</GroupedFooter> : null}
    </>
  );
}
