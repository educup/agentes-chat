import { useTranslation } from "react-i18next";
import { GroupedHeader, GroupedList, GroupedRow } from "@/ui";
import { PasteField } from "../../ai/parts";
import { chooseAction } from "../../settings/parts";

export function Field({
  label,
  value,
  set,
  secret = false,
}: {
  label: string;
  value: string;
  set: (value: string) => void;
  secret?: boolean;
}) {
  return (
    <>
      <GroupedHeader>{label}</GroupedHeader>
      <PasteField label={label} value={value} onChangeText={set} onPasted={set} secret={secret} />
    </>
  );
}

export function Choice(props: ChoiceProps) {
  return (
    <GroupedList>
      <ChoiceRow {...props} />
    </GroupedList>
  );
}

interface ChoiceProps {
  label: string;
  items: { id: string; name: string }[];
  value: string;
  set: (value: string) => void;
}

export function ChoiceRow({ label, items, value, set }: ChoiceProps) {
  const { t } = useTranslation();
  return (
    <GroupedRow
      label={label}
      value={items.find((item) => item.id === value)?.name ?? t("mobile.agentHubMobile.choose")}
      menu
      disabled={!items.length}
      onPress={() =>
        chooseAction(
          label,
          items.map((item) => ({ label: item.name, checked: item.id === value, onPress: () => set(item.id) })),
          t("common.cancel"),
        )
      }
    />
  );
}
