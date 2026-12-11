import { useTranslation } from "react-i18next";
import { PREVIEW_PLAN, PREVIEW_WORDS, setPreviewPage, usePreviewPage } from "@/features/arrival/preview";
import { TourView } from "@/features/arrival/TourView";
import { SheetSurface } from "@/ui/SheetSurface";

const nothing = () => undefined;

/** Measuring builds only: the tour on stand-in words, the walk turning its pages as Next does. */
export default function PreviewArrivalTour() {
  const { t } = useTranslation();
  const { page } = usePreviewPage();
  return (
    <SheetSurface fit>
      <TourView
        words={PREVIEW_WORDS}
        ready={[
          { key: "plan", state: "done", text: t("arrival.welcome.ready.rows.plan", { plan: PREVIEW_PLAN }) },
          { key: "ai", state: "done", text: t("arrival.welcome.ready.rows.ai", { label: "Claude" }) },
          {
            key: "people",
            state: "todo",
            text: t("arrival.welcome.ready.rows.peopleTodo"),
            action: { label: t("arrival.welcome.ready.rows.peopleAction"), onPress: nothing },
          },
          {
            key: "apps",
            state: "todo",
            text: t("arrival.welcome.ready.rows.appsTodo"),
            action: { label: t("arrival.welcome.ready.rows.appsAction"), onPress: nothing },
          },
        ]}
        page={page}
        onPage={(next) => setPreviewPage({ page: next })}
        onClose={nothing}
        onDone={nothing}
      />
    </SheetSurface>
  );
}
