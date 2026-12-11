import { PLAN_CHOICES } from "@agenteschat/client/lib/no-ai";
import { useLocalSearchParams } from "expo-router";
import { AgentSignInScreen } from "@/features/ai/AgentSignInScreen";

/**
 * An agent's own sign-in to a plan (`brain-flow.ts`): `plan`, `again` (a login signed in again), `email` (one more
 * login of an account other agents use), `from` (the message answered once it can think), `back` (the screens its end
 * takes away).
 */
export default function AgentSignInRoute() {
  const p = useLocalSearchParams<{
    id: string;
    plan?: string;
    again?: string;
    email?: string;
    from?: string;
    back?: string;
  }>();
  const plan = PLAN_CHOICES.find((c) => c === p.plan) ?? "claude";
  return (
    <AgentSignInScreen
      agentId={p.id ?? ""}
      plan={plan}
      {...(p.again ? { again: p.again } : {})}
      {...(p.email ? { email: p.email } : {})}
      {...(p.from ? { from: p.from } : {})}
      back={Math.max(1, Number(p.back) || 1)}
    />
  );
}
