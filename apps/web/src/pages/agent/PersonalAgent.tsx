import type { Agent } from "@agenteschat/client";
import { keys, useAgentDetail } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { firstName, relativeTime } from "@agenteschat/client/lib/format";
import { adminHoldOf, isPersonalAgent, ownPersonalAgent } from "@agenteschat/client/lib/personal-agents";
import { Chip, MenuItem } from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/*
 * A personal agent on its page (ADR 0283 §9, §12): its owner reads "Pessoal" and, when an admin paused it, who did;
 * an admin reads whose it is, sees its configuration and only pauses, lets it go or deletes it. What it reads (its
 * "Acesso" card) comes with its reach (ADR 0283 §5), in `PersonalReachSlot`.
 */

/** Under its name: "Pessoal" to its owner, "Pessoal · de Ana" to an admin; a pause shows beside it. */
export function PersonalAgentChips({ agent }: { agent: Agent }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  // To an admin, someone else's personal agent says only when it was last active (ADR 0283 §9).
  const restricted = isPersonalAgent(agent) && !ownPersonalAgent(agent, me.user.id);
  const lastActive = useAgentDetail(org.id, agent.id, restricted).data?.lastActivityAt ?? null;
  if (!isPersonalAgent(agent)) return null;
  const owner = agent.ownerName ?? (agent.ownerUserId ? dir.memberById.get(agent.ownerUserId)?.name : undefined);
  const hold = adminHoldOf(agent);
  const by = hold?.by ? dir.memberById.get(hold.by)?.name : undefined;
  return (
    <>
      <Chip icon="lock">
        {ownPersonalAgent(agent, me.user.id) || !owner
          ? t("personalAgents.chip")
          : t("personalAgents.chipOf", { owner: firstName(owner) })}
      </Chip>
      {restricted && lastActive && (
        <Chip icon="clock">{t("members.seen", { when: relativeTime(t, i18n.language, lastActive) })}</Chip>
      )}
      {hold && (
        <Chip icon="pause" tone="waiting">
          {by ? t("personalAgents.heldBy", { name: firstName(by) }) : t("personalAgents.held")}
        </Chip>
      )}
    </>
  );
}

/**
 * The ⋯ entries an admin has on someone's personal agent (ADR 0283 §9): pause it or let it work again, and delete it
 * (`onDelete`, the page's own confirmation). Nothing for anyone else.
 */
export function PersonalAgentAdminItems({ agent, onDelete }: { agent: Agent; onDelete: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const hold = useMutation({
    mutationFn: (held: boolean) => api.agents.setAdminHold(org.id, agent.id, held),
    onSuccess: (_out, held) => {
      toast.show(t(held ? "personalAgents.paused" : "personalAgents.released"));
      void qc.invalidateQueries({ queryKey: keys.agents(org.id) });
    },
    onError: (error) => toast.show(errorText(t, error), "error"),
  });
  if (!watchesPersonalAgent(org, agent, me.user.id)) return null;
  const held = adminHoldOf(agent) !== null;
  return (
    <>
      <MenuItem icon={held ? "play" : "pause"} disabled={hold.isPending} onSelect={() => hold.mutate(!held)}>
        {held ? t("personalAgents.release") : t("personalAgents.pause")}
      </MenuItem>
      <MenuItem icon="trash" danger onSelect={onDelete}>
        {t("agentPage.delete.button")}
      </MenuItem>
    </>
  );
}

/** An admin looking at someone else's personal agent: its configuration, never its conversations; hold and delete. */
export const watchesPersonalAgent = (org: { permissions?: readonly string[] }, agent: Agent, meId: string): boolean =>
  isPersonalAgent(agent) &&
  !ownPersonalAgent(agent, meId) &&
  Boolean(org.permissions?.includes("administrator") || org.permissions?.includes("manage_agents"));

/**
 * Where a personal agent's "Acesso" card goes (ADR 0283 §12: "Canais" and "Mensagens diretas", each "Só onde eu
 * chamar", "Todos os meus" or "Alguns", and "Nunca lê conversas confidenciais"): it comes with what it reads (§5, its
 * own pull request). Until then nothing shows here.
 */
export function PersonalReachSlot(_props: { agent: Agent }) {
  return null;
}
