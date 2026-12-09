import {
  JEV_GATEWAY_KEYS_URL,
  JEV_GATEWAY_MAX_FALLBACKS,
  JEV_GATEWAY_NAME,
  type JevKey,
  type JevKeyInput,
  useCheckJevKey,
  useJevDecisionModels,
  useJevKey,
  useRemoveJevKey,
  useSaveJevKey,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { jevMonthText } from "@agenteschat/client/lib/format";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Linking } from "react-native";
import {
  Button,
  GroupedField,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Locked,
  ProviderLogo,
  SkeletonList,
  Text,
} from "@/ui";
import { Gap } from "../settings/parts";
import { LoadFailed } from "../shared/FirstUse";
import { pickOne } from "../shared/PickerSheet";
import { PasteField } from "./parts";

type Via = NonNullable<JevKey["via"]>;

const VIA_LABEL = {
  typesafe: "jev.via.typesafe",
  openrouter: "jev.via.openrouter",
  vercel: "jev.gateway.name",
} as const;
const STATE_LABEL = {
  off: "jev.state.off",
  ok: "jev.state.on",
  invalid: "jev.state.invalid",
  no_credit: "jev.state.no_credit",
} as const;

export function JevCard() {
  const view = useJevKey().data;
  return view ? <OwnerCard view={view} /> : null;
}

function OwnerCard({ view }: { view: JevKey }) {
  const { t, i18n } = useTranslation();
  const month = jevMonthText(t, i18n.language, view.month);
  const [editing, setEditing] = useState(false);
  const check = useCheckJevKey();
  const remove = useRemoveJevKey();
  const fromSettings = view.source === "settings";
  return (
    <>
      <GroupedHeader>{t("jev.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          leading={<ProviderLogo id={view.via ?? "typesafe"} size="sm" />}
          label={view.via ? (view.via === "vercel" ? JEV_GATEWAY_NAME : t(VIA_LABEL[view.via])) : t("jev.title")}
          sub={view.hint ? t("settings.keyEndsIn", { hint: view.hint }) : undefined}
          value={t(STATE_LABEL[view.state])}
        />
        {view.gateway && <GroupedRow label={t("jev.gateway.model")} sub={view.gateway.model} subLines={2} />}
        {!editing &&
          view.gateway?.fallbacks.map((id, index) => (
            <GroupedRow key={id} label={t("jev.gateway.fallback", { position: index + 1 })} sub={id} subLines={2} />
          ))}
        {!editing && view.source !== "env" && (
          <GroupedRow
            label={t(view.source ? "common.edit" : "jev.setUp")}
            onPress={() => {
              check.reset();
              setEditing(true);
            }}
          />
        )}
        {!editing && fromSettings && view.state === "no_credit" && (
          <GroupedRow label={t("jev.checkAgain")} disabled={check.isPending} onPress={() => check.mutate()} />
        )}
        {!editing && fromSettings && (
          <GroupedRow
            label={t("settings.remove")}
            disabled={remove.isPending}
            onPress={() =>
              Alert.alert(t("jev.remove.title"), t("jev.remove.text"), [
                { text: t("common.cancel"), style: "cancel" },
                { text: t("settings.remove"), style: "destructive", onPress: () => remove.mutate() },
              ])
            }
          />
        )}
      </GroupedList>
      {view.source && check.error && (
        <GroupedFooter>
          <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
            {errorText(t, check.error)}
          </Text>
        </GroupedFooter>
      )}
      {month && <GroupedFooter>{month}</GroupedFooter>}
      {editing && <JevForm view={view} close={() => setEditing(false)} />}
    </>
  );
}

function JevForm({ view, close }: { view: JevKey; close: () => void }) {
  const { t } = useTranslation();
  const [via, setVia] = useState<Via>(view.via ?? "typesafe");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(view.gateway?.model ?? "");
  const [fallbacks, setFallbacks] = useState(view.gateway?.fallbacks ?? []);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveJevKey();
  const gateway = via === "vercel";
  const catalog = useJevDecisionModels(gateway);
  const options = (catalog.data ?? []).map(({ id, name }) => ({ key: id, label: name, sub: id, subLines: 2 }));
  const listed = new Set(options.map(({ key }) => key));
  const available = options.filter(({ key }) => key !== model && !fallbacks.includes(key));
  const secret = key.trim();
  const keyReady = secret.length >= 8 || (!secret && gateway && view.via === "vercel");
  const canSave = keyReady && (!gateway || (listed.has(model) && fallbacks.every((id) => listed.has(id))));
  const changeKey = (value: string) => {
    setKey(value);
    setError(null);
  };
  const changeVia = async () => {
    const picked = (await pickOne({
      title: t("jev.via.label"),
      value: via,
      options: (["typesafe", "openrouter", "vercel"] as const).map((value) => ({
        key: value,
        label: value === "vercel" ? JEV_GATEWAY_NAME : t(VIA_LABEL[value]),
        leading: { kind: "node", node: <ProviderLogo id={value} size="sm" /> },
      })),
    })) as Via | null;
    if (!picked || picked === via) return;
    setVia(picked);
    changeKey("");
  };
  const chooseModel = async () => {
    const next = await pickOne({ title: t("jev.gateway.model"), value: model, options });
    if (!next) return;
    setModel(next);
    setFallbacks((current) => current.filter((id) => id !== next));
    setError(null);
  };
  const chooseFallback = async (fallback: string, index: number) => {
    const title = t(fallback ? "jev.gateway.fallback" : "jev.gateway.addFallback", { position: index + 1 });
    const next = await pickOne({
      title,
      value: fallback,
      options: fallback
        ? [
            { key: "-", label: t("settings.remove"), destructive: true },
            ...options.filter((option) => option.key === fallback || available.includes(option)),
          ]
        : available,
    });
    if (!next) return;
    setFallbacks((current) =>
      next === "-"
        ? current.filter((id) => id !== fallback)
        : fallback
          ? current.map((id) => (id === fallback ? next : id))
          : [...current, next],
    );
    setError(null);
  };
  const submit = () => {
    if (!canSave || save.isPending) return;
    if (via === "openrouter" && !secret.startsWith("sk-or-")) {
      setError(t("jev.openRouter.shape"));
      return;
    }
    const input: JevKeyInput = gateway ? { via, ...(secret ? { apiKey: secret } : {}), model, fallbacks } : secret;
    save.mutate(input, { onSuccess: close, onError: (e) => setError(errorText(t, e)) });
  };
  const keyLabel = gateway ? "jev.gateway.key" : via === "typesafe" ? "jev.keyName" : "jev.openRouter.keyName";
  return (
    <>
      <Gap />
      <Locked when={save.isPending}>
        <GroupedList>
          <GroupedRow
            label={t("jev.via.label")}
            sub={via === "vercel" ? JEV_GATEWAY_NAME : t(VIA_LABEL[via])}
            more
            onPress={() => void changeVia()}
          />
          {gateway && (
            <GroupedRow
              label={t("jev.steps.openKeys")}
              onPress={() =>
                void Linking.openURL(JEV_GATEWAY_KEYS_URL).catch((e: unknown) => setError(errorText(t, e)))
              }
            />
          )}
          <GroupedField label={t(keyLabel)}>
            <PasteField
              value={key}
              label={t(keyLabel)}
              placeholder={
                gateway && view.via === via && view.hint ? t("settings.keyEndsIn", { hint: view.hint }) : undefined
              }
              onChangeText={changeKey}
              onPasted={changeKey}
              secret
              disabled={save.isPending}
            />
          </GroupedField>
          {gateway && catalog.data && (
            <>
              <GroupedRow
                label={t("jev.gateway.model")}
                sub={model || undefined}
                subLines={2}
                more
                onPress={() => void chooseModel()}
              />
              {fallbacks.map((fallback, index) => (
                <GroupedRow
                  key={fallback}
                  label={t("jev.gateway.fallback", { position: index + 1 })}
                  sub={fallback}
                  subLines={2}
                  more
                  onPress={() => void chooseFallback(fallback, index)}
                />
              ))}
              {model && fallbacks.length < JEV_GATEWAY_MAX_FALLBACKS && available.length > 0 && (
                <GroupedRow
                  label={t("jev.gateway.addFallback")}
                  more
                  onPress={() => void chooseFallback("", fallbacks.length)}
                />
              )}
            </>
          )}
        </GroupedList>
        {gateway && catalog.isPending && <SkeletonList rows={1} />}
        {gateway && catalog.isError && !catalog.data && <LoadFailed onRetry={() => void catalog.refetch()} />}
        <GroupedFooter>
          <Text variant="footnote" tone={error ? "danger" : "muted"} accessibilityLiveRegion="polite">
            {error ?? t("jev.steps.sealed")}
          </Text>
        </GroupedFooter>
      </Locked>
      <Button
        variant="primary"
        wide
        disabled={!canSave}
        loading={save.isPending}
        onPress={submit}
        label={t(view.via === "vercel" && gateway ? "common.save" : "settings.saveKey")}
      />
      <Button variant="ghost" onPress={close} label={t("common.cancel")} />
    </>
  );
}
