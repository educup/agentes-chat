import { useAllAgents, useApi, useCreateAgent, useMembers } from "@agenteschat/client";
import { type AiChoice, aiChoiceBrainInput } from "@agenteschat/client/lib/ai-choice";
import { errorText } from "@agenteschat/client/lib/errors";
import { handleForName, handleProblemText, takenHandles } from "@agenteschat/client/lib/new-agent";
import { AUTO } from "@agenteschat/client/lib/providers";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, TextInput } from "react-native";
import { GroupedField, GroupedFooter, GroupedHeader, GroupedList, useFieldText, useToast } from "@/ui";
import { AiChoiceFields } from "../ai/AiChoice";
import { useOpenDm } from "../new/useOpenDm";
import { Gap, SettingsPage } from "../settings/parts";
import { useColors, useMeId, useOrgId } from "../shared/hooks";
import { successHaptic } from "../shared/parts";
import { ErrorLine, HandleInput } from "./HandleInput";

/** The web's name field (the server takes up to this many characters). */
const NAME_MAX = 80;
/** The one picker's target: a personal agent still being made (ADR 0283 §8, its owner's plans or the workspace's key). */
const NEW_PERSONAL = { kind: "newAgent", personal: true } as const;

/**
 * "Para mim" (ADR 0283 §12), the phone's twin of the web's form: a name, its @ (checked here in the person's own
 * namespace, then by the server) and who thinks for it. It makes the person's own agent, which talks only to them, and
 * opens its conversation. The field waits for the person's tap.
 */
export function NewPersonalAgentScreen() {
  const { t } = useTranslation();
  const c = useColors();
  const words = useFieldText("body");
  const toast = useToast();
  const orgId = useOrgId();
  const meId = useMeId();
  const agents = useAllAgents(orgId);
  const members = useMembers(orgId);
  const create = useCreateAgent(orgId);
  const api = useApi();
  const openDm = useOpenDm();
  const [name, setName] = useState("");
  const [typed, setTyped] = useState<string | null>(null);
  const [ai, setAi] = useState<AiChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const handle = typed ?? handleForName(name);
  // The person's own namespace: the shared handles, the everyone words and their other personal agents' (ADR 0283 §3).
  const taken = useMemo(
    () => takenHandles(agents.data ?? [], members.data ?? [], undefined, meId),
    [agents.data, members.data, meId],
  );
  const problem = name.trim() || typed !== null ? handleProblemText(t, handle, taken) : null;
  const save = async () => {
    if (!name.trim() || problem || busy) return;
    setBusy(true);
    try {
      // Never a named workspace key: the workspace's default when admins lend it, else a plan of the person's.
      const model = ai?.brain === "model" ? (ai.model ?? AUTO) : AUTO;
      const agent = await create.mutateAsync({ name: name.trim(), handle, scope: "personal", model });
      if (ai && ai.brain !== "model") {
        // Its plan once it exists: the computer it thinks on, then its "Quem pensa"; its chat says what is missing.
        const plan = ai;
        await (async () => {
          if (plan.machineId) await api.sandbox.setTarget(orgId, agent.id, plan.machineId);
          await api.agents.setBrain(orgId, agent.id, aiChoiceBrainInput(plan));
        })().catch(() => undefined);
      }
      successHaptic();
      void openDm({ agentId: agent.id });
    } catch (e) {
      toast({ title: errorText(t, e), icon: "x" });
      setBusy(false);
    }
  };
  return (
    <SettingsPage
      title={t("personalAgents.new.forMe")}
      action={{
        label: t("shell.createAgent"),
        onPress: () => void save(),
        disabled: busy || !name.trim() || !!problem,
      }}
    >
      <Gap />
      <GroupedList>
        <GroupedField label={t("agentPage.fields.name")}>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholderTextColor={c.faint}
            maxLength={NAME_MAX}
            editable={!busy}
            autoCapitalize="words"
            returnKeyType="next"
            style={[styles.input, words, { color: c.ink }]}
          />
        </GroupedField>
        <GroupedField label={t("agentPage.fields.handle")}>
          <HandleInput
            value={handle}
            onChangeText={(v) => setTyped(v.toLowerCase())}
            label={t("agentPage.fields.handle")}
            ok={!problem && handle.length > 0}
          />
        </GroupedField>
      </GroupedList>
      {problem ? (
        <GroupedFooter>
          <ErrorLine text={problem} />
        </GroupedFooter>
      ) : (
        <GroupedFooter>{t("personalAgents.new.forMeHint")}</GroupedFooter>
      )}
      <GroupedHeader>{t("aiHub.whoThinks")}</GroupedHeader>
      <AiChoiceFields target={NEW_PERSONAL} value={ai} onChange={setAi} disabled={busy} />
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  input: { flex: 1, paddingVertical: 12, paddingHorizontal: 0 },
});
