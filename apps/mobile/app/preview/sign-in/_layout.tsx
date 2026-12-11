import { Sheet } from "@lodev09/react-native-true-sheet/navigation/expo-router";
import { PERF_BENCH } from "@/lib/perf-bench";
import { LandOn } from "@/ui/navigation";
import { useRouteSheetOptions } from "@/ui/Sheet";

/** A link straight to the sheet still has the first screen under it, as in `(auth)`. */
export const unstable_settings = { anchor: "(pages)" };

/**
 * Measuring builds only: the sign-in as `(auth)` lays it out, its pages (`(pages)`) and "Where is your workspace?" as
 * a route sheet over them, walked by a script (`agenteschat://preview/sign-in`: android.yml's `screens`). A store build
 * has none of this: the route leaves for the app's start.
 */
export default function PreviewSignIn() {
  return PERF_BENCH ? <Sheets /> : <LandOn href="/" />;
}

function Sheets() {
  const sheet = useRouteSheetOptions();
  return (
    <Sheet>
      <Sheet.Screen name="(pages)" />
      <Sheet.Screen name="where" options={sheet(["auto"])} />
    </Sheet>
  );
}
