import type {
  AccountAudience,
  AccountAudienceMode,
  AccountOrderGroup,
  AccountPermissions,
  AccountReleaseResult,
  Agent,
  AiHub,
  AiHubAccount,
  MachineAccount,
  PlanAccountUsage,
  PlanUsage,
} from "@agenteschat/client";
import {
  keys as queryKeys,
  useAccountOrder,
  useAgents,
  useAgentsBulk,
  useAiAccounts,
  useAiHub,
  useAiStatus,
  useApi,
  useMe,
  useModels,
  usePlanUsage,
  useRoles,
  useSetAccountPermissions,
  useSetKeyFallback,
  useSetPlanCredits,
  useSetupPreview,
} from "@agenteschat/client";
import { changes, setupResultLine } from "@agenteschat/client/lib/agent-setup";
import { type AgentsBulkResult, setupsBefore } from "@agenteschat/client/lib/agents-bulk";
import {
  groupPlans,
  offersSignInAgain,
  orderAccounts,
  orderPlaces,
  removableLogins,
} from "@agenteschat/client/lib/ai-accounts";
import { accountShortName, aiChoiceSetup, hubAccountsInOrder } from "@agenteschat/client/lib/ai-choice";
import { brainLine } from "@agenteschat/client/lib/brain";
import { computerNameOf } from "@agenteschat/client/lib/computer";
import { errorText } from "@agenteschat/client/lib/errors";
import { firstName, formatTokensShort, formatUsd, joinNames, namesText } from "@agenteschat/client/lib/format";
import { aiStateOf, connectsPlanFor } from "@agenteschat/client/lib/no-ai";
import {
  accountName,
  accountShares,
  accountWhose,
  groupUsageAccounts,
  notSharedText,
  noWindowsText,
  planMeterText,
  shareCells,
} from "@agenteschat/client/lib/plan-usage";
import { planName, planOf } from "@agenteschat/client/lib/plans";
import { isAuto } from "@agenteschat/client/lib/providers";
import { isEveryone, sortRoles } from "@agenteschat/client/lib/roles";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import {
  AvatarStack,
  agentGradient,
  Button,
  Card,
  CardHeader,
  Checkbox,
  Dialog,
  DialogFooter,
  DialogSearchList,
  EmptyState,
  Icon,
  InfoHint,
  List,
  Locked,
  Meter,
  OptionList,
  PLAN_ALMOST,
  PlanMeter,
  ProviderLogo,
  planLine,
  Section,
  SettingRow,
  SettingRows,
  Switch,
} from "@agenteschat/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { PlanHold, usePlanHold } from "@/components/ai/plan-hold";
import { useConnectAi, useMayConnectAi } from "@/components/connect-ai-context";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { PlanModels } from "@/components/PlanModels";
import { AgentShares, HandoffNudge, KindShares, RemoveGrokLogins } from "@/components/PlanUsage";
import { colorOf } from "@/components/Sky";
import { useDirectory } from "@/hooks/useDirectory";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { splitUsage } from "@/lib/plan-usage";
import { useToast } from "@/lib/toast";
import { useUndoToast } from "../team/bulk-toast";
import { useOrderMoves } from "./AccountOrder";
import { AccountMenu, AccountNotes, AgainDialog } from "./AiAccounts";
import "@/components/plan-usage.css";
import "./ai-hub.css";

/*
 * Configurações › IA e uso › "Contas de IA": one list of everything the agents think with, in the account picker's
 * groups: the viewer's accounts, the team's, then the workspace's API keys (`keys`). An account is one quiet line (its
 * maker's mark, its name, its plan and whose it is, the agents that think with it, its state at the end) that opens
 * it: its limits and its three permissions (Gerenciar, Usar em agentes, Atender todos), with its actions behind ⋯.
 * "Adicionar conta" (Connect) adds a plan or a key; "Ordem de uso" opens which account the agents go to next at a
 * limit, and the API-key switch.
 */

/** The login that speaks for an account: the one shared by its agents, else its first. */
const lead = <A extends MachineAccount>(logins: readonly A[]): A =>
  logins.find((l) => l.shared === true) ?? (logins[0] as A);

/** The newest usage any of an account's logins read: they share one plan's windows. */
const newestUsage = (logins: readonly AiHubAccount[]) =>
  logins
    .map((l) => l.usage)
    .filter((u): u is NonNullable<typeof u> => u !== null)
    .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0] ?? null;

/** "Max · de João": its plan, whose it is (the viewer's own needs no name: it is in "Suas contas"). */
function facts(t: TFunction, a: AiHubAccount): string {
  return [
    a.plan ? planName(a.plan) : null,
    a.ownerName && !a.mine ? t("aiHub.of", { name: firstName(a.ownerName) }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The maker: a coding plan's own name, else its program's ("Claude", "ChatGPT"). */
const makerOf = (t: TFunction, a: Pick<MachineAccount, "kind" | "provider">) =>
  planOf(a.provider)?.label ?? t(`aiAccounts.connect.${a.kind}`);

/** The state at a line's end: on hold by its provider, signed out, only its owner's, else its window closest to the limit. */
function AccountState({ a, meter }: { a: AiHubAccount; meter: boolean }) {
  const { t, i18n } = useTranslation();
  if (a.status === "active" && a.hold)
    return (
      <span className="aa-state" data-level="limited">
        {t("aiAccounts.held.state")}
      </span>
    );
  if (a.status !== "active")
    return (
      <span className="aa-state" data-level="almost">
        {t("aiAccounts.useReason.signed_out")}
      </span>
    );
  if (!a.rights.canUse && a.rights.useReason)
    return (
      <span className="aa-state">
        {t(`aiAccounts.useReason.${a.rights.useReason}`, { owner: firstName(a.ownerName ?? "") })}
      </span>
    );
  const text = planMeterText(t, i18n.language);
  const line = a.usage ? planLine(a.usage, text) : null;
  if (!line) return null;
  const limited = line.state === "limited";
  if (!line.top || !meter)
    return line.top || limited ? (
      <span className="aa-state" data-level={line.top ? line.level : "limited"}>
        {limited ? line.alert : line.top ? `${text.short(line.top)} ${line.top.used}%` : ""}
      </span>
    ) : null;
  return (
    <span className="ac-planmeter ac-planmeter--compact plan-row__meter" data-level={line.level} title={line.title}>
      <span className="ac-planmeter__line">{limited ? line.alert : `${text.short(line.top)} ${line.top.used}%`}</span>
      <Meter value={line.top.used} max={100} label={text.window(line.top)} marks={[PLAN_ALMOST]} />
    </span>
  );
}

/** A computer's own sign-in's state at its line's end: signed out, else its window closest to the limit. */
function UsageState({ usage, signedOut }: { usage: PlanUsage | null; signedOut: boolean }) {
  const { t, i18n } = useTranslation();
  if (signedOut)
    return (
      <span className="aa-state" data-level="almost">
        {t("aiAccounts.useReason.signed_out")}
      </span>
    );
  const text = planMeterText(t, i18n.language);
  const line = usage ? planLine(usage, text) : null;
  if (!line?.top) return null;
  const limited = line.state === "limited";
  return (
    <span className="ac-planmeter ac-planmeter--compact plan-row__meter" data-level={line.level} title={line.title}>
      <span className="ac-planmeter__line">{limited ? line.alert : `${text.short(line.top)} ${line.top.used}%`}</span>
      <Meter value={line.top.used} max={100} label={text.window(line.top)} marks={[PLAN_ALMOST]} />
    </span>
  );
}

/** "Lia e Dev pensam com ela": the agents an account thinks for, their faces first. */
function AccountAgents({ logins }: { logins: readonly AiHubAccount[] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const ids = [...new Set(logins.flatMap((l) => l.usedByIds ?? []))];
  const names = [...new Set(logins.flatMap((l) => l.usedBy))];
  if (names.length === 0) return <span className="aa-agents">{t("aiHub.thinksNone")}</span>;
  return (
    <span className="aa-agents">
      {ids.length > 0 && (
        <AvatarStack aria-hidden="true">
          {ids.slice(0, 4).map((id) => (
            <AgentAvatar key={id} agentId={id} name={dir.liveAgentName(id) ?? ""} size="xs" />
          ))}
        </AvatarStack>
      )}
      <span>{t("aiHub.thinks", { count: names.length, names: namesText(t, names, 2) })}</span>
    </span>
  );
}

/**
 * "Contas de IA": the accounts card, in groups (the viewer's, the team's, the API keys: `keys`, drawn by Settings),
 * opening each account and the order of use.
 */
export function AiAccountsTab({ keys }: { keys?: ReactNode }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const me = useMe();
  const { hub, loading, error, refetch } = useAiHub(org.id);
  const ai = useAiAccounts(org.id);
  const status = useAiStatus(org.id);
  const dir = useDirectory(org.id);
  const look = useRightHandLook();
  const connectAi = useConnectAi();
  const mayConnect = useMayConnectAi();
  const hold = usePlanHold();
  const planUsage = usePlanUsage(org.id);
  const [open, setOpen] = useState<string | null>(null);
  const [ownOpen, setOwnOpen] = useState<string | null>(null);
  const [ordering, setOrdering] = useState(false);
  // Looking at the plans: their usage is looked up again (it comes back as `machine.updated`).
  useEffect(() => {
    void api.machines.refreshAccountUsage(org.id).catch(() => undefined);
  }, [api, org.id]);
  if (loading)
    return (
      <Card>
        <LoadingList count={3} avatar={false} trailing />
      </Card>
    );
  if (!hub)
    return (
      <Card>
        <ErrorState error={error} onRetry={() => void refetch()} />
      </Card>
    );
  const blocks = hubAccountsInOrder(hub.accounts, me.data?.user.id ?? "");
  const grokLogins = removableLogins(ai.data?.accounts ?? [], "grok");
  const shown = blocks.find((b) => b.some((l) => l.id === open));
  const connect = connectAi && mayConnect && !hold && (
    <Button size="sm" icon="plus" data-add-ai-account onClick={() => addAccount()}>
      {t("aiHub.choice.add")}
    </Button>
  );
  // A computer's own sign-in ("Conta deste computador") is no account of the hub's: a line of its own, its use alone.
  const own = (planUsage.data?.accounts ?? []).filter((u) => u.accountId === null);
  const ownShown = own.find((u) => u.key === ownOpen);
  // No plan yet: the empty state invites one (over the keys, if any), its button the way in.
  const nothing = blocks.length === 0 && own.length === 0;
  // The first AI, no agent yet, or agents of theirs that can't think yet: Connect an AI, which gives it to them (and
  // whose end offers another account of that maker). Once they all think, one more account, for nobody in particular
  // (the order of use).
  const theirs = dir.agents.filter((x) => connectsPlanFor(x, me.data?.user.id));
  const asleep = theirs.some((x) => (aiStateOf(status.data, x.id) ?? "no_ai") === "no_ai");
  const addAccount = () =>
    connectAi?.open(blocks.length === 0 || theirs.length === 0 || asleep || status.isPending ? {} : { account: true });
  const row = (logins: AiHubAccount[]) => {
    const a = lead(logins);
    const title = accountShortName(t, a);
    const sub = facts(t, a);
    return (
      <div key={a.id} className="plan-row">
        <button
          type="button"
          className="plan-row__head ac-foldrow__head"
          aria-haspopup="dialog"
          onClick={() => setOpen(a.id)}
        >
          <ProviderLogo id={a.provider ?? a.kind} size="sm" off={a.status !== "active"} />
          <span className="plan-acct__name">
            <span className="plan-row__title" title={title}>
              {title}
            </span>
            {sub && (
              <span className="plan-row__facts" title={sub}>
                <span className="plan-row__owner">{sub}</span>
              </span>
            )}
          </span>
          <AccountState a={{ ...a, usage: newestUsage(logins) }} meter />
          <AccountAgents logins={logins} />
          <Icon name="chevronRight" size={16} className="plan-row__chevron" />
        </button>
      </div>
    );
  };
  const ownRow = (u: PlanAccountUsage) => {
    const title = accountName(t, u);
    const sub = [u.plan ? planName(u.plan) : null, u.mine ? null : accountWhose(t, u)].filter(Boolean).join(" · ");
    return (
      <div key={u.key} className="plan-row plan-row--own">
        <button
          type="button"
          className="plan-row__head ac-foldrow__head"
          aria-haspopup="dialog"
          onClick={() => setOwnOpen(u.key)}
        >
          <ProviderLogo id={u.provider ?? u.kind} size="sm" off={u.signedOut} />
          <span className="plan-acct__name">
            <span className="plan-row__title" title={title}>
              {title}
            </span>
            {sub && (
              <span className="plan-row__facts" title={sub}>
                <span className="plan-row__owner">{sub}</span>
              </span>
            )}
          </span>
          <UsageState usage={u.usage} signedOut={u.signedOut} />
          <Icon name="chevronRight" size={16} className="plan-row__chevron" />
        </button>
      </div>
    );
  };
  const groups = [
    { key: "yours", blocks: blocks.filter((b) => lead(b).mine), own: own.filter((u) => u.mine) },
    { key: "others", blocks: blocks.filter((b) => !lead(b).mine), own: own.filter((u) => !u.mine) },
  ] as const;
  return (
    <Card aria-labelledby="sec-ai-accounts">
      <CardHeader
        id="sec-ai-accounts"
        title={t("aiHub.accounts")}
        hint={{ name: t("common.about", { label: t("aiHub.accounts") }), text: t("aiHub.accountsHint") }}
        action={
          !nothing && (
            <span className="aa-acts">
              {hub.order.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="sortAsc"
                  title={t("aiHub.order.tip")}
                  aria-haspopup="dialog"
                  onClick={() => setOrdering(true)}
                >
                  {t("aiHub.order.title")}
                </Button>
              )}
              {connect}
            </span>
          )
        }
      />
      {hold && <PlanHold hold={hold} />}
      {nothing && !hold && (
        <EmptyState
          size="panel"
          agent={look}
          title={t("aiAccounts.page.emptyTitle")}
          actions={
            connectAi &&
            mayConnect && (
              <Button variant="primary" icon="plus" data-add-ai-account onClick={() => addAccount()}>
                {t("aiHub.choice.add")}
              </Button>
            )
          }
        >
          {t(mayConnect ? "usageViews.accounts.empty" : "aiAccounts.page.emptyViewer")}
        </EmptyState>
      )}
      {groups.map(
        (group) =>
          group.blocks.length + group.own.length > 0 && (
            <section key={group.key} className="aa-group" aria-label={t(`aiHub.choice.groups.${group.key}`)}>
              <p className="aa-group__label">{t(`aiHub.choice.groups.${group.key}`)}</p>
              <List className="plan-rows aa-list">
                {group.blocks.map(row)}
                {group.own.map(ownRow)}
              </List>
            </section>
          ),
      )}
      {/* One Grok login per agent is what connecting the same account for every agent left behind: the batch removal
          takes them all at once, and only ever the viewer's own. */}
      {grokLogins.length > 1 && <RemoveGrokLogins logins={grokLogins} />}
      {keys}
      {shown && <AccountDialog logins={shown} onClose={() => setOpen(null)} />}
      {ownShown && (
        <OwnSignInDialog used={ownShown} money={planUsage.data?.money ?? false} onClose={() => setOwnOpen(null)} />
      )}
      {ordering && <OrderDialog hub={hub} onClose={() => setOrdering(false)} />}
    </Card>
  );
}

/** An account's use in one place (the computer's own sign-in): its limits, then what used them. */
function AccountUse({
  used,
  usage,
  provider,
  money,
}: {
  /** The usage views' row of the account: its agents' parts. */
  used: PlanAccountUsage | undefined;
  /** Its newest windows, where the usage views have none. */
  usage: PlanUsage | null;
  provider: string | null;
  money: boolean;
}) {
  return (
    <>
      <AccountLimits used={used} usage={usage} provider={provider} />
      {used && <AccountUseDetail used={used} money={money} />}
    </>
  );
}

/** The computer's own sign-in ("Conta deste computador"): its use alone, since it has no permissions of its own. */
function OwnSignInDialog({ used, money, onClose }: { used: PlanAccountUsage; money: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={accountName(t, used)}
      subtitle={[used.plan ? planName(used.plan) : null, accountWhose(t, used)].filter(Boolean).join(" · ")}
      leading={<ProviderLogo id={used.provider ?? used.kind} size="sm" off={used.signedOut} />}
      closeLabel={t("common.close")}
      size="sm"
      className="aa-detail"
    >
      <div className="ac-dialog__body">
        <Section
          title={t("aiHub.detail.limits")}
          info={{ name: t("common.about", { label: t("aiHub.detail.limits") }), text: t("usageViews.estimate") }}
        >
          {used.usage ? (
            <AccountUse used={used} usage={null} provider={used.provider} money={money} />
          ) : (
            <p className="plan-empty">{noWindowsText(t, used)}</p>
          )}
        </Section>
        {used.kind === "codex" && !used.provider && (
          <SettingRows dialog>
            <CreditsRow target={{ machineId: used.machineId }} on={used.usage?.creditsOn === true} mine={used.mine} />
          </SettingRows>
        )}
      </div>
    </Dialog>
  );
}

type Permission = keyof AccountPermissions;
const MODES: readonly AccountAudienceMode[] = ["owner", "admins", "roles", "people", "everyone"];
const PERMISSIONS: readonly Permission[] = ["manage", "use", "reply"];
/** The detail's pages: its rows open each one in the same dialog, ‹ and Esc going back. */
type Page = "main" | "agents" | "usage" | Permission;
/** At most this many faces on the Agentes row, then their count. */
const AGENT_FACES = 4;

/**
 * An account opened, as a channel's settings (ADR 0059, addendum 2026-12-08): its limits, then a row each for its
 * agents, its use and its three permissions, each opening its page; its actions behind ⋯.
 */
function AccountDialog({ logins, onClose }: { logins: readonly AiHubAccount[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const roles = useRoles(org.id);
  const save = useSetAccountPermissions(org.id);
  const [page, setPage] = useState<Page>("main");
  const [picking, setPicking] = useState<{ which: Permission; mode: "roles" | "people" } | null>(null);
  const a = lead(logins);
  const owner = a.mine ? null : firstName(a.ownerName ?? "");
  const roleName = (id: string) => roles.data?.roles.find((r) => r.id === id)?.name ?? "";
  const modeLabel = (which: Permission, mode: AccountAudienceMode) => {
    if (which === "reply" && mode === "owner") return t("aiHub.modes.replyOwner");
    if (mode === "owner") return owner ? t("aiHub.modes.ownerOf", { name: owner }) : t("aiHub.modes.owner");
    if (mode === "admins") return owner ? t("aiHub.modes.adminsOf", { name: owner }) : t("aiHub.modes.admins");
    return t(`aiHub.modes.${mode}`);
  };
  const namesOf = (p: AccountAudience) =>
    p.mode === "roles" && p.roleIds.length
      ? joinNames(p.roleIds.map(roleName).filter(Boolean), t)
      : p.mode === "people" && p.userIds.length
        ? joinNames(
            p.userIds.map((id) => firstName(dir.memberById.get(id)?.name ?? "")),
            t,
          )
        : null;
  const valueLabel = (which: Permission, p: AccountAudience) => namesOf(p) ?? modeLabel(which, p.mode);
  const set = (which: Permission, next: AccountAudience) =>
    save.mutate(
      { accountId: a.id, permissions: { [which]: next } },
      {
        onSuccess: () => toast.show(t("aiHub.detail.saved")),
        onError: (e) => toast.show(errorText(t, e), "error"),
      },
    );
  const choose = (which: Permission, mode: AccountAudienceMode) => {
    if (mode === "roles" || mode === "people") return setPicking({ which, mode });
    if (mode === a.permissions[which].mode) return;
    set(which, { mode, userIds: [], roleIds: [] });
  };
  const claude = a.kind === "claude_code" && !a.provider;
  const may: Record<Permission, boolean> = {
    manage: a.rights.canSetManage,
    use: a.rights.canManage,
    reply: a.rights.canReplyAll,
  };
  const title = accountShortName(t, a);
  const more = t("aiHub.detail.more", { name: title });
  const qc = useQueryClient();
  const [again, setAgain] = useState(false);
  const account = groupPlans(logins)[0];
  // Signed out, the account thinks for nobody: what it needs is the way back in, never its last limits.
  const signedOut = a.status !== "active";
  const mayAgain = a.mine && logins.some(offersSignInAgain);
  // Who used it, from the usage views: the same split the Usage tab showed, now here with its account.
  const ai = useAiAccounts(org.id);
  const planUsage = usePlanUsage(org.id);
  const used = groupUsageAccounts(
    (planUsage.data?.accounts ?? []).filter((u) => u.accountId !== null && logins.some((l) => l.id === u.accountId)),
    ai.data,
  )[0];
  const money = planUsage.data?.money ?? false;
  const agentIds = [...new Set(logins.flatMap((l) => l.usedByIds ?? []))];
  const main = page === "main";
  const back = () => setPage("main");
  const pageTitle =
    page === "agents"
      ? t("aiHub.detail.agents")
      : page === "usage"
        ? t("aiHub.detail.usage")
        : main
          ? title
          : t(`aiHub.detail.${page}`);
  const hint = (which: Permission) =>
    [t(`aiHub.detail.${which}Hint`), claude && which !== "manage" ? t("aiHub.detail.claudeTerms") : ""]
      .filter(Boolean)
      .join(" ");
  const usage = a.usage || used?.usage;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={pageTitle}
      subtitle={main ? [makerOf(t, a), facts(t, a)].filter(Boolean).join(" · ") : title}
      description={page === "manage" || page === "use" || page === "reply" ? hint(page) : undefined}
      // A page opened from a row: its title, the account under it, the way back before them; Esc goes back too.
      leading={
        main ? (
          <ProviderLogo id={a.provider ?? a.kind} size="sm" off={signedOut} />
        ) : (
          <Button variant="ghost" size="sm" iconOnly icon="chevronLeft" aria-label={t("common.back")} onClick={back} />
        )
      }
      onEscapeKeyDown={(e) => {
        if (main) return;
        e.preventDefault();
        back();
      }}
      actions={main ? <AccountMenu logins={logins} canManage={a.rights.canManage} label={more} /> : undefined}
      closeLabel={t("common.close")}
      size="sm"
      className="aa-detail"
    >
      {page === "agents" ? (
        <AccountAgentsPage account={a} agentIds={agentIds} used={used} onDone={back} />
      ) : (
        <Locked when={save.isPending}>
          <div className="ac-dialog__body">
            {main && (
              <>
                <AccountNotes
                  logins={logins}
                  title={title}
                  {...(mayAgain
                    ? {
                        signIn: (
                          <Button size="sm" variant="primary" onClick={() => setAgain(true)}>
                            {t("aiAccounts.page.signInAgain")}
                          </Button>
                        ),
                      }
                    : {})}
                />
                {!signedOut &&
                  (usage ? (
                    <AccountLimits used={used} usage={a.usage} provider={a.provider} />
                  ) : (
                    <p className="plan-empty">{notSharedText(t, a) ?? t("aiHub.detail.noLimits")}</p>
                  ))}
                {/* The rows under the limits, from edge to edge of the dialog, the last on its bottom edge. */}
                <SettingRows dialog>
                  <SettingRow
                    title={t("aiHub.detail.agents")}
                    value={
                      agentIds.length > 0 ? (
                        <>
                          <AvatarStack>
                            {agentIds.slice(0, AGENT_FACES).map((id) => (
                              <AgentAvatar key={id} agentId={id} name={dir.liveAgentName(id) ?? ""} size="xs" />
                            ))}
                          </AvatarStack>
                          {agentIds.length}
                        </>
                      ) : (
                        t("aiHub.detail.agentsNone")
                      )
                    }
                    onOpen={() => setPage("agents")}
                  />
                  {used && used.monthTokens > 0 && (
                    <SettingRow
                      title={t("aiHub.detail.usage")}
                      value={t("usageViews.monthTokens", {
                        tokens: formatTokensShort(t, i18n.language, used.monthTokens),
                      })}
                      onOpen={() => setPage("usage")}
                    />
                  )}
                  {PERMISSIONS.map((which) => (
                    <SettingRow
                      key={which}
                      title={t(`aiHub.detail.${which}`)}
                      value={valueLabel(which, a.permissions[which])}
                      {...(may[which] ? { onOpen: () => setPage(which) } : {})}
                    />
                  ))}
                  {a.kind === "codex" && !a.provider && (
                    <CreditsRow target={{ accountId: a.id }} on={a.creditsOn === true} mine={a.mine} />
                  )}
                </SettingRows>
              </>
            )}
            {page === "usage" && used && <AccountUseDetail used={used} money={money} />}
            {(page === "manage" || page === "use" || page === "reply") && (
              <OptionList<AccountAudienceMode>
                aria-label={t(`aiHub.detail.${page}`)}
                value={a.permissions[page].mode}
                disabled={!may[page] || save.isPending}
                onValueChange={(mode) => choose(page, mode)}
                options={MODES.map((m) => {
                  const names = m === a.permissions[page].mode ? namesOf(a.permissions[page]) : null;
                  return {
                    value: m,
                    title: modeLabel(page, m),
                    ...(names ? { description: names } : {}),
                    ...(names && (m === "roles" || m === "people")
                      ? {
                          children: (
                            <Button size="sm" onClick={() => setPicking({ which: page, mode: m })}>
                              {t("aiHub.detail.pickAgain")}
                            </Button>
                          ),
                        }
                      : {}),
                  };
                })}
              />
            )}
          </div>
        </Locked>
      )}
      {again && account && (
        <AgainDialog
          account={account}
          onClose={() => setAgain(false)}
          onDone={() => {
            setAgain(false);
            for (const key of [queryKeys.aiAccounts(org.id), queryKeys.planUsage(org.id), queryKeys.agents(org.id)])
              void qc.invalidateQueries({ queryKey: key });
          }}
        />
      )}
      {picking && (
        <PickDialog
          mode={picking.mode}
          ownerId={a.ownerId}
          start={a.permissions[picking.which].mode === picking.mode ? a.permissions[picking.which] : null}
          title={t(`aiHub.detail.${picking.which}`)}
          onClose={() => setPicking(null)}
          onSave={(ids) => {
            set(picking.which, {
              mode: picking.mode,
              userIds: picking.mode === "people" ? ids : [],
              roleIds: picking.mode === "roles" ? ids : [],
            });
            setPicking(null);
          }}
        />
      )}
    </Dialog>
  );
}

/**
 * "Usar créditos do ChatGPT" (ADR 0118, addendum 2026-12-09): past its Codex limit a ChatGPT plan's agents go on into
 * its credits, which Automatic Reload may charge to a card, so it is off until the person who connected it turns it on.
 */
function CreditsRow({
  target,
  on,
  mine,
}: {
  target: { accountId: string } | { machineId: string };
  on: boolean;
  mine: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const save = useSetPlanCredits(org.id);
  // What it saved shows at once: the own sign-in's comes back only with the usage views' refetch.
  const [saved, setSaved] = useState(on);
  useEffect(() => setSaved(on), [on]);
  const label = t("aiHub.credits.label");
  const hint = mine
    ? t("aiHub.credits.hint")
    : t("common.joinSentences", { a: t("aiHub.credits.hint"), b: t("aiHub.credits.ownerOnly") });
  return (
    <SettingRow title={label} hint={{ name: t("common.about", { label }), text: hint }}>
      <Switch
        checked={save.isPending ? save.variables.on : saved}
        disabled={!mine || save.isPending}
        onCheckedChange={(next) =>
          save.mutate(
            { target, on: next },
            { onSuccess: (r) => setSaved(r.on), onError: (e) => toast.show(errorText(t, e), "error") },
          )
        }
      />
    </SettingRow>
  );
}

/** The detail's top: its windows, split in each agent's color, its models at a limit of their own, near the limit why. */
function AccountLimits({
  used,
  usage,
  provider,
}: {
  used: PlanAccountUsage | undefined;
  usage: PlanUsage | null;
  provider: string | null;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const text = planMeterText(t, i18n.language);
  const shown = used?.usage ?? usage;
  const line = shown ? planLine(shown, text) : null;
  const listed = Boolean(used && accountShares(used).shown.length > 0);
  return (
    <div className="aa-limits">
      {used?.usage && listed ? (
        <PlanMeter usage={splitUsage(used.usage, (id) => agentGradient(colorOf(dir.agentById.get(id))))} text={text} />
      ) : (
        shown && <PlanMeter usage={shown} text={text} />
      )}
      <PlanModels usage={shown} provider={provider} />
      {used && line && line.state !== "ok" && <HandoffNudge account={used} />}
    </div>
  );
}

/** "Uso": its agents and its kinds of use, biggest first, then the month's tokens. */
function AccountUseDetail({ used, money }: { used: PlanAccountUsage; money: boolean }) {
  const { t, i18n } = useTranslation();
  const text = planMeterText(t, i18n.language);
  const shares = accountShares(used);
  const window = shares.window ? text.short(shares.window) : null;
  return (
    <>
      {shares.shown.length > 0 && <AgentShares shares={shares} window={window} />}
      <KindShares account={used} window={window} />
      {used.monthTokens > 0 && (
        <div className="plan-details__facts">
          {t("usageViews.monthTokens", { tokens: formatTokensShort(t, i18n.language, used.monthTokens) })}
          {money && typeof used.equivalentUsd === "number"
            ? ` · ${t("usageViews.equivalent", { amount: formatUsd(i18n.language, used.equivalentUsd) })}`
            : null}
        </div>
      )}
    </>
  );
}

/**
 * "Agentes": every agent with a check, those that think with the account checked, its own first by their part of the
 * week. Checking one puts it on the account (`applySetup`, by each agent's own rules: one that can't take it says why,
 * dimmed); unchecking one takes it off (`releaseAccountAgents`), its line saying where it goes. Nothing changes until
 * Salvar; Desfazer in the toast puts them all back.
 */
function AccountAgentsPage({
  account: a,
  agentIds,
  used,
  onDone,
}: {
  account: AiHubAccount;
  /** The agents that think with it now. */
  agentIds: readonly string[];
  used: PlanAccountUsage | undefined;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const undoToast = useUndoToast();
  const bulk = useAgentsBulk(org.id);
  const agents = useAgents(org.id);
  const models = useModels();
  const dir = useDirectory(org.id);
  const text = planMeterText(t, i18n.language);
  const onIt = new Set(agentIds);
  const shares = used ? accountShares(used) : null;
  const shareOf = new Map([...(shares?.shown ?? []), ...(shares?.rest ?? [])].map((r) => [r.agentId, r]));
  const all = (agents.data ?? []).filter((x) => x.listed !== false);
  const on = all
    .filter((x) => onIt.has(x.id))
    .sort((x, y) => (shareOf.get(y.id)?.share ?? 0) - (shareOf.get(x.id)?.share ?? 0));
  const off = all.filter((x) => !onIt.has(x.id));
  const setup = aiChoiceSetup({ brain: a.kind, account: a.id, machineId: a.machineId, model: null });
  const preview = useSetupPreview(
    org.id,
    setup,
    off.map((x) => x.id),
  );
  const onIds = on.map((x) => x.id);
  const release = useQuery({
    queryKey: [...queryKeys.aiAccounts(org.id), "release", a.id, onIds],
    queryFn: () => api.machines.releaseAccountAgents(org.id, a.id, onIds, true),
    enabled: onIds.length > 0,
  });
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const chosen = picked ?? onIt;
  const added = off.filter((x) => chosen.has(x.id)).map((x) => x.id);
  const removed = on.filter((x) => !chosen.has(x.id)).map((x) => x.id);
  const count = added.length + removed.length;
  const nowOf = (x: Agent) =>
    x.brain && x.brain.kind !== "model"
      ? brainLine(t, x.brain, "").text
      : isAuto(x.model)
        ? t("brain.auto.label")
        : (models.data?.models.find((m) => m.id === x.model)?.label ?? x.model);
  const ownerOf = (x: Agent) => {
    const name = x.ownerUserId ? dir.memberById.get(x.ownerUserId)?.name : undefined;
    return name ? firstName(name) : undefined;
  };
  const window = shares?.window ?? null;
  // "35% da semana · 40,1 mi tokens": its part of the window the meter splits, and its month.
  const shareLine = (id: string) => {
    const r = shareOf.get(id);
    if (!r) return t("usageViews.usesNow");
    const cells = shareCells(t, i18n.language, window ? text.short(window) : null, r);
    const part =
      cells.share && window
        ? window.kind === "seven_day"
          ? t("aiHub.detail.shareWeek", { share: cells.share })
          : t("aiHub.detail.shareOf", { share: cells.share, window: text.short(window) })
        : null;
    return [part, cells.tokens].filter(Boolean).join(" · ") || t("usageViews.usesNow");
  };
  const goesTo = (r: AccountReleaseResult | undefined) =>
    r?.to?.kind === "account"
      ? t("aiHub.detail.movesTo", { name: r.to.name })
      : r?.to?.kind === "own"
        ? t("aiHub.detail.movesOwn")
        : r?.to?.kind === "api"
          ? t("aiHub.detail.movesApi")
          : t("aiHub.detail.leaves");
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(chosen);
    if (checked) next.add(id);
    else next.delete(id);
    setPicked(next);
  };
  const refetch = () => {
    for (const key of [
      queryKeys.agents(org.id),
      queryKeys.agentPages(org.id),
      queryKeys.aiStatus(org.id),
      queryKeys.aiAccounts(org.id),
      queryKeys.planUsage(org.id),
    ])
      void qc.invalidateQueries({ queryKey: key });
  };
  const saveAll = async () => {
    setBusy(true);
    try {
      const done = added.length ? await api.agents.applySetup(org.id, { setup, agentIds: added }) : [];
      const gone = removed.length ? (await api.machines.releaseAccountAgents(org.id, a.id, removed)).results : [];
      const moved = gone.filter((r) => r.status === "moved").map((r) => r.agentId);
      const changed = done.filter((r) => r.status !== "skipped").length + moved.length;
      const back = setupsBefore(done);
      // One Desfazer for both: the agents put on it go back to what they had, those taken off come back to it.
      const undo =
        back.length > 0 || moved.length > 0
          ? async (): Promise<AgentsBulkResult> => {
              const r: AgentsBulkResult =
                back.length > 0 ? await bulk.mutateAsync({ type: "setups", changes: back }) : { done: [], failed: [] };
              if (moved.length > 0) {
                try {
                  const again = await api.agents.applySetup(org.id, { setup, agentIds: moved });
                  for (const x of again) (x.status === "skipped" ? r.failed : r.done).push(x.agentId);
                } catch (e) {
                  r.failed.push(...moved);
                  r.error ??= e;
                }
              }
              refetch();
              return r;
            }
          : null;
      if (changed > 0) undoToast(t("aiHub.detail.agentsSaved", { count: changed }), undo);
      if (changed < count) toast.show(t("agentPage.work.brain.copy.missed", { count: count - changed }), "error");
      refetch();
      onDone();
    } catch (e) {
      toast.show(errorText(t, e), "error");
    } finally {
      setBusy(false);
    }
  };
  const results = new Map((preview.data ?? []).map((r) => [r.agentId, r]));
  const releases = new Map((release.data?.results ?? []).map((r) => [r.agentId, r]));
  const row = (x: Agent) => {
    const was = onIt.has(x.id);
    const out = releases.get(x.id);
    const into = results.get(x.id);
    const checked = chosen.has(x.id);
    // One the person can't move stays as it is, dimmed, its line saying why.
    const fixed = was ? !release.isPending && out?.status !== "moved" : !preview.isPending && (!into || !changes(into));
    const now = t("agentPage.work.brain.copy.now", { brain: nowOf(x) });
    const line = was
      ? fixed
        ? t("aiHub.detail.cantMove")
        : checked
          ? shareLine(x.id)
          : goesTo(out)
      : into && (fixed || checked)
        ? setupResultLine(t, into, { now: nowOf(x), owner: ownerOf(x) })
        : now;
    const id = `aa-agent-${x.id}`;
    return (
      <label key={x.id} htmlFor={id} className="scope-row" data-off={fixed || undefined}>
        <Checkbox
          id={id}
          checked={checked}
          disabled={fixed || busy}
          onCheckedChange={(on) => toggle(x.id, on === true)}
        />
        <AgentAvatar agentId={x.id} name={x.name} size="sm" />
        <span className="scope-row__text">
          <span>{x.name}</span>
          <span className="small muted">{line}</span>
        </span>
      </label>
    );
  };
  return (
    <>
      <Locked when={busy}>
        <div className="ac-dialog__body">
          {all.length === 0 ? (
            <p className="plan-empty">{t("aiHub.detail.agentsNone")}</p>
          ) : (
            <div className="aa-stays-list" aria-busy={preview.isPlaceholderData || undefined}>
              {[...on, ...off].map(row)}
            </div>
          )}
        </div>
      </Locked>
      <DialogFooter bar>
        <Button disabled={busy} onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" disabled={count === 0 || busy} loading={busy} onClick={() => void saveAll()}>
          {count === 0 ? t("common.save") : t("aiHub.detail.saveChanges", { count })}
        </Button>
      </DialogFooter>
    </>
  );
}

/** "Cargos" or "Pessoas": who besides the account's owner, with a check each. */
function PickDialog({
  mode,
  ownerId,
  start,
  title,
  onClose,
  onSave,
}: {
  mode: "roles" | "people";
  ownerId: string | null;
  start: AccountAudience | null;
  title: string;
  onClose: () => void;
  onSave: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const roles = useRoles(org.id);
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    new Set(mode === "roles" ? (start?.roleIds ?? []) : (start?.userIds ?? [])),
  );
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const all =
    mode === "roles"
      ? sortRoles((roles.data?.roles ?? []).filter((r) => !isEveryone(r))).map((r) => ({ id: r.id, name: r.name }))
      : dir.members.filter((m) => m.userId !== ownerId).map((m) => ({ id: m.userId, name: m.name }));
  const shown = all.filter((x) => !query || x.name.toLowerCase().includes(query));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={t(mode === "roles" ? "aiHub.detail.pickRoles" : "aiHub.detail.pickPeople")}
      closeLabel={t("common.close")}
      size="sm"
    >
      <DialogSearchList
        query={q}
        onQueryChange={setQ}
        search={all.length > 8}
        searchLabel={t(mode === "roles" ? "aiHub.detail.searchRoles" : "aiHub.detail.searchPeople")}
        searchPlaceholder={t(mode === "roles" ? "aiHub.detail.searchRoles" : "aiHub.detail.searchPeople")}
        listLabel={title}
        isEmpty={shown.length === 0}
        emptyText={t("aiHub.detail.nobody")}
      >
        {shown.map((x) => {
          const id = `aa-pick-${x.id}`;
          return (
            <label key={x.id} htmlFor={id} className="scope-row">
              <Checkbox id={id} checked={picked.has(x.id)} onCheckedChange={(on) => toggle(x.id, on)} />
              <span className="scope-row__text">
                <span>{x.name}</span>
              </span>
            </label>
          );
        })}
      </DialogSearchList>
      <DialogFooter bar>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={picked.size === 0} onClick={() => onSave([...picked])}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * "Ordem de uso": one box per maker and computer, its accounts numbered first to last (whoever may move one drags it
 * by its place, or presses the place for Mover para cima / para baixo), a signed-out one skipped at the end; then the
 * switch that goes on with the API key once every plan is at its limit.
 */
function OrderDialog({ hub, onClose }: { hub: AiHub; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const fallback = useSetKeyFallback(org.id);
  // The order's own view: a move updates it at once.
  const groups = useAccountOrder(org.id).data?.groups ?? hub.order;
  const several = new Set(groups.map((g) => g.machineId)).size > 1 || groups.length > 1;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("aiHub.order.title")}
      description={t("aiHub.order.sub")}
      closeLabel={t("common.close")}
      className="aa-order"
    >
      <div className="ac-dialog__body">
        {groups.map((g) => (
          <OrderGroup key={`${g.machineId}:${g.kind}`} group={g} computer={several} />
        ))}
        <Section divider>
          <SettingRow
            title={t("aiHub.order.fallback")}
            hint={{
              name: t("common.about", { label: t("aiHub.order.fallback") }),
              text: t("aiHub.order.fallbackHint"),
            }}
            htmlFor="aa-fallback"
          >
            <Switch
              id="aa-fallback"
              checked={hub.keyFallback}
              disabled={!hub.canConfigure || fallback.isPending}
              onCheckedChange={(on) => fallback.mutate(on, { onError: (e) => toast.show(errorText(t, e), "error") })}
            />
          </SettingRow>
        </Section>
      </div>
    </Dialog>
  );
}

/** One maker's accounts on one computer, in their order: the placed first, the skipped after. */
function OrderGroup({ group, computer }: { group: AccountOrderGroup; computer: boolean }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const { place, drop } = useOrderMoves(org.id, group);
  const blocks = orderAccounts(group.accounts);
  const places = orderPlaces(group.accounts);
  // A row goes by its first login, which the grip names; moving it moves the whole account.
  const rows = [...blocks.filter((_, i) => places[i] !== null), ...blocks.filter((_, i) => places[i] === null)].map(
    (b) => b[0] as (typeof b)[number],
  );
  // Alone in its order, an account has nothing to move past: its number, no grip.
  const alone = places.filter((n) => n !== null).length < 2;
  const maker = t(`aiAccounts.connect.${group.kind}`);
  const name = computer
    ? t("aiHub.order.group", {
        maker,
        computer: computerNameOf(t, org.name, group.computer, isPersonal(org)),
      })
    : maker;
  const text = planMeterText(t, i18n.language);
  return (
    <div className="plan-order">
      <div className="plan-order__head">
        <div className="plan-order__title ac-iconline">
          <ProviderLogo id={group.kind} size="xs" />
          <span className="ac-hintline">
            <span>{name}</span>
            <InfoHint name={t("common.about", { label: name })}>{t("usageViews.order.hint")}</InfoHint>
          </span>
        </div>
      </div>
      {rows.map((a) => {
        const title = accountShortName(t, a);
        const skipped = places[blocks.findIndex((b) => b.includes(a))] === null;
        const line = a.usage ? planLine(a.usage, text) : null;
        const limited = line?.state === "limited";
        const state =
          a.status !== "active"
            ? { level: "almost", text: t("aiHub.order.signedOut") }
            : skipped
              ? { level: "", text: t("aiHub.order.skipped") }
              : limited
                ? { level: "limited", text: line?.alert ?? "" }
                : line?.top
                  ? { level: line.level, text: `${text.short(line.top)} ${line.top.used}%` }
                  : null;
        const sub = [
          a.plan ? planName(a.plan) : null,
          a.ownerName ? t("aiHub.of", { name: firstName(a.ownerName) }) : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div key={a.id} className="plan-row plan-row--placed" data-skipped={skipped || undefined} {...drop(a.id)}>
            {alone ? (
              <span className="plan-row__place" aria-hidden={skipped || undefined}>
                {skipped ? "" : 1}
              </span>
            ) : (
              place(a.id, title)
            )}
            <div className="plan-row__head">
              <span className="plan-acct__name">
                <span className="plan-row__title" title={title}>
                  {title}
                </span>
                {sub && (
                  <span className="plan-row__facts" title={sub}>
                    <span className="plan-row__owner">{sub}</span>
                  </span>
                )}
              </span>
              {state && (
                <span className="aa-state" data-level={state.level}>
                  {state.text}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
