import type { ConnectorDef, MailAccount, Routine } from "@agenteschat/client";
import {
  keys,
  useApi,
  useCatalog,
  useConnections,
  useCustomServers,
  useMailAccounts,
  useMailProviders,
  useRoutines,
} from "@agenteschat/client";
import {
  connectRoutineInput,
  connectRoutineName,
  connectRoutineOf,
  connectRoutineRules,
  todayYmd,
} from "@agenteschat/client/lib/connect-routines";
import { connectedItems } from "@agenteschat/client/lib/connected";
import { MAILBOX_APP } from "@agenteschat/client/lib/first-areas";
import { toYmd } from "@agenteschat/client/lib/format";
import { MAIL_BRANDS, setMailLevel } from "@agenteschat/client/lib/mail";
import { connectorName } from "@agenteschat/client/lib/scopes";
import { useQueryClient } from "@tanstack/react-query";
import * as WebBrowser from "expo-web-browser";
import { useTranslation } from "react-i18next";
import { fromApiRule, ruleSentence } from "../routines/rule";
import { FIRST_RUN_RETURN } from "./draft";

/*
 * The apps the first agent works in, on the phone's agent step (ADR 0264, addendum of 2026-11-27), as the web's
 * `AgentStep` reads them: an area's own apps (or the ones the person's AI named), else the person's mailbox and the
 * apps most people use; each connected here or not, with its account and when the routine it brought runs.
 */

/** An app the first agent works in, as its row shows it: the catalog's entry, or the person's mailbox (ADR 0038). */
export interface AgentApp {
  id: string;
  label: string;
  def: Pick<ConnectorDef, "iconUrl" | "brandColor">;
  /** The catalog's entry; null for the mailbox. */
  catalog: ConnectorDef | null;
  mailbox: boolean;
}

/** The catalog apps an agent with none of its own is offered, the ones most people already use first. */
const MOST_USED = ["google-calendar", "google-sheets", "notion", "stripe", "hubspot", "github", "slack"] as const;
/** How many apps an agent with none of its own lists: the mailbox and the first most used ones here. */
const SUGGESTED_MAX = 3;

/**
 * The rows of the agent step: the apps of `ids` this server connects (the mailbox only through its one-click sign-in,
 * the phone's own; the app password is the web's), else the mailbox and the most used apps.
 */
export function useAgentApps(orgId: string, ids: readonly string[]): { apps: AgentApp[]; loading: boolean } {
  const { t } = useTranslation();
  const catalog = useCatalog();
  const providers = useMailProviders(orgId);
  const defs = catalog.data?.connectors ?? [];
  const brand = MAIL_BRANDS[MAILBOX_APP];
  const mailbox: AgentApp | null =
    providers.data?.composio && brand
      ? {
          id: MAILBOX_APP,
          label: brand.name,
          def: { iconUrl: brand.iconUrl, brandColor: brand.brandColor },
          catalog: null,
          mailbox: true,
        }
      : null;
  const asApp = (d: ConnectorDef): AgentApp => ({
    id: d.id,
    label: connectorName(t, d),
    def: d,
    catalog: d,
    mailbox: false,
  });
  const find = (id: string) => defs.find((d) => d.id === id && d.available);
  const own = ids.flatMap((id): AgentApp[] => {
    if (id === MAILBOX_APP) return mailbox ? [mailbox] : [];
    const d = find(id);
    return d ? [asApp(d)] : [];
  });
  const apps =
    own.length > 0
      ? own
      : [...(mailbox ? [mailbox] : []), ...MOST_USED.flatMap((id) => find(id) ?? []).map(asApp)].slice(
          0,
          SUGGESTED_MAX,
        );
  return { apps, loading: catalog.isPending || providers.isPending };
}

/** Whether each app is connected here (its account), and when the routine it brought runs for the agent. */
export function useAppsState(orgId: string, agentId: string | null) {
  const { t, i18n } = useTranslation();
  const catalog = useCatalog();
  const connections = useConnections(orgId);
  const servers = useCustomServers(orgId);
  const mail = useMailAccounts(orgId);
  const routines = useRoutines(orgId);
  const items =
    connections.data && servers.data && catalog.data
      ? connectedItems(connections.data, servers.data, catalog.data.connectors)
      : [];
  const connectedOf = (app: AgentApp): { account: string } | null => {
    if (app.mailbox) {
      const box = (mail.data ?? []).find((m: MailAccount) => m.provider === "gmail");
      return box ? { account: box.address } : null;
    }
    const item = items.filter((i) => i.def?.id === app.id).at(-1);
    if (!item) return null;
    const c = item.custom ? null : (connections.data ?? []).find((x) => x.id === item.id);
    return { account: c ? c.accountLabel || c.label : item.server?.accountLabel || item.label };
  };
  const whenOf = (app: AgentApp): string | null => {
    const r = connectRoutineOf(app.mailbox ? "mailbox" : app.id);
    if (!r || !agentId) return null;
    const named = connectRoutineName(t, r).toLowerCase();
    const made = (routines.data ?? []).find((x: Routine) => x.agentId === agentId && x.name.toLowerCase() === named);
    const rule = made?.trigger.type === "schedule" ? made.trigger.rule : null;
    return rule ? ruleSentence(t, i18n.language, fromApiRule(rule, toYmd(new Date())), new Date(), false) : null;
  };
  return { connectedOf, whenOf };
}

/**
 * Gmail in one tap for the first agent: the provider's sign-in in the system's browser session, back on the app's own
 * link (`FIRST_RUN_RETURN`); then the agent may read and draft in it, and its routine is made with its first run left
 * for the first delivery. Answers whether it connected (false: closed or refused).
 */
export function useConnectMailbox(orgId: string, timezone: string) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  return async (agentId: string): Promise<boolean> => {
    const { accountId, redirectUrl } = await api.mail.connectComposio(orgId, { provider: "gmail", back: "app" });
    const result = await WebBrowser.openAuthSessionAsync(redirectUrl, FIRST_RUN_RETURN);
    if (result.type !== "success") return false;
    const back = new URL(result.url);
    if (back.searchParams.get("mail") !== "connected") return false;
    const account = back.searchParams.get("account") || accountId;
    await setMailLevel(api, orgId, agentId, account, "write");
    const boxes = await qc.fetchQuery({
      queryKey: keys.mailAccounts(orgId),
      queryFn: () => api.mail.accounts(orgId),
      staleTime: 0,
    });
    void qc.invalidateQueries({ queryKey: keys.mail(orgId) });
    const box = boxes.find((m) => m.id === account);
    const routine = connectRoutineOf("mailbox");
    const rule = routine ? connectRoutineRules(routine)[0] : undefined;
    if (routine && rule)
      await api.routines
        .create(
          orgId,
          connectRoutineInput(t, routine, {
            agentId,
            rule,
            timezone,
            today: todayYmd(),
            ...(box ? { mailbox: box.address } : {}),
          }),
        )
        .catch(() => undefined);
    await qc.invalidateQueries({ queryKey: keys.routines(orgId) });
    return true;
  };
}
