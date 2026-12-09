import type { AiAccounts, PlanAccountInfo, PlanAccountUsage, PlanUseKind } from "@agenteschat/client";
import { keys, useApi, useModels, usePlanUsage } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatPercent, formatTokensShort, formatUsd, joinNames } from "@agenteschat/client/lib/format";
import { accountKinds } from "@agenteschat/client/lib/plan-usage";
import { planName } from "@agenteschat/client/lib/plans";
import { AUTO, apiProviderOf } from "@agenteschat/client/lib/providers";
import { Button, Card, CardHeader, Dialog, DialogFooter, Icon, Meter, ProviderLogo } from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { accountName, type accountShares, accountWhose, shareCells } from "@/lib/plan-usage";
import { useToast } from "@/lib/toast";
import "./plan-usage.css";

/*
 * The usage views (ADR 0063): an account's head, shared with the agent's "Uso" tab; an account's agents and kinds of
 * use, shown in its detail (Contas de IA); and the API per agent. Money only where the server sent it (`view_usage`).
 */

/** An account's head: the maker's mark (it names the maker), its name and plan, and whose it is. */
export function AccountHead({ account, extra }: { account: PlanAccountInfo; extra?: string | null }) {
  const { t } = useTranslation();
  const sub = [accountWhose(t, account), extra].filter(Boolean).join(" · ");
  return (
    <div className="plan-acct ac-mediarow ac-mediarow--row">
      <span className="ac-mediarow__face">
        <ProviderLogo id={account.provider ?? account.kind} size="sm" off={account.signedOut} />
      </span>
      <span className="ac-mediarow__head">
        <span className="plan-acct__name">
          {accountName(t, account)}
          {account.plan && <span className="plan-acct__chip">{planName(account.plan)}</span>}
          {account.signedOut && (
            <span className="plan-acct__chip plan-acct__chip--out">{t("usageViews.signedOut")}</span>
          )}
        </span>
      </span>
      {sub && <span className="ac-mediarow__body plan-acct__sub">{sub}</span>}
    </div>
  );
}

/** A list's label over its columns: the window's short name heads the shares. */
function SharesHead({ label, window }: { label: string; window: string | null }) {
  return (
    <p className="plan-group__label plan-shares__cols">
      <span>{label}</span>
      {window && <span className="plan-shares__share">{window}</span>}
    </p>
  );
}

/** One row's columns after its face: the name, its share of the window, its tokens this month. */
function ShareCells({ name, cells }: { name: string; cells: ReturnType<typeof shareCells> }) {
  return (
    <>
      <b>{name}</b>
      {cells.share && <span className="plan-shares__share">{cells.share}</span>}
      <span className="plan-shares__tokens">{cells.tokens}</span>
    </>
  );
}

/** The account's agents, biggest share first, in columns; past the first few, one row that opens the rest in place. */
export function AgentShares({ shares, window }: { shares: ReturnType<typeof accountShares>; window: string | null }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [open, setOpen] = useState(false);
  return (
    <div className="plan-group">
      <SharesHead label={t("shell.agents")} window={window} />
      <div className="plan-shares">
        {(open ? [...shares.shown, ...shares.rest] : shares.shown).map((a) => {
          const name = dir.liveAgentName(a.agentId) ?? a.name;
          return (
            <Link
              key={a.agentId}
              className="plan-shares__row plan-shares__cols"
              to="/org/$orgId/agents/$agentId"
              params={{ orgId: org.id, agentId: a.agentId }}
              search={{ tab: "usage" }}
            >
              <AgentAvatar agentId={a.agentId} size="xs" name={name} />
              <ShareCells name={name} cells={shareCells(t, i18n.language, window, a)} />
            </Link>
          );
        })}
        {!open && shares.rest.length > 0 && (
          <button
            type="button"
            className="plan-shares__row plan-shares__cols"
            aria-expanded={false}
            onClick={() => setOpen(true)}
          >
            <span />
            <ShareCells
              name={t("usageViews.moreAgents", { count: shares.rest.length })}
              cells={shareCells(t, i18n.language, window, { share: shares.restShare, tokens: shares.restTokens })}
            />
          </button>
        )}
      </div>
    </div>
  );
}

const KIND_ICONS = { handoffs: "swap", people: "person", routines: "routines" } as const satisfies Record<
  PlanUseKind,
  string
>;

/** Under the agents, what the account's use was for, in the same columns. */
export function KindShares({ account, window }: { account: PlanAccountUsage; window: string | null }) {
  const { t, i18n } = useTranslation();
  const kinds = accountKinds(account);
  if (kinds.length === 0) return null;
  return (
    <div className="plan-group">
      <SharesHead label={t("usage.kinds.label")} window={window} />
      <div className="plan-shares plan-kinds">
        {kinds.map((k) => (
          <div key={k.kind} className="plan-shares__row plan-shares__cols">
            <span className="plan-kinds__icon">
              <Icon name={KIND_ICONS[k.kind]} size={16} />
            </span>
            <ShareCells
              name={t(`usage.kinds.${k.kind}`)}
              cells={shareCells(t, i18n.language, window, { share: k.percent, tokens: k.tokens })}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Near or at the limit, when handoffs led the week: one line on why, with the way to ask the agent that took most of
 * them directly. Far from the limit it would only be noise.
 */
export function HandoffNudge({ account }: { account: PlanAccountUsage }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const target = account.hint ? dir.agentById.get(account.hint.agentId) : undefined;
  if (!target) return null;
  return (
    <p className="plan-kinds__hint">
      {t("usage.hint.handoffs")}{" "}
      <Link
        className="ac-link ac-link--muted"
        to="/org/$orgId/dm/agent/$agentId"
        params={{ orgId: org.id, agentId: target.id }}
      >
        {t("usage.hint.message", { name: target.name })}
      </Link>
    </p>
  );
}

/** "US$ 0,32 de US$ 50,00 (padrão do workspace)": the closing "(…)" wraps as one piece, not split across lines. */
function noteWhole(text: string) {
  const m = /^(.*\S)\s+(\(.+\))$/.exec(text);
  if (!m) return text;
  return (
    <>
      {m[1]} <span className="plan-api__note">{m[2]}</span>
    </>
  );
}

/** The API per agent this month: each one's share of its budget, and the money where the server sent it. */
export function ApiCard() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const data = usePlanUsage(org.id).data;
  const dir = useDirectory(org.id);
  const provider = apiProviderOf(AUTO, useModels().data?.models ?? []);
  if (!data || data.api.length === 0) return null;
  return (
    <Card aria-labelledby="sec-usage-api">
      <CardHeader id="sec-usage-api" icon="key" mark={provider} title={t("usageViews.api.title")} />
      <div className="plan-api">
        {data.api.map((a) => {
          const name = dir.liveAgentName(a.agentId) ?? a.name;
          // The server's percent has one decimal, so a tiny spend comes as 0: the money, when sent, is exact.
          const percent = a.costUsd !== undefined && a.budgetUsd ? (a.costUsd / a.budgetUsd) * 100 : a.budgetPercent;
          return (
            <Link
              key={a.agentId}
              className="plan-api__row"
              to="/org/$orgId/agents/$agentId"
              params={{ orgId: org.id, agentId: a.agentId }}
              search={{ tab: "usage" }}
            >
              <AgentAvatar agentId={a.agentId} size="sm" name={name} />
              <span className="plan-api__name">
                <b>{name}</b>
                <small>{t("usageViews.tokens", { tokens: formatTokensShort(t, i18n.language, a.tokens) })}</small>
              </span>
              <span className="plan-api__meter">
                <Meter value={Math.min(100, percent)} max={100} label={t("settings.usageAgentMeter", { name })} />
              </span>
              <span className="plan-api__value">
                {t("usageViews.budgetShare", { percent: formatPercent(i18n.language, percent) })}
                {a.costUsd !== undefined && a.budgetUsd !== undefined && (
                  <small>
                    {noteWhole(
                      t(a.budgetIsDefault ? "settings.usageAgentLineDefault" : "settings.usageAgentLine", {
                        spent: formatUsd(i18n.language, a.costUsd),
                        budget: formatUsd(i18n.language, a.budgetUsd),
                      }),
                    )}
                  </small>
                )}
              </span>
            </Link>
          );
        })}
      </div>
    </Card>
  );
}

/**
 * "Remover todos os logins do Grok" (issue #319): connecting one account for every agent used to leave one login per
 * agent, and nobody removes eighteen of them one by one. One confirmation takes every Grok login the viewer owns, on
 * every computer; another person's stays (the server refuses those anyway), and so does every other program's.
 */
export function RemoveGrokLogins({ logins }: { logins: AiAccounts["accounts"] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const computers = joinNames([...new Set(logins.map((l) => l.computer))], t);
  const remove = async () => {
    setBusy(true);
    try {
      for (const l of logins) await api.machines.removeAccount(org.id, l.machineId, l.id);
      toast.show(t("aiAccounts.page.removeAllDone", { n: logins.length }));
      setOpen(false);
      for (const key of [keys.planUsage(org.id), keys.aiAccounts(org.id), keys.agents(org.id), keys.aiStatus(org.id)])
        void qc.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.show(errorText(t, error), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="sm" variant="link" className="ac-link--danger" disabled={busy} onClick={() => setOpen(true)}>
        {t("aiAccounts.page.removeAllGrok")}
      </Button>
      {open && (
        <Dialog
          open
          onOpenChange={(o) => !o && !busy && setOpen(false)}
          title={t("aiAccounts.page.removeAllTitle", { n: logins.length })}
          description={t("aiAccounts.page.removeAllText", { computers })}
          closeLabel={t("common.close")}
          size="sm"
        >
          <DialogFooter>
            <Button disabled={busy} onClick={() => setOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={busy} disabled={busy} onClick={() => void remove()}>
              {t("aiAccounts.page.removeAllGrok")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
