import { type NativeStackNavigationOptions, Stack } from "expo-router";
import { useMemo } from "react";
import { coverBarOptions, usePushedOptions, useSideInsets } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";

/**
 * The sign-in preview's pages: the first screen and its e-mail step, with the sign-in pages' options (clear over the
 * sky, the system's back), as `(auth)/(pages)` gives them.
 */
export default function PreviewSignInPages() {
  const { colors } = useTheme();
  const pushed = usePushedOptions();
  const side = useSideInsets();
  const page = useMemo(
    (): NativeStackNavigationOptions => ({
      ...pushed,
      ...coverBarOptions,
      contentStyle: { backgroundColor: colors.bg, ...side },
    }),
    [pushed, colors.bg, side],
  );
  // The first screen is the app's start signed out: no back.
  const first = useMemo(
    (): NativeStackNavigationOptions => ({ ...page, gestureEnabled: false, headerBackVisible: false }),
    [page],
  );
  return (
    <Stack screenOptions={page}>
      <Stack.Screen name="index" options={first} />
    </Stack>
  );
}
