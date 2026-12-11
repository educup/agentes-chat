import { type NativeStackNavigationOptions, Stack } from "expo-router";
import { useMemo } from "react";
import { SheetHostProvider } from "@/features/shared/SheetHost";
import { PERF_BENCH } from "@/lib/perf-bench";
import { coverBarOptions, LandOn, usePushedOptions } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";

/**
 * Measuring builds only: the first run's steps on stand-in data (`features/preview/onboarding`), pushed one over the
 * other with the first run's own options (clear over the sky, the system's back), walked by a script
 * (`agenteschat://preview/onboarding`: android.yml's `screens`). A store build has none of this.
 */
export default function PreviewOnboardingStack() {
  return PERF_BENCH ? <Steps /> : <LandOn href="/" />;
}

function Steps() {
  const { colors } = useTheme();
  const pushed = usePushedOptions();
  const page = useMemo(
    (): NativeStackNavigationOptions => ({
      ...pushed,
      ...coverBarOptions,
      contentStyle: { backgroundColor: colors.bg },
    }),
    [pushed, colors.bg],
  );
  // The first page is the app's start: no back, and no swipe back.
  const first = useMemo(
    (): NativeStackNavigationOptions => ({ ...page, gestureEnabled: false, headerBackVisible: false }),
    [page],
  );
  return (
    <SheetHostProvider>
      <Stack screenOptions={page}>
        <Stack.Screen name="index" options={first} />
      </Stack>
    </SheetHostProvider>
  );
}
