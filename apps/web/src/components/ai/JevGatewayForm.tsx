import {
  JEV_GATEWAY_KEYS_URL,
  JEV_GATEWAY_MAX_FALLBACKS,
  type JevKey,
  type JevKeyInput,
  useJevDecisionModels,
  type useSaveJevKey,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { Button, Field, FormStack, Input, Locked, SearchSelect } from "@agenteschat/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenPage } from "./AddAccountFlow";

export function JevGatewayForm({
  view,
  onCancel,
  onSaved,
  save,
}: {
  view: JevKey;
  onCancel: () => void;
  onSaved: () => void;
  save: ReturnType<typeof useSaveJevKey>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const catalog = useJevDecisionModels();
  const [key, setKey] = useState("");
  const [model, setModel] = useState(view.gateway?.model ?? "");
  const [fallbacks, setFallbacks] = useState(view.gateway?.fallbacks ?? []);
  const [error, setError] = useState<string | null>(null);
  const options = (catalog.data ?? []).map(({ id, name }) => ({ value: id, label: name, description: id }));
  const byId = new Set(options.map((option) => option.value));
  const secret = key.trim();
  const canSave =
    (secret.length >= 8 || (!secret && view.via === "vercel")) &&
    byId.has(model) &&
    fallbacks.every((id) => byId.has(id));
  const available = options.filter((option) => option.value !== model && !fallbacks.includes(option.value));
  const picker = (label: string, value: string, items: typeof options, onValueChange: (value: string) => void) => (
    <SearchSelect
      value={value || undefined}
      options={items}
      onValueChange={onValueChange}
      disabled={items.length === 0}
      placeholder={t(catalog.isPending ? "common.loading" : "models.search")}
      labels={{
        search: t("models.search"),
        searchPlaceholder: t("models.search"),
        noResults: t("aiHub.choice.noModel"),
        list: label,
      }}
    />
  );
  const submit = () => {
    if (!canSave || save.isPending) return;
    const config: JevKeyInput = { via: "vercel", ...(secret ? { apiKey: secret } : {}), model, fallbacks };
    save.mutate(config, { onSuccess: onSaved, onError: (e) => setError(errorText(t, e)) });
  };
  return (
    <FormStack>
      <Locked when={save.isPending}>
        <FormStack>
          <Field
            className="jev-gateway-key-field"
            label={t("jev.gateway.key")}
            id={`${id}-key`}
            labelAside={<OpenPage href={JEV_GATEWAY_KEYS_URL}>{t("jev.steps.openKeys")}</OpenPage>}
            example={t("jev.steps.sealed")}
          >
            <Input
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              placeholder={
                view.via === "vercel" && view.hint ? t("settings.keyEndsIn", { hint: view.hint }) : undefined
              }
              onChange={(event) => {
                setKey(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </Field>
          {catalog.isError && !catalog.data ? (
            <div className="ac-acts jev-gateway-actions">
              <span role="alert" className="ac-field__error">
                {errorText(t, catalog.error)}
              </span>
              <Button size="sm" onClick={() => void catalog.refetch()}>
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <>
              <Field label={t("jev.gateway.model")} id={`${id}-model`}>
                {picker(t("jev.gateway.model"), model, options, (next) => {
                  setModel(next);
                  setFallbacks((current) => current.filter((id) => id !== next));
                  setError(null);
                })}
              </Field>
              {fallbacks.map((fallback, index) => (
                <Field
                  key={fallback}
                  label={t("jev.gateway.fallback", { position: index + 1 })}
                  id={`${id}-fallback-${index}`}
                >
                  {picker(
                    t("jev.gateway.fallback", { position: index + 1 }),
                    fallback,
                    [
                      { value: "-", label: t("settings.remove"), description: "" },
                      ...options.filter((option) => option.value === fallback || available.includes(option)),
                    ],
                    (next) => {
                      setFallbacks((current) =>
                        next === "-"
                          ? current.filter((id) => id !== fallback)
                          : current.map((id) => (id === fallback ? next : id)),
                      );
                      setError(null);
                    },
                  )}
                </Field>
              ))}
              {model && fallbacks.length < JEV_GATEWAY_MAX_FALLBACKS && available.length > 0 && (
                <Field label={t("jev.gateway.addFallback")} id={`${id}-new-fallback`}>
                  {picker(t("jev.gateway.addFallback"), "", available, (next) => {
                    setFallbacks((current) => [...current, next]);
                    setError(null);
                  })}
                </Field>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="jev-steps__below ac-field__error">
              {error}
            </p>
          )}
        </FormStack>
      </Locked>
      <div className="ac-acts jev-gateway-actions">
        <Button variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={submit}>
          {t(view.via === "vercel" ? "common.save" : "settings.saveKey")}
        </Button>
      </div>
    </FormStack>
  );
}
