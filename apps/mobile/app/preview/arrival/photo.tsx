import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { useTranslation } from "react-i18next";
import { sinceDate } from "@/features/arrival/ArrivalSheets";
import { PREVIEW_LEAD, PREVIEW_PERSON, PREVIEW_PLAN, PREVIEW_WORDS } from "@/features/arrival/preview";
import { WelcomeView } from "@/features/arrival/WelcomeView";
import { SheetScreen } from "@/ui";

const nothing = () => undefined;

/** Measuring builds only: the welcome's photo with the team on stand-in words, the first delivery under way. */
export default function PreviewArrivalPhoto() {
  const { t, i18n } = useTranslation();
  const who = agentGrammar(PREVIEW_LEAD.name);
  const org = PREVIEW_WORDS.org;
  return (
    <SheetScreen fit>
      <WelcomeView
        agent={PREVIEW_LEAD}
        person={PREVIEW_PERSON}
        say={t("onboarding.celebrate.say", { first: PREVIEW_WORDS.first })}
        eyebrow={t("onboarding.celebrate.eyebrow", { org, date: sinceDate(null, i18n.language) })}
        title={t("onboarding.celebrate.title", { org })}
        rows={[
          { key: "plan", state: "done", text: t("onboarding.celebrate.plan", { name: PREVIEW_PLAN }) },
          { key: "ai", state: "done", text: t("onboarding.celebrate.aiDone", { label: "Claude" }) },
          {
            key: "delivery",
            state: "working",
            text: t("onboarding.areas.list.support.working", { ...who, org }),
            sub: t("onboarding.celebrate.workingLine"),
          },
        ]}
        onEnter={nothing}
        onPhoto={nothing}
      />
    </SheetScreen>
  );
}
