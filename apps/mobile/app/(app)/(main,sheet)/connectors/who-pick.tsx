import { useLocalSearchParams } from "expo-router";
import { WhoPickScreen } from "@/features/connectors/Access";

/** "Pick agents" of a connection (`id`), pushed over its "Who uses it". */
export default function ConnectorWhoPickRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <WhoPickScreen connectionId={id ?? ""} />;
}
