import { Text as RNText } from "react-native";
import { Icon } from "@/ui";
import { useColors } from "../shared/hooks";

/**
 * A link in a message the reader can't open (a message or a file out of reach, deleted, or in a place they don't
 * see): its words in the quiet tone, regular, after a lock, with no plate, so it reads as a line of the message, never
 * as a highlighted word or a pill one could tap.
 */
export function UnreachableRef({ label }: { label: string }) {
  const c = useColors();
  return (
    <RNText accessibilityLabel={label} style={{ color: c.muted }}>
      <Icon name="lock" size={14} color={c.muted} /> {label}
    </RNText>
  );
}
