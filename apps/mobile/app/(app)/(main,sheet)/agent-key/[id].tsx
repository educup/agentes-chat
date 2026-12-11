import { useLocalSearchParams } from "expo-router";
import { AgentKeyScreen } from "@/features/ai/AgentKeyScreen";

/** An agent's API key (`brain-flow.ts`): `provider` the maker a notice named, `from` and `back` as a sign-in's. */
export default function AgentKeyRoute() {
  const p = useLocalSearchParams<{ id: string; provider?: string; from?: string; back?: string }>();
  return (
    <AgentKeyScreen
      agentId={p.id ?? ""}
      {...(p.provider ? { provider: p.provider } : {})}
      {...(p.from ? { from: p.from } : {})}
      back={Math.max(1, Number(p.back) || 1)}
    />
  );
}
