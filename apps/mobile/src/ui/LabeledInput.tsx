import { TextInput } from "react-native";
import { GroupedField, GroupedList } from "./Grouped";
import { useFieldText } from "./Text";
import { useTheme } from "./theme";
export function LabeledInput({
  label,
  value,
  onChangeText,
  multiline,
}: {
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  multiline: boolean;
}) {
  const { colors } = useTheme();
  const font = useFieldText("body");
  return (
    <GroupedList>
      <GroupedField label={label} stacked>
        <TextInput
          accessibilityLabel={label}
          value={value}
          onChangeText={onChangeText}
          multiline={multiline}
          style={[font, { color: colors.ink, minHeight: multiline ? 96 : 44 }]}
        />
      </GroupedField>
    </GroupedList>
  );
}
