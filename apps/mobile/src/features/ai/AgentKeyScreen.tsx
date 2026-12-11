import type { Credential } from "@agenteschat/client";
import { keys, useApi, useModels } from "@agenteschat/client";
import { CUSTOM_PROVIDER } from "@agenteschat/client/lib/endpoints";
import { errorText } from "@agenteschat/client/lib/errors";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { can } from "@agenteschat/client/lib/permissions";
import {
  keyLooksValid,
  keyName,
  keyStepHint,
  keyThinks,
  PROVIDERS,
  providerGuess,
  providerLabel,
  providerOf,
  providersForKey,
} from "@agenteschat/client/lib/providers";
import { settleSavedKey } from "@agenteschat/client/lib/right-hand";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Icon,
  Locked,
  ProviderLogo,
  Text,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { useDirectory, useMeId } from "../shared/hooks";
import { changesAgentAi } from "../shared/owner";
import { pickOne } from "../shared/PickerSheet";
import { useConnectKey } from "./ConnectAi";
import { AgentScene } from "./ConnectScene";
import { CoverStep } from "./CoverStep";
import { answerOnce, type KeyDraft } from "./connect-flow";
import { EndpointForm } from "./EndpointForm";
import { Note, OpenPage, PasteField, PlanHoldNote, Step, StepsCard, usePlanHold } from "./parts";

/**
 * An agent's API key in one screen (ADR 0032, addendum of 2026-12-10), the web's "Quem pensa" key on the phone: pushed
 * from the agent's "Add account" (or a plan that can't sign in on its computer). The night with the agent and a key
 * over the step's title; whose key it is (the makers in the app's sheet, searchable, "Outro provedor" last: an
 * endpoint's own form), where its keys are made and the key; then one button at the foot, over the keyboard, that saves
 * it and puts the agent on it. Back on "Thinks with" (`back`), which says it there. `provider`: the maker a notice
 * named. Only who adds the workspace's keys sees it whole.
 */
export function AgentKeyScreen({
  agentId,
  provider,
  from,
  back = 1,
}: {
  agentId: string;
  provider?: string;
  from?: string;
  back?: number;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const hold = usePlanHold(orgId, org);
  const dir = useDirectory();
  const meId = useMeId();
  const agent = dir.agentById.get(agentId);
  const name = agent?.name ?? "";
  const g = agentGrammar(name);
  const models = useModels().data?.models ?? [];
  const allowed = changesAgentAi(dir.memberById, meId, agent) && can(org, "manage_credentials");
  const [draft, setDraft] = useState<KeyDraft>(() => ({
    provider: providerGuess(undefined, provider),
    custom: provider === CUSTOM_PROVIDER,
    text: "",
  }));
  const form = useConnectKey(orgId, draft, (patch) => setDraft((now) => ({ ...now, ...patch })));
  const [touched, setTouched] = useState(false);
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const maker = providerOf(form.provider);
  const hint = maker && keyStepHint(maker);
  const clean = form.key.trim();
  const valid = keyLooksValid(form.provider, clean);
  const wrong = touched && clean.length > 0 && !valid;
  const others = wrong ? providersForKey(clean) : [];
  const site = maker ? new URL(`https://${maker.site}`) : null;

  // Done: the agent thinks with the key now. Back on "Thinks with", which says so with "Undo".
  const finish = () => {
    void qc.invalidateQueries({ queryKey: keys.aiStatus(orgId) });
    if (from) answerOnce(from, (id) => api.chat.answerNow(orgId, id));
    router.dismiss(back);
  };
  /** The agent onto a key saved here (a catalog maker's, or an endpoint's with its models' tests just run). */
  const settle = async (key: Credential) => {
    setBusy(true);
    try {
      await settleSavedKey(
        api,
        orgId,
        key,
        { id: agentId, name, model: agent?.model, brain: agent?.brain?.kind },
        models,
      );
      for (const k of [keys.agents(orgId), keys.settings(orgId), keys.agentBrain(orgId, agentId)])
        void qc.invalidateQueries({ queryKey: k });
      // Saved, but its maker couldn't be asked whether it thinks: said once, the run says it if it fails.
      if (!keyThinks(key)) toast({ title: t("connectAi.key.untested", { name: keyName(key) }), icon: "info" });
      else if (key.check === "unchecked")
        toast({ title: t("connectAi.key.savedUnchecked", { provider: providerLabel(form.provider) }), icon: "check" });
      finish();
    } catch (error) {
      toast({ title: errorText(t, error), icon: "x" });
    } finally {
      setBusy(false);
    }
  };
  const use = async () => {
    setTouched(true);
    if (!valid || busy) return;
    const key = await form.save();
    if (key) await settle(key);
  };
  const pickMaker = async () => {
    const picked = await pickOne({
      title: t("mobile.ai.whose"),
      options: [
        ...PROVIDERS.map((p) => ({
          key: p.id as string,
          label: p.label,
          leading: { kind: "node" as const, node: <ProviderLogo id={p.id} size="sm" /> },
        })),
        {
          key: CUSTOM_PROVIDER as string,
          label: t("endpoint.option"),
          sub: t("endpoint.optionSub"),
          leading: { kind: "node" as const, node: <ProviderLogo id={CUSTOM_PROVIDER} size="sm" /> },
        },
      ],
      value: form.custom ? CUSTOM_PROVIDER : form.provider,
      search: true,
    });
    if (picked === null) return;
    const next = PROVIDERS.find((p) => p.id === picked);
    form.setCustom(!next);
    if (next) form.setProvider(next.id);
  };
  const saving = form.saving || busy;
  return (
    <CoverStep
      scene={(y, height) => <AgentScene y={y} height={height} agentId={agentId} mark={<Icon name="key" size={18} />} />}
      title={t("connectAi.key.title")}
      line={t("mobile.ai.forAgentKey", g)}
      fields
      {...(allowed && !hold && !form.custom
        ? {
            foot: (
              <Button
                variant="primary"
                wide
                label={saving ? t("mobile.ai.saving") : t("mobile.ai.useOn", g)}
                loading={saving}
                disabled={!valid || saving}
                onPress={() => void use()}
              />
            ),
          }
        : {})}
    >
      {!allowed ? (
        <Note icon="lock" inset>
          {t("connectAi.keyLocked")}
        </Note>
      ) : hold ? (
        <PlanHoldNote org={org} keys inset />
      ) : (
        <>
          <GroupedHeader>{t("mobile.ai.whose")}</GroupedHeader>
          <Locked when={saving}>
            <GroupedList>
              <GroupedRow
                leading={<ProviderLogo id={form.custom ? CUSTOM_PROVIDER : form.provider} size="sm" />}
                label={form.custom ? t("endpoint.option") : providerLabel(form.provider)}
                menu
                onPress={() => void pickMaker()}
              />
            </GroupedList>
          </Locked>
          <GroupedFooter>{t("connectAi.key.sub")}</GroupedFooter>
          {form.custom ? (
            <View style={styles.steps}>
              <EndpointForm orgId={orgId} onDone={settle} />
            </View>
          ) : maker && site ? (
            <View style={styles.steps}>
              <StepsCard>
                <Step
                  n={1}
                  state={opened || clean ? "done" : "now"}
                  title={t("connectAi.key.create", { provider: providerLabel(form.provider) })}
                  hint={hint && t(hint, { provider: maker.label })}
                  side={
                    <OpenPage
                      href={site.href}
                      primary={!clean}
                      label={t("aiAccounts.add.openKeys", { site: site.host })}
                      onOpened={() => setOpened(true)}
                    />
                  }
                />
                <Step n={2} divider title={t("connectAi.key.paste")}>
                  <Locked when={saving}>
                    <PasteField
                      value={form.key}
                      onChangeText={form.setKey}
                      onPasted={form.setKey}
                      onBlur={() => setTouched(true)}
                      label={t("connectAi.key.paste")}
                      placeholder={maker.placeholder}
                      secret
                      onSubmit={() => void use()}
                    />
                  </Locked>
                  {wrong ? (
                    <View style={styles.others}>
                      <Text variant="small" tone="danger" accessibilityLiveRegion="polite">
                        {t(`onboarding.keyInvalid.${form.provider}`)}
                      </Text>
                      {others.length > 0 ? (
                        <>
                          <Text variant="small" tone="faint">
                            {t("onboarding.keyFromOther")}
                          </Text>
                          {/* Buttons, not tag pills: each one switches the key's provider. */}
                          {others.map((p) => (
                            <Button
                              key={p.id}
                              variant="secondary"
                              size="sm"
                              leading={() => <ProviderLogo id={p.id} size="xs" />}
                              label={p.label}
                              onPress={() => form.setProvider(p.id)}
                            />
                          ))}
                        </>
                      ) : null}
                    </View>
                  ) : null}
                </Step>
              </StepsCard>
              {form.refused ? (
                <>
                  <Note icon="x" live inset>
                    {form.refused.text}
                  </Note>
                  {form.refused.href ? <OpenPage href={form.refused.href} label={form.refused.site} /> : null}
                </>
              ) : form.failed ? (
                <Note icon="x" live inset>
                  {t("mobile.ai.failed")}
                </Note>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </CoverStep>
  );
}

const styles = StyleSheet.create({
  steps: { marginTop: 16, gap: 12 },
  others: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 8 },
});
