import { QUALITY_MEASURES, type QualityMeasure, type useAgentPerformance } from "@agenteschat/client";
import { qualityValue } from "@agenteschat/client/lib/team-week";
import { useTranslation } from "react-i18next";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, type IconName } from "@/ui";

const ICONS: Record<QualityMeasure, IconName> = {
  redo: "redo",
  failed: "stop",
  slow: "clock",
  refused: "lock",
  setbacks: "undo",
  cost: "wallet",
};

/**
 * "Desempenho" on the agent's profile (the web's card on Atividade): its last seven days against its usual week, the
 * measure far off its usual in the danger tone. Asked by the profile's reads (`useAgentProfileReads`), only for who
 * decides for it and never for someone else's personal agent: unasked, or a failure, shows none.
 */
export function PerformanceSection({ perf }: { perf: ReturnType<typeof useAgentPerformance> }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const data = perf.data;
  if (!data || data.week.runs + data.week.failed === 0) return null;
  // Money only for who may see usage: the server sends no cost to anyone else.
  const shown = QUALITY_MEASURES.filter((m) => data.now[m] != null || data.usual[m] != null);
  return (
    <>
      <GroupedHeader>{t("agentPage.performance.title")}</GroupedHeader>
      <GroupedList>
        {shown.map((m) => {
          const now = data.now[m];
          const usual = data.usual[m];
          return (
            <GroupedRow
              key={m}
              icon={ICONS[m]}
              label={t(`agentPage.performance.${m}`)}
              value={now == null ? t("agentPage.performance.none") : qualityValue(t, locale, m, now)}
              {...(data.flag?.measure === m ? { valueTone: "danger" as const } : {})}
              sub={[
                usual == null
                  ? t("agentPage.performance.noUsual")
                  : t(m === "redo" || m === "setbacks" ? "teamWeek.quality.usualWeek" : "teamWeek.quality.usual", {
                      usual: qualityValue(t, locale, m, usual),
                    }),
                data.flag?.measure === m ? t("agentPage.performance.off") : null,
              ]
                .filter(Boolean)
                .join(" ")}
            />
          );
        })}
      </GroupedList>
      <GroupedFooter>{t("agentPage.performance.runs", { count: data.week.runs })}</GroupedFooter>
    </>
  );
}
