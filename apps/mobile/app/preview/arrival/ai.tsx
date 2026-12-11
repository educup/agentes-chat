import { useTranslation } from "react-i18next";
import { AiAskView } from "@/features/arrival/AiAskView";
import { PREVIEW_LEAD, PREVIEW_PLAN } from "@/features/arrival/preview";
import { SheetScreen } from "@/ui";

const nothing = () => undefined;

/** Measuring builds only: the welcome's AI sheet on stand-in words. */
export default function PreviewArrivalAi() {
  const { t } = useTranslation();
  return (
    <SheetScreen fit>
      <AiAskView
        agent={PREVIEW_LEAD}
        plan={t("onboarding.celebrate.plan", { name: PREVIEW_PLAN })}
        onPick={nothing}
        onMore={nothing}
        onLater={nothing}
      />
    </SheetScreen>
  );
}
