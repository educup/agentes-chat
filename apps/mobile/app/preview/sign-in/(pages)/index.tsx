import { SignInScreen } from "@/features/auth/SignInScreen";
import { usePreviewLocale } from "@/features/preview/locale";
import { type TourStep, useTour } from "@/features/preview/tour";
import { router } from "@/ui/navigation";

const base = "/preview/sign-in";

/**
 * The walk: the first screen, the e-mail (here a screen of its own over it, as an invitation's sign-in opens it), back,
 * then the server menu's sheet over the first screen: "Where is your workspace?", and on having one's own (`get`).
 */
const STEPS: TourStep[] = [
  { name: "cover", ms: 3000 },
  { name: "email", ms: 3500, run: () => router.push(`${base}/email` as never), moves: true },
  { name: "email-back", ms: 1500, quiet: true, run: () => router.back(), moves: true },
  { name: "where", ms: 3500, run: () => router.push(`${base}/where` as never), moves: true },
  { name: "where-back", ms: 1500, quiet: true, run: () => router.back(), moves: true },
  { name: "where-get", ms: 3500, run: () => router.push(`${base}/where?get=1` as never), moves: true },
  { name: "where-get-back", ms: 1500, quiet: true, run: () => router.back(), moves: true },
  { name: "done", ms: 0 },
];

export default function PreviewSignInCover() {
  usePreviewLocale();
  useTour(STEPS);
  return <SignInScreen />;
}
