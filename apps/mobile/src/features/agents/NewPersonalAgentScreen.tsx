import { useAllAgents, useApi, useCreateAgent, useMembers, usePersonalAgentsSupport } from "@agenteschat/client";
import { type AiChoice, aiChoiceBrainInput } from "@agenteschat/client/lib/ai-choice";
import { errorText } from "@agenteschat/client/lib/errors";
import { handleForName, handleProblemText, takenHandles } from "@agenteschat/client/lib/new-agent";
import { AUTO } from "@agenteschat/client/lib/providers";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, TextInput } from "react-native";
import {
  EmptyState,
  GroupedField,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  useFieldText,
  useToast,
} from "@/ui";
import { AiChoiceFields } from "../ai/AiChoice";
import { useOpenDm } from "../new/useOpenDm";
import { RowBones } from "../roles/parts";
import { Gap, SettingsPage } from "../settings/parts";
import { useColors, useMeId, useOrgId } from "../shared/hooks";
import { successHaptic } from "../shared/parts";
import { ErrorLine, HandleInput } from "./HandleInput";
import { personalFormState } from "./new-agent";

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
  // Made, but its plan wasn't set: the agent stays, and "Tentar de novo" sets only its AI (never a second agent).
  const [stuck, setStuck] = useState<{ agentId: string; plan: AiChoice; reason: string } | null>(null);
  // Only a server that said it has personal agents (`api` 3): an older one drops `scope` and would make a workspace
  // agent. Reached by its address alone (a deep link), the screen waits for that answer.
  const support = usePersonalAgentsSupport();
  const handle = typed ?? handleForName(name);
  // The person's own namespace: the shared handles, the everyone words and their other personal agents' (ADR 0283 §3).
  const taken = useMemo(
    () => takenHandles(agents.data ?? [], members.data ?? [], undefined, meId),
    [agents.data, members.data, meId],
  );
  const problem = name.trim() || typed !== null ? handleProblemText(t, handle, taken) : null;
  /** Its plan once it exists: the computer it thinks on, then its "Quem pensa". */
  const setUp = async (agentId: string, plan: AiChoice) => {
    try {
      if (plan.machineId) await api.sandbox.setTarget(orgId, agentId, plan.machineId);
      await api.agents.setBrain(orgId, agentId, aiChoiceBrainInput(plan));
      setStuck(null);
      return true;
    } catch (e) {
      setStuck({ agentId, plan, reason: errorText(t, e) });
      return false;
    }
  };
  const done = (agentId: string) => {
    successHaptic();
    void openDm({ agentId });
  };
  const save = async () => {
    if (busy || personalFormState(support) !== "form") return;
    setBusy(true);
    try {
      if (stuck) {
        if (await setUp(stuck.agentId, stuck.plan)) done(stuck.agentId);
        return;
      }
      if (!name.trim() || problem) return;
      // Never a named workspace key: the workspace's default when admins lend it, else a plan of the person's.
      const model = ai?.brain === "model" ? (ai.model ?? AUTO) : AUTO;
      const agent = await create.mutateAsync({ name: name.trim(), handle, scope: "personal", model });
      if (ai && ai.brain !== "model" && !(await setUp(agent.id, ai))) return;
      done(agent.id);
    } catch (e) {
      toast({ title: errorText(t, e), icon: "x" });
    } finally {
      setBusy(false);
    }
  };
  const shows = personalFormState(support);
  if (shows !== "form")
    return (
      <SettingsPage title={t("personalAgents.new.forMe")}>
        {shows === "unsupported" ? (
          <EmptyState icon="agent" title={t("personalAgents.new.unsupported")} />
        ) : (
          <GroupedList>
            <RowBones />
            <RowBones name={56} />
          </GroupedList>
        )}
      </SettingsPage>
    );
  return (
    <SettingsPage
      title={t("personalAgents.new.forMe")}
      action={{
        label: stuck ? t("common.retry") : t("shell.createAgent"),
        onPress: () => void save(),
        disabled: busy || (!stuck && (!name.trim() || !!problem)),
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
            editable={!busy && !stuck}
            autoCapitalize="words"
            returnKeyType="next"
            accessibilityLabel={t("agentPage.fields.name")}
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
      <AiChoiceFields target={NEW_PERSONAL} value={ai} onChange={setAi} disabled={busy || !!stuck} />
      {stuck ? (
        <>
          <GroupedFooter>
            <ErrorLine text={t("personalAgents.new.setupFailed", { name: name.trim(), reason: stuck.reason })} />
          </GroupedFooter>
          <GroupedList>
            <GroupedRow icon="message" label={t("agent.chat")} chevron onPress={() => done(stuck.agentId)} />
          </GroupedList>
        </>
      ) : null}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  input: { flex: 1, paddingVertical: 12, paddingHorizontal: 0 },
});
