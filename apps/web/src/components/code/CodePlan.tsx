import type { CodeSession } from "@agenteschat/client";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { planCells, planCellTitles } from "@agenteschat/client/lib/missions";
import { Icon } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import { MissionStrip, PlanBoxes } from "@/components/missions/MissionBits";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

/**
 * The plan its CLI keeps (ADR 0215 §14), pinned on top of the session's conversation as a mission's is: whose plan,
 * how far it got (the mission's strip) and its boxes. It folds to that one line. Nothing while there is no plan.
 */
export function CodePlanCard({ session }: { session: CodeSession }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const items = session.plan?.items ?? [];
  if (items.length === 0) return null;
  const name = dir.liveAgentName(session.agentId) ?? "";
  const done = items.filter((i) => i.status === "done").length;
  const count = items.length;
  return (
    <details className="code-plan" open>
      <summary className="code-plan__head">
        <b className="code-plan__title">
          {t("missions.plan.cap", { executor: name, context: agentGrammar(name).context })}
        </b>
        <span className="code-plan__count">{t("missions.items", { done, count })}</span>
        <MissionStrip
          cells={planCells(items)}
          titles={planCellTitles(items)}
          agentId={session.agentId}
          label={t("missions.itemsLabel", { done, count })}
        />
        <Icon name="chevronDown" size={16} className="code-plan__fold" />
      </summary>
      <PlanBoxes items={items} />
    </details>
  );
}
