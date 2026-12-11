import { useSiteIconRetry } from "@agenteschat/client/lib/site-icons";
import { siteName } from "@agenteschat/client/lib/sites";
import { type ReactNode, useEffect, useState } from "react";
import "./site-icon.css";

type Rule = typeof import("@agenteschat/adapters/site-domain");
let rule: Rule | null = null;
// The public suffix list stays out of the first load; it is on its way as soon as anything can show a site.
const loading = import("@agenteschat/adapters/site-domain").then((m) => {
  rule = m;
  return m;
});
/**
 * A site's icon, as this server keeps it (ADR 0278 §9): asked by its registrable domain, never from the site. While it
 * loads, the empty tile; with none, the site's first letter, or `fallback` (a globe where one stood), asking again a
 * little later in case the server was still fetching it. One 18px tile whatever it shows, so the line never shifts.
 */
export function SiteIcon({ host, fallback }: { host: string; fallback?: ReactNode }) {
  const [psl, setPsl] = useState(rule);
  useEffect(() => {
    if (!psl) void loading.then(setPsl);
  }, [psl]);
  const domain = psl?.siteDomain(host.replace(/:\d+$/, "")) ?? null;
  const { waiting, missed } = useSiteIconRetry(domain);
  if (psl && (!domain || waiting)) {
    return fallback ? (
      fallback
    ) : (
      <span className="brw-site-icon brw-site-icon--letter" aria-hidden="true">
        {siteName(host).charAt(0)}
      </span>
    );
  }
  return (
    <span className="brw-site-icon" aria-hidden="true">
      {psl && domain && <img src={psl.siteIconPath(domain)} alt="" draggable={false} onError={missed} />}
    </span>
  );
}
