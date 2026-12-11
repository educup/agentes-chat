import { FIRST_AREAS } from "@agenteschat/client/lib/first-areas";
import type { Expression } from "@agenteschat/ui/agent/engine";
import { useWindowDimensions, View } from "react-native";
import Animated, { Easing, FadeInUp } from "react-native-reanimated";
import { AgentAvatar } from "@/agent/AgentAvatar";
import type { AgentLookInput } from "@/agent/looks";
import type { AgentMode } from "@/agent/poses";
import { agentLook } from "@/features/shared/logic";
import { useTheme } from "@/ui/theme";
import { signInTeamSizes } from "./sign-in-team";

/** The app's own agent, in the middle. */
const APP_AGENT: AgentLookInput = { color: "sky", eyes: "round", id: "agentes" };

/**
 * Who stands beside it: four of the agents a workspace starts with (support, sales, the day, tech), so the first
 * screen already shows a team, not a logo. Their looks are the onboarding's own (`FIRST_AREAS`).
 */
const SIDES: readonly AgentLookInput[] = (["support", "sales", "day", "tech"] as const).map((area) => ({
  ...agentLook({ appearance: FIRST_AREAS[area].look }),
  id: `sign-in-${area}`,
}));

/**
 * The team on the sign-in's sky: the app's agent in the middle, two of the team on each side, their feet on the sky's
 * edge. They take part in the sign-in: on the e-mail they look down at the field (`gaze`), over a password they shut
 * their eyes, the middle one winking while it is shown and frowning at a wrong one (`expression`: the middle agent's
 * face; the sides keep theirs shut when it is any of those). On the first screen (`cover`) they are larger and rise
 * onto the horizon once, the middle one first; with reduced motion they are simply there.
 */
export function SignInTeam({
  cover = false,
  gaze,
  expression,
  mode = "idle",
}: {
  cover?: boolean;
  gaze?: "down" | undefined;
  expression?: Expression | undefined;
  /** The middle agent's: at work while a request is out. */
  mode?: AgentMode;
}) {
  const { reducedMotion } = useTheme();
  const { width } = useWindowDimensions();
  const size = signInTeamSizes(width, cover);
  // Over a password the whole team looks away; only the middle one reacts.
  const sides: Expression | undefined =
    expression === "closed" || expression === "wink" || expression === "cross" ? "closed" : undefined;
  const rise = (order: number) =>
    !cover || reducedMotion
      ? undefined
      : FadeInUp.duration(360)
          .delay(80 + order * 60)
          .easing(Easing.bezier(0.23, 1, 0.32, 1))
          .withInitialValues({ transform: [{ translateY: 12 }] });
  const side = (look: AgentLookInput, order: number) => (
    <Animated.View key={look.id} entering={rise(order)}>
      <AgentAvatar agent={look} size={size.side} gaze={gaze} expression={sides} framed={false} />
    </Animated.View>
  );
  const [a, b, c, d] = SIDES as [AgentLookInput, AgentLookInput, AgentLookInput, AgentLookInput];
  return (
    <View
      style={{ flexDirection: "row", alignItems: "flex-end", gap: size.gap }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: size.pair }}>
        {side(a, 2)}
        {side(b, 1)}
      </View>
      <Animated.View entering={rise(0)}>
        <AgentAvatar agent={APP_AGENT} size={size.lead} mode={mode} gaze={gaze} expression={expression} />
      </Animated.View>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: size.pair }}>
        {side(c, 1)}
        {side(d, 2)}
      </View>
    </View>
  );
}
