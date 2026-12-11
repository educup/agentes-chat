import type { PersonalAgentAdminRow, PersonalAgentsSettings } from "@agenteschat/client";
import { usePersonalAgentsAdminActions, usePersonalAgentsOverview } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatUsd } from "@agenteschat/client/lib/format";
import {
  opensPersonalAgentsAdmin,
  personalAdminGroups,
  personalAgentFacts,
  personalBudgetChoices,
  personalCapChoices,
  personalStatusText,
  personalUsageLine,
  utcDay,
} from "@agenteschat/client/lib/personal-agents-admin";
import {
  Button,
  Card,
  CardFooter,
  CardHeader,
  Dialog,
  DialogFooter,
  EmptyState,
  MenuItem,
  MoreMenu,
  SearchField,
  Select,
  SettingRow,
  SettingRows,
  Switch,
} from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/** "No cap" in the budget's list: a value a Select can hold. */
const NO_BUDGET = "none";

/**
 * Settings › Personal agents (ADR 0283 §9), for `administrator` and `manage_agents`: the workspace's three switches,
 * then every member's live personal agents by person, each person's month on the workspace's keys, and per agent only
 * what admins may know (whose it is, what kind of brain, what it reads by mode, the day it last worked). An admin
 * pauses, resumes or deletes one; never edits it, talks to it or reads its conversations.
 */
export function PersonalAgentsAdminSection() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const opens = opensPersonalAgentsAdmin(org);
  const overview = usePersonalAgentsOverview(org.id, opens);
  const actions = usePersonalAgentsAdminActions(org.id);
  const [query, setQuery] = useState("");
  const [deleting, setDeleting] = useState<PersonalAgentAdminRow | null>(null);
  if (!overview.data) {
    return overview.isError ? (
      <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
    ) : (
      <LoadingList count={3} trailing />
    );
  }
  const data = overview.data;
  // What is being saved shows at once.
  const pending: Partial<PersonalAgentsSettings> = actions.settings.isPending ? (actions.settings.variables ?? {}) : {};
  const shown = { ...data.settings, ...pending };
  const save = (patch: Partial<PersonalAgentsSettings>) =>
    actions.settings.mutate(patch, { onError: (err) => toast.show(errorText(t, err), "error") });
  const groups = personalAdminGroups(data, query);
  const nameOf = (userId: string) => dir.memberById.get(userId)?.name ?? null;
  const hold = (a: PersonalAgentAdminRow, held: boolean) =>
    actions.hold.mutate(
      { agentId: a.id, held },
      {
        onSuccess: () => toast.show(t(held ? "personalAgents.paused" : "personalAgents.released")),
        onError: (err) => toast.show(errorText(t, err), "error"),
      },
    );
  const any = data.people.length > 0;

  return (
    <>
      <Card aria-labelledby="personal-switches">
        <CardHeader id="personal-switches" title={t("personalAgents.admin.switches")} />
        <SettingRows>
          <SettingRow
            id="personal-enabled"
            title={t("personalAgents.admin.enabled")}
            hint={t("personalAgents.admin.enabledHelp")}
          >
            <Switch
              checked={shown.enabled}
              onCheckedChange={(on) => save({ enabled: on })}
              aria-label={t("personalAgents.admin.enabled")}
            />
          </SettingRow>
          <SettingRow
            id="personal-workspace-key"
            title={t("personalAgents.admin.workspaceKey")}
            hint={t("personalAgents.admin.workspaceKeyHelp")}
          >
            <Switch
              checked={shown.workspaceKey}
              onCheckedChange={(on) => save({ workspaceKey: on })}
              aria-label={t("personalAgents.admin.workspaceKey")}
            />
          </SettingRow>
          {shown.workspaceKey && (
            <SettingRow
              id="personal-budget"
              nested
              title={t("personalAgents.admin.budget")}
              hint={t("personalAgents.admin.budgetHelp")}
            >
              <Select
                size="sm"
                aria-label={t("personalAgents.admin.budget")}
                value={shown.monthlyBudgetUsd === null ? NO_BUDGET : String(shown.monthlyBudgetUsd)}
                onValueChange={(v) => save({ monthlyBudgetUsd: v === NO_BUDGET ? null : Number(v) })}
                options={personalBudgetChoices(data.settings.monthlyBudgetUsd).map((usd) => ({
                  value: usd === null ? NO_BUDGET : String(usd),
                  label: usd === null ? t("personalAgents.admin.noBudget") : formatUsd(i18n.language, usd),
                }))}
              />
            </SettingRow>
          )}
          <SettingRow
            id="personal-cap"
            title={t("personalAgents.admin.perPerson")}
            hint={t("personalAgents.admin.perPersonHelp")}
          >
            <Select
              size="sm"
              aria-label={t("personalAgents.admin.perPerson")}
              value={String(shown.perPerson ?? data.limits.perPerson)}
              onValueChange={(v) => save({ perPerson: Number(v) === data.limits.perPerson ? null : Number(v) })}
              options={personalCapChoices(data.limits.perPerson, data.settings.perPerson).map((n) => ({
                value: String(n),
                label: String(n),
              }))}
            />
          </SettingRow>
        </SettingRows>
      </Card>

      {!any ? (
        <EmptyState size="panel" icon="agent" title={t("personalAgents.admin.emptyTitle")}>
          {t("personalAgents.admin.empty")}
        </EmptyState>
      ) : (
        <>
          <SearchField
            size="sm"
            aria-label={t("personalAgents.admin.search")}
            placeholder={t("personalAgents.admin.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onClear={() => setQuery("")}
            clearLabel={t("filters.clearSearch")}
          />
          {groups.length === 0 && <p className="page__note">{t("personalAgents.admin.noMatch", { query })}</p>}
          {groups.map(({ person, agents }) => (
            <Card key={person.userId} aria-labelledby={`personal-${person.userId}`}>
              <CardHeader
                id={`personal-${person.userId}`}
                title={person.name}
                subtitle={personalUsageLine(t, i18n.language, person, data.settings)}
              />
              {agents.length > 0 ? (
                <SettingRows>
                  {agents.map((a) => (
                    <SettingRow
                      key={a.id}
                      id={`personal-agent-${a.id}`}
                      lead={<AgentAvatar agentId={a.id} name={a.name} size="sm" />}
                      title={a.name}
                      sub={`@${a.handle} · ${personalAgentFacts(t, i18n.language, a)}`}
                      status={personalStatusText(t, a, nameOf) ?? undefined}
                    >
                      <MoreMenu label={t("personalAgents.admin.actions", { name: a.name })}>
                        <MenuItem
                          icon={a.hold ? "play" : "pause"}
                          disabled={actions.hold.isPending}
                          onSelect={() => hold(a, !a.hold)}
                        >
                          {a.hold ? t("personalAgents.release") : t("personalAgents.pause")}
                        </MenuItem>
                        <MenuItem icon="trash" danger onSelect={() => setDeleting(a)}>
                          {t("agentPage.delete.button")}
                        </MenuItem>
                      </MoreMenu>
                    </SettingRow>
                  ))}
                </SettingRows>
              ) : (
                <CardFooter>{t("personalAgents.admin.noneLive")}</CardFooter>
              )}
            </Card>
          ))}
          <p className="page__note">
            {t("personalAgents.admin.usageNote", { date: utcDay(i18n.language, data.since) })}
          </p>
        </>
      )}
      <Dialog
        open={deleting !== null}
        onOpenChange={(o) => !o && !actions.remove.isPending && setDeleting(null)}
        title={t("personalAgents.admin.deleteTitle", { name: deleting?.name ?? "" })}
        description={t("personalAgents.admin.deleteText", { owner: deleting?.ownerName ?? "" })}
        closeLabel={t("common.close")}
        size="sm"
      >
        <DialogFooter>
          <Button onClick={() => setDeleting(null)} disabled={actions.remove.isPending}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            loading={actions.remove.isPending}
            disabled={actions.remove.isPending}
            onClick={() => {
              if (!deleting) return;
              actions.remove.mutate(deleting.id, {
                onSuccess: () => {
                  setDeleting(null);
                  toast.show(t("personalAgents.admin.deleted"));
                },
                onError: (err) => toast.show(errorText(t, err), "error"),
              });
            }}
          >
            {t("agentPage.delete.button")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
