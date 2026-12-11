import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { planLabel, planMark } from "@agenteschat/client/lib/no-ai";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { AgentAvatar, Button, GroupedList, GroupedRow, ProviderLogo, SheetSky, useTheme } from "@/ui";
import { type ArrivalAgent, Head, StatusLine } from "./parts";

/** The plans named on the sheet, the ones most people already pay for; every other way is behind "More options". */
export const AI_CHOICES = ["claude", "chatgpt", "gemini"] as const;
export type AiChoice = (typeof AI_CHOICES)[number];

/** The sky over the words: the agent and the marks it would think with. */
const SKY = 112;
/** The agent standing on the sky's edge. */
const AGENT = 72;

/**
 * "Now, the AI you already pay for" (ADR 0264's addendum), the welcome's first sheet while the team can't think yet:
 * the first agent on the sky with the marks it could think with, the plan in force over the title when there is one
 * (its own line, 12 under the agent's feet and 8 over the title), the three plans most people have and every other
 * way, and "Connect later". Only words and taps: the sheet (`ArrivalAiSheet`) and the preview hand it what it shows.
 */
export function AiAskView({
  agent,
  plan,
  onPick,
  onMore,
  onLater,
}: {
  agent: ArrivalAgent;
  /** The plan in force, said over the title ("Team plan on"); null when no plan is known to be on. */
  plan: string | null;
  onPick: (choice: AiChoice) => void;
  onMore: () => void;
  onLater: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <SheetSky height={SKY}>
        <View style={styles.stage}>
          <AgentAvatar agent={agent.look} size={AGENT} framed={false} name={agent.name} />
          <ThinksWith />
        </View>
      </SheetSky>
      <Head
        line={plan ? <StatusLine text={plan} /> : undefined}
        title={t("onboarding.flow.ai.title")}
        lead={t("onboarding.flow.ai.lead", agentGrammar(agent.name))}
      />
      <GroupedList>
        {AI_CHOICES.map((choice) => (
          <GroupedRow
            key={choice}
            leading={<ProviderLogo id={planMark(choice)} size="sm" />}
            label={planLabel(t, choice)}
            sub={t(`connectAi.plan.${choice}.tiers`)}
            subLines={2}
            chevron
            onPress={() => onPick(choice)}
          />
        ))}
        <GroupedRow
          icon="key"
          label={t("mobile.arrival.ai.more")}
          sub={t("mobile.arrival.ai.moreLine")}
          subLines={2}
          chevron
          onPress={onMore}
        />
      </GroupedList>
      <Button variant="ghost" wide label={t("onboarding.flow.ai.later")} onPress={onLater} />
    </>
  );
}

/** A dotted line from the agent to the two marks it could think with: a drawing, said by the words under it. */
function ThinksWith() {
  const { colors } = useTheme();
  return (
    <View style={styles.with}>
      {[0, 1, 2, 3].map((i) => (
        <View key={i} style={[styles.dot, { backgroundColor: colors.agent }]} />
      ))}
      <ProviderLogo id="claude" size="sm" />
      <ProviderLogo id="openai" size="sm" />
    </View>
  );
}

const styles = StyleSheet.create({
  // The agent in the middle, its feet on the sky's edge; the marks beside it, level with its face.
  stage: { width: AGENT, height: AGENT },
  with: { position: "absolute", left: AGENT + 8, bottom: 24, flexDirection: "row", alignItems: "center", gap: 4 },
  dot: { width: 4, height: 4, borderRadius: 2 },
});
