import { managesAgent, seesDetails } from "@agenteschat/client/lib/audience";
import { isPersonalAgent } from "@agenteschat/client/lib/personal-agents";
import { isRightHand } from "@agenteschat/client/lib/right-hand";
import { Field, Select, SettingNote } from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { LoadingList } from "../Loading";
import { useOrg } from "../org-context";
import { Hub } from "./Tools";

export function RoleTools({ roleId }: { roleId: string }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const { t } = useTranslation();
  const [id, set] = useState("");
  const agents = dir.agents.filter(
    (a) => !a.former && !isRightHand(a) && !isPersonalAgent(a) && managesAgent(a) && seesDetails(a),
  );
  const agent = agents.find((a) => a.id === id);
  if (dir.loading) return <LoadingList count={2} />;
  if (!agents.length) return <SettingNote icon="lock">{t("agentHubWeb.managers")}</SettingNote>;
  return (
    <div className="hub-stack">
      <Field id="hub-agent" label={t("shell.agents")}>
        <Select
          value={id}
          onValueChange={set}
          options={agents.map((a) => ({ value: a.id, label: a.name }))}
          placeholder={t("agentPicker.search")}
        />
      </Field>
      {agent && <Hub key={id} agent={agent} roleId={roleId} />}
    </div>
  );
}
