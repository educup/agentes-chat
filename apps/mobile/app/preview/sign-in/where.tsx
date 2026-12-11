import { useLocalSearchParams } from "expo-router";
import { WhereSheet } from "@/features/auth/WhereSheet";

/** "Where is your workspace?" as the server menu opens it (`get`: on having one's own), over the preview's pages. */
export default function PreviewSignInWhere() {
  const { get } = useLocalSearchParams<{ get?: string }>();
  return <WhereSheet get={get === "1"} />;
}
