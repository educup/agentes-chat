import { brand } from "@agenteschat/i18n/brand";
import { Button } from "@agenteschat/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AuthFrame } from "@/components/AuthLayout";
import { navigateAway } from "@/lib/navigate";

/** A plain line in the sign-in screen's calm look: opening, ended, or a load that failed. */
export function Said({
  title,
  lead,
  busy,
  children,
}: {
  title: string;
  lead?: string;
  busy?: boolean;
  children?: ReactNode;
}) {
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

/** The end of a connect page: what it connected, and the way back to the chat. */
export function ConnectedSaid({ title, data }: { title: string; data: { surface: string; backUrl: string } }) {
  const { t } = useTranslation();
  return (
    <Said title={title} lead={t("surface.view.connected.lead")}>
      {data.backUrl && data.surface ? (
        <Button variant="primary" size="lg" block onClick={() => navigateAway(data.backUrl)}>
          {t("surface.view.secret.back", { surface: data.surface })}
        </Button>
      ) : undefined}
    </Said>
  );
}
