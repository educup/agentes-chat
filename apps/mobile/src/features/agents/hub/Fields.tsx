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

export function Choice({
  label,
  items,
  value,
  set,
}: {
  label: string;
  items: { id: string; name: string }[];
  value: string;
  set: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <GroupedList>
      <GroupedRow
        label={label}
        sub={items.find((item) => item.id === value)?.name ?? t("mobile.agentHubMobile.choose")}
        more
        disabled={!items.length}
        onPress={() =>
          chooseAction(
            label,
            items.map((item) => ({ label: item.name, onPress: () => set(item.id) })),
            t("common.cancel"),
          )
        }
      />
    </GroupedList>
  );
}
