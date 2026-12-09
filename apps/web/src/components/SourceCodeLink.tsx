import { instanceQuery } from "@agenteschat/client";
import { brand } from "@agenteschat/i18n/brand";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";

/** The source offer for the server serving this page. The desktop binary has its own About link. */
export function SourceCodeLink({ label, muted = false }: { label?: string; muted?: boolean }) {
  const { t } = useTranslation();
  const { data } = useQuery(instanceQuery(useApi()));
  const source = data?.sourceUrl ?? brand.sourceUrl;
  return (
    <a className={muted ? "ac-link ac-link--muted" : "ac-link"} href={source} target="_blank" rel="noopener noreferrer">
      {label ?? t("settings.about.source")}
    </a>
  );
}

export function SourceCodeFooter({ label }: { label?: string }) {
  return (
    <footer className="public-source">
      <SourceCodeLink label={label} muted />
    </footer>
  );
}
