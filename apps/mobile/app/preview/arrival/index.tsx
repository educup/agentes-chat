import { StyleSheet, View } from "react-native";
import { PREVIEW_KINDS, setPreviewPage } from "@/features/arrival/preview";
import { usePreviewLocale } from "@/features/preview/locale";
import { type TourStep, useTour } from "@/features/preview/tour";
import { router } from "@/ui/navigation";
import { useTheme } from "@/ui/theme";

/** How long each sheet stays in view: the pictures' script waits 1.5 s after a step, then takes one. */
const SHOW_MS = 3500;
/** A sheet going before the next comes up. */
const CLOSE_MS = 1000;

const open = (path: string) => () => router.push(path as never);
const close = () => router.back();

/**
 * The walk: each sheet of the welcome in the order the app opens them, the system's questions one after the other in
 * their sheet and the tour page by page, as Next moves them. Each step is said in the device log (`useTour`).
 */
const STEPS: TourStep[] = [
  { name: "arrival-ai", ms: SHOW_MS, run: open("/preview/arrival/ai"), moves: true },
  { name: "close-ai", ms: CLOSE_MS, run: close, quiet: true, moves: true },
  { name: "arrival-photo", ms: SHOW_MS, run: open("/preview/arrival/photo"), moves: true },
  { name: "close-photo", ms: CLOSE_MS, run: close, quiet: true, moves: true },
  // The system's questions this phone asks (no photos on Android), one after the other in their sheet.
  ...PREVIEW_KINDS.map((kind, i) => ({
    name: `arrival-${kind}`,
    ms: SHOW_MS,
    run: () => {
      setPreviewPage({ kind });
      if (i === 0) open("/preview/arrival/permissions")();
    },
    moves: i === 0,
  })),
  { name: "close-permissions", ms: CLOSE_MS, run: close, quiet: true, moves: true },
  {
    name: "arrival-tour-1",
    ms: SHOW_MS,
    run: () => {
      setPreviewPage({ page: 0 });
      open("/preview/arrival/tour")();
    },
    moves: true,
  },
  ...[2, 3, 4, 5, 6, 7].map((n) => ({
    name: `arrival-tour-${n}`,
    ms: SHOW_MS,
    run: () => setPreviewPage({ page: n - 1 }),
  })),
  { name: "close-tour", ms: CLOSE_MS, run: close, quiet: true, moves: true },
  { name: "done", ms: 0 },
];

/** Measuring builds only: the screen under the welcome's sheets, and the script that opens them. */
export default function PreviewArrivalUnder() {
  usePreviewLocale();
  const { colors } = useTheme();
  useTour(STEPS);
  return <View style={[styles.fill, { backgroundColor: colors.bg }]} />;
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
