import { type ApiClient, ApiError } from "@agenteschat/client";
import { formatTime } from "@agenteschat/client/lib/format";
import { type SurfaceView, type ViewEnd, viewApiOf, viewEnd } from "@agenteschat/client/lib/surface-view";
import { brand } from "@agenteschat/i18n/brand";
import { Button } from "@agenteschat/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AuthFrame } from "@/components/AuthLayout";
import { SourceCodeLink } from "@/components/SourceCodeLink";
import { type LocaleCode, setLocale } from "@/i18n";
import { takeFragmentParam } from "@/lib/fragment";
// In this page's chunk, not one of its own: a chunk that reaches only part of a shared chunk splits it and grows the
// app's first load. noVNC still loads apart, when a screen first shows (`ScreenView`).
import { ScreenView } from "./ScreenView";
import { BoardView, TaskView } from "./TaskViews";
import "./view.css";

/**
 * The tab's own storage: it lasts as long as the chat app's browser keeps the page, and no other tab reads it. Holds
 * `<session>.<token>`: the token is spent, and says which link the session came from.
 */
const KEPT = "agentes.view";
const kept = () => {
  try {
    const [session, token] = window.sessionStorage.getItem(KEPT)?.split(".") ?? [];
    return session ? { session, token } : null;
  } catch {
    return null;
  }
};
const keep = (session: string, token: string) => {
  try {
    window.sessionStorage.setItem(KEPT, `${session}.${token}`);
  } catch {
    // A browser with no storage keeps the page until it reloads.
  }
};

/**
 * The page's session: a link's token traded for one, once, or the one this tab already holds (a reload, or the same
 * link tapped again in the tab that opened it).
 */
async function openPage(
  views: ApiClient["views"],
  token: string | null,
): Promise<{ session: string; view: SurfaceView }> {
  const held = kept();
  const resume = async (session: string) => ({ session, view: await views.me(session) });
  if (!token) {
    if (!held) throw new ApiError(404, "view.gone", "");
    return resume(held.session);
  }
  try {
    const opened = await views.open(token);
    keep(opened.session, token);
    return opened;
  } catch (error) {
    if (held?.token === token && viewEnd(error, false) === "opened") return resume(held.session);
    throw error;
  }
}

/** The `/v` route's page, its task from the address. */
export function ViewRoutePage() {
  return <ViewPage task={useSearch({ from: "/v" }).task} />;
}

/**
 * A page of ours opened from a link in the outside chat (ADR 0187 §12), in the chat app's own browser: one view, a
 * slim bar that says whose it is and when it closes, and a source code link. No sign-in: the link's
 * token, read from after the `#` and taken out of the address at once, is traded for the session this tab keeps.
 */
export function ViewPage({ task }: { task?: string }) {
  const { t, i18n } = useTranslation();
  const [token] = useState(() => takeFragmentParam("t"));
  const qc = useQueryClient();
  const { views } = useApi();
  const opened = useQuery({
    queryKey: ["surface-view", "open", token],
    queryFn: () => openPage(views, token),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
  /** What the page shows now: the screen's page changes once its person takes control. */
  const [changed, setChanged] = useState<SurfaceView | null>(null);
  const [ended, setEnded] = useState<ViewEnd | null>(null);
  const view = changed ?? opened.data?.view ?? null;
  const session = opened.data?.session ?? null;
  const api = useMemo(() => (session ? viewApiOf(views, session) : null), [views, session]);
  const failed = useCallback((error: unknown) => {
    const end = viewEnd(error, true);
    if (end) setEnded(end);
  }, []);

  const locale = view?.locale;
  useEffect(() => {
    if (locale && locale !== i18n.language) setLocale(locale as LocaleCode, i18n);
  }, [locale, i18n]);
  // Its time is shown in the bar: when it comes, the page says so instead of failing on its next read.
  useEffect(() => {
    if (!view) return;
    const timer = setTimeout(() => setEnded("closed"), view.closesInMs);
    return () => clearTimeout(timer);
  }, [view]);
  // Nothing read as the person outlives the page.
  useEffect(() => {
    if (ended) qc.removeQueries({ queryKey: ["surface-view", "data"] });
  }, [ended, qc]);

  const end = ended ?? (opened.isError ? viewEnd(opened.error, false) : null);
  if (end) return <Ended end={end} surface={view?.surface ?? ""} />;
  if (opened.isError) {
    return (
      <Said title={t("surface.view.failed.title")}>
        <Button variant="primary" size="lg" block onClick={() => void opened.refetch()}>
          {t("common.retry")}
        </Button>
      </Said>
    );
  }
  if (!view || !api || !session) return <Said title={t("surface.view.opening")} busy />;

  return (
    <div className="sv" data-view={view.kind}>
      <ViewBar view={view} />
      <main className="sv__main">
        {view.kind === "screen" ? (
          <ScreenView api={api} session={session} view={view} onView={setChanged} onError={failed} />
        ) : view.kind === "task" || task ? (
          <TaskView api={api} taskId={view.taskId ?? task ?? ""} onBoard={view.kind === "board"} onError={failed} />
        ) : (
          <BoardView api={api} onError={failed} />
        )}
      </main>
    </div>
  );
}

/** The slim bar: the view's name, then whose workspace it is and when the page closes. */
function ViewBar({ view }: { view: SurfaceView }) {
  const { t, i18n } = useTranslation();
  return (
    <header className="sv-bar">
      <h1 className="sv-bar__title">{view.title}</h1>
      <p className="sv-bar__sub">
        <span>{view.orgName}</span>
        <span className="sv-bar__closes tabular">
          {t("surface.view.closes", { time: formatTime(i18n.language, view.expiresAt) })}
        </span>
      </p>
      <div className="sv-bar__source">
        <SourceCodeLink />
      </div>
    </header>
  );
}

/** A plain line in the sign-in screen's calm look: opening, ended, or a load that failed. */
function Said({ title, lead, busy, children }: { title: string; lead?: string; busy?: boolean; children?: ReactNode }) {
  return (
    <AuthFrame languages={false} sourceOffer>
      <div className="auth__form">
        <header className="auth__ask">
          <AgentAvatar
            name={brand.name}
            appearance={{ image: brand.markPath }}
            size="lg"
            state={busy ? "writing" : undefined}
          />
          <div className="auth__bubble" key={title} aria-live="polite">
            <h1 className="auth__title">{title}</h1>
            {lead && <p className="auth__lead">{lead}</p>}
          </div>
        </header>
        {children && <div className="auth__step">{children}</div>}
      </div>
    </AuthFrame>
  );
}

function Ended({ end, surface }: { end: ViewEnd; surface: string }) {
  const { t } = useTranslation();
  if (end === "closed" && surface) {
    return <Said title={t("surface.view.closed.title")} lead={t("surface.view.closed.lead", { surface })} />;
  }
  const key = end === "opened" ? "opened" : "gone";
  return <Said title={t(`surface.view.${key}.title`)} lead={t(`surface.view.${key}.lead`)} />;
}
