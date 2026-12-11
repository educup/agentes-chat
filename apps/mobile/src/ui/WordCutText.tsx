import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { Text, type TextProps } from "./Text";
import { wordCut } from "./word-cut";

const HIDDEN = {
  pointerEvents: "none",
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants",
} as const;

/**
 * One line of words at most `room` wide, cut after its last whole word with "…" when they don't fit (`wordCut`): a
 * thread's first words as its title. Measured off screen: whole, and when longer than the room, wrapped an "…"
 * narrower. Until then, and if they fit, the words as given.
 */
export function WordCutText({
  room,
  children: text,
  ...props
}: Omit<TextProps, "children" | "numberOfLines"> & { room: number; children: string }) {
  const [natural, setNatural] = useState<{ of: string; width: number } | null>(null);
  const [dots, setDots] = useState(0);
  const [cut, setCut] = useState<{ of: string; room: number; text: string | null } | null>(null);
  const over = dots > 0 && natural?.of === text && natural.width > room;
  const shown = over && cut?.of === text && cut.room === room ? (cut.text ?? text) : text;
  return (
    <>
      <Text {...props} numberOfLines={1}>
        {shown}
      </Text>
      <View style={styles.whole} {...HIDDEN}>
        <Text
          {...props}
          numberOfLines={1}
          onLayout={(e) => {
            const width = e.nativeEvent.layout.width;
            setNatural((was) => (was?.of === text && was.width === width ? was : { of: text, width }));
          }}
        >
          {text}
        </Text>
        <Text {...props} numberOfLines={1} onLayout={(e) => setDots(e.nativeEvent.layout.width)}>
          …
        </Text>
      </View>
      {over ? (
        <View style={[styles.wrapped, { width: Math.max(0, room - dots) }]} {...HIDDEN}>
          <Text
            {...props}
            onTextLayout={(e) => {
              const next = wordCut(e.nativeEvent.lines.map((l) => l.text));
              setCut((was) =>
                was?.of === text && was.room === room && was.text === next ? was : { of: text, room, text: next },
              );
            }}
          >
            {text}
          </Text>
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  whole: { position: "absolute", top: 0, left: 0, width: 4000, alignItems: "flex-start", opacity: 0 },
  wrapped: { position: "absolute", top: 0, left: 0, opacity: 0 },
});
