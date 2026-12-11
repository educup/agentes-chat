import { PermissionsView } from "@/features/arrival/PermissionsView";
import { PREVIEW_HAND, PREVIEW_KINDS, usePreviewPage } from "@/features/arrival/preview";
import { SheetSurface } from "@/ui/SheetSurface";

const nothing = () => undefined;

/** Measuring builds only: the pages before the system's three questions, the walk moving from one to the next. */
export default function PreviewArrivalPermissions() {
  const { kind } = usePreviewPage();
  return (
    <SheetSurface fit>
      <PermissionsView
        kind={kind}
        index={PREVIEW_KINDS.indexOf(kind)}
        total={PREVIEW_KINDS.length}
        agent={PREVIEW_HAND}
        busy={false}
        onContinue={nothing}
      />
    </SheetSurface>
  );
}
