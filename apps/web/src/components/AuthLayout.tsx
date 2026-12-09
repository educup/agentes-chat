import { type HostLook, useAuthConfig } from "@agenteschat/client";
import { DOCS_SITE } from "@agenteschat/i18n/docs";
import { Logo } from "@agenteschat/ui";
import { hasLightInk } from "@agenteschat/ui/org-logo";
import { type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AuthHorizon } from "@/components/Sky";
import { useWorkspaceAccent } from "@/lib/theme";
import { LanguageSelect } from "./LanguageSelect";
import { SourceCodeFooter } from "./SourceCodeLink";
import "./auth.css";

/**
 * Sign in, sign up and new password: one calm question at a time in a narrow
 * column, the logo on top, the language beside it (signed out: the next sign-in sends it) and the sky's horizon at
 * the bottom. `languages={false}` for a signed-in screen in that look, already in the person's language.
 */
export function AuthShell({ children, languages = true }: { children: ReactNode; languages?: boolean }) {
  // A registered host (ADR 0194): its look in place of the product's, here only.
  const host = useAuthConfig().data?.host ?? null;
  return (
    <AuthFrame host={host} languages={languages} sourceOffer>
      {children}
    </AuthFrame>
  );
}

/** `AuthShell`'s look for a known `host` (null: the product's own), usable without providers when sourceOffer is off. */
export function AuthFrame({
  host = null,
  languages = true,
  sourceOffer = false,
  children,
}: {
  host?: HostLook | null;
  languages?: boolean;
  sourceOffer?: boolean;
  children: ReactNode;
}) {
  const col = useRef<HTMLElement>(null);
  const logo = useRef<HTMLSpanElement>(null);
  const lang = useRef<HTMLSpanElement>(null);
  const { t } = useTranslation();
  return (
    <div className={host ? "auth auth--host" : "auth"}>
      {/* Signed out only: a `languages={false}` screen shows inside a workspace, whose shell paints its own accent. */}
      {host && languages && <HostAccent accent={host.accent} />}
      <AuthHorizon clear={() => [col.current, logo.current, lang.current]} />
      <span className="auth__logo" ref={logo}>
        {host ? <HostLockup host={host} /> : <Logo size={24} compact />}
      </span>
      {languages && (
        <span className="auth__lang" ref={lang}>
          <LanguageSelect signedIn={false} align="end" />
        </span>
      )}
      <main className="auth__col" ref={col}>
        {children}
        {host?.poweredBy && (
          <p className="auth__powered">
            <a className="ac-link" href={DOCS_SITE}>
              {t("auth.poweredBy")}
            </a>
          </p>
        )}
        {sourceOffer && <SourceCodeFooter />}
      </main>
    </div>
  );
}

/** A registered host's accent on the document while a page before sign-in shows (`useWorkspaceAccent`). */
function HostAccent({ accent }: { accent: string | null }) {
  useWorkspaceAccent(accent);
  return null;
}

/** A registered host's logo, or its name alone in the heading face when it has none. */
function HostLockup({ host }: { host: HostLook }) {
  return host.logoUrl ? (
    <img
      className="auth__host-logo"
      src={host.logoUrl}
      alt={host.name}
      data-ink={hasLightInk(host.logoUrl) ? "light" : undefined}
    />
  ) : (
    <span className="auth__host-name">{host.name}</span>
  );
}

/** Centered card for public connection and authorization pages. */
export function CenteredLayout({
  narrow,
  sourceLabel,
  children,
}: {
  narrow?: boolean;
  sourceLabel?: string;
  children: ReactNode;
}) {
  return (
    <div className="center">
      <Logo size={24} />
      <main className={narrow ? "center__card center__card--narrow" : "center__card"}>
        {children}
        <SourceCodeFooter label={sourceLabel} />
      </main>
    </div>
  );
}
