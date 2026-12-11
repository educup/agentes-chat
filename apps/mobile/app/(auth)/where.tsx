import { useLocalSearchParams } from "expo-router";
import { WhereSheet } from "@/features/auth/WhereSheet";

/** "Where is your workspace?", from the sign-in's server menu, as a native form sheet (`get`: on having one's own). */
export default function Where() {
  const { get } = useLocalSearchParams<{ get?: string }>();
  return <WhereSheet get={get === "1"} />;
}
