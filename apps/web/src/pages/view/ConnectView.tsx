import { ApiError } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import type { ViewApi, ViewConnect, ViewConnectReturn } from "@agenteschat/client/lib/surface-view";
import { Button, Field, Input } from "@agenteschat/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { takeFragment } from "@/lib/fragment";
import { navigateAway } from "@/lib/navigate";
import { putViewLinkBack } from "@/lib/view-link";
import { ConnectedSaid, Said } from "./Said";

/** What the provider sent back to `/v/connect`, read once as the page first shows. */
type Back = { kind: "return"; input: ViewConnectReturn } | { kind: "failed" } | null;

/** What the provider sent, taken out of the address, and the link's token put back in its place. */
function backFromProvider(token: string | null): Back {
  const params = takeFragment();
  if (token) putViewLinkBack(token);
  if (!params) return null;
  const state = params.get("oauth_state");
  const code = params.get("oauth_code");
  if (state && code) return { kind: "return", input: { state, code } };
  if (params.get("mail") === "connected") return { kind: "return", input: { mail: "connected" } };
  if (params.has("oauth_error") || params.get("mail") === "failed") return { kind: "failed" };
  return null;
}

/**
 * A `connect` view (ADR 0187 §12): one button that starts the app's own sign-in in this tab, as the app's connect
 * dialog does; the provider sends the person back here, and this tab finishes with its session. A database instead
 * takes its connection string on the page, tested and sealed on our server, never in the chat.
 */
export function ConnectView({
  api,
  token,
  onError,
}: {
  api: ViewApi;
  /** The link's token, back in the address once a return is read. */
  token: string | null;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const [back] = useState(() => backFromProvider(token));
  const page = useQuery({ queryKey: ["surface-view", "data", "connect"], queryFn: api.connect, retry: false });
  const [done, setDone] = useState(false);
  const { error } = page;
  useEffect(() => {
    if (error) onError(error);
  }, [error, onError]);

  const data = page.data;
  if (!data) {
    if (!page.isError) return <Said title={t("surface.view.opening")} busy />;
    return (
      <Said title={t("surface.view.failed.title")}>
        <Button variant="primary" size="lg" block onClick={() => void page.refetch()}>
          {t("common.retry")}
        </Button>
      </Said>
    );
  }
  if (done) return <ConnectedSaid title={t("connectFlow.done.title", { name: data.label })} data={data} />;
  return <ConnectForm api={api} data={data} back={back} onDone={() => setDone(true)} onError={onError} />;
}

function ConnectForm({
  api,
  data,
  back,
  onDone,
  onError,
}: {
  api: ViewApi;
  data: ViewConnect;
  back: Back;
  onDone: () => void;
  onError: (error: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const name = data.label;
  const [problem, setProblem] = useState<string | null>(
    back?.kind === "failed" ? t("surface.view.connect.failed", { name }) : null,
  );
  const failed = (error: unknown) => {
    if (error instanceof ApiError && error.code === "view.gone") return onError(error);
    setProblem(errorText(t, error, i18n.language));
  };
  const start = useMutation({
    meta: { silent: true },
    mutationFn: api.startConnect,
    onSuccess: ({ url, connected }) => (connected || !url ? onDone() : navigateAway(url)),
    onError: failed,
  });
  const complete = useMutation({
    meta: { silent: true },
    mutationFn: api.completeConnect,
    onSuccess: ({ connected }) => (connected ? onDone() : setProblem(t("surface.view.connect.notYet", { name }))),
    onError: failed,
  });
  const returned = back?.kind === "return" ? back.input : null;
  const { mutate: finish } = complete;
  // Once: a provider's code is good for one exchange.
  const finished = useRef(false);
  useEffect(() => {
    if (!returned || finished.current) return;
    finished.current = true;
    finish(returned);
  }, [returned, finish]);

  if (complete.isPending) return <Said title={t("connectAi.popup.title", { name })} busy />;
  const lead = data.personal ? t("surface.view.connect.lead.personal") : t("surface.view.connect.lead.team");
  if (data.way === "database") return <DatabaseForm api={api} data={data} onDone={onDone} onError={onError} />;
  return (
    <Said title={t("surface.view.title.connect", { name })} lead={lead}>
      <div className="sv-secret">
        {problem && <p className="sv-secret__note">{problem}</p>}
        <Button variant="primary" size="lg" block loading={start.isPending} onClick={() => start.mutate()}>
          {t("surface.view.connect.signIn", { name })}
        </Button>
      </div>
    </Said>
  );
}

function DatabaseForm({
  api,
  data,
  onDone,
  onError,
}: {
  api: ViewApi;
  data: ViewConnect;
  onDone: () => void;
  onError: (error: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const [url, setUrl] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const connect = useMutation({
    meta: { silent: true },
    gcTime: 0,
    mutationFn: api.connectDatabase,
    onSuccess: () => {
      setUrl("");
      onDone();
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "view.gone") return onError(error);
      setProblem(errorText(t, error, i18n.language));
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return setProblem(t("surface.view.connect.database.empty"));
    setProblem(null);
    connect.mutate(url.trim(), { onSettled: () => connect.reset() });
  };
  return (
    <Said title={t("surface.view.title.connect", { name: data.label })} lead={t("database.urlHelp")}>
      <form className="sv-secret" onSubmit={submit} noValidate>
        <Field label={t("database.url")} error={problem ?? undefined}>
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={url}
            placeholder={t("database.urlPlaceholder")}
            invalid={Boolean(problem)}
            disabled={connect.isPending}
            onChange={(e) => setUrl(e.target.value)}
            autoFocus
          />
        </Field>
        <Button type="submit" variant="primary" size="lg" block loading={connect.isPending}>
          {t("database.connect")}
        </Button>
      </form>
    </Said>
  );
}
