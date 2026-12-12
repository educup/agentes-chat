import { useAllAgents, useExternalAgents } from "@agenteschat/client";
import { hidesAgentPage } from "@agenteschat/client/lib/agent-facts";
import { audienceSummary, managesAgent, seesDetails } from "@agenteschat/client/lib/audience";
import { externalReach } from "@agenteschat/client/lib/external-agents";
import { isPersonalAgent } from "@agenteschat/client/lib/personal-agents";
import { isRightHand } from "@agenteschat/client/lib/right-hand";
import { brand } from "@agenteschat/i18n/brand";
import {
  Button,
  Card,
  Chip,
  Dialog,
  DialogBody,
  EmptyState,
  Icon,
  List,
  PageHeader,
  SearchField,
  Segmented,
  Toolbar,
} from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { AgentAvatar } from "../AgentAvatar";
import { ExternalAgentsSection } from "../ExternalAgents";
import { ErrorState, LoadingList } from "../Loading";
import { useNewAgent } from "../new-agent/new-agent-context";
import { useOrg } from "../org-context";
import "./hub.css";
import "./directory.css";

export function Directory() {
  const { org } = useOrg();
  const { t } = useTranslation();
  const dir = useDirectory(org.id);
  const all = useAllAgents(org.id);
  const list = useExternalAgents(org.id);
  const connections = new Map(list.data?.externalAgents.map((x) => [x.agent.id, x]));
  const start = useNewAgent();
  const [q, query] = useState("");
  const [filter, set] = useState("all");
  // Other people's personal agents may appear in mentions, but never in this directory.
  const agents = [...dir.ownAgents, ...dir.agents.filter((a) => !isPersonalAgent(a))].filter(
    (a) => !a.former && !hidesAgentPage(a),
  );
  const mine = agents.filter(isPersonalAgent).length;
  const needle = q.trim().toLocaleLowerCase();
  const shown = agents.filter(
    (a) =>
      (filter === "all" || isPersonalAgent(a) === (filter === "mine")) &&
      [a.name, `@${a.handle}`, a.role, dir.ownerName(a)].join(" ").toLocaleLowerCase().includes(needle),
  );
  return (
    <div className="page page--list agent-directory">
      <PageHeader
        title={t("shell.agents")}
        meta={t("agentHubWeb.directoryIntro")}
        actions={
          !org.deletion &&
          start && (
            <Button icon="plus" variant="primary" onClick={() => start.open()}>
              {t("sidebarAgents.newAgent")}
            </Button>
          )
        }
      >
        <Toolbar
          search={
            <SearchField
              aria-label={t("agentPicker.search")}
              placeholder={t("agentPicker.search")}
              value={q}
              onChange={(e) => query(e.target.value)}
              onClear={() => query("")}
              clearLabel={t("filters.clearSearch")}
            />
          }
        >
          <Segmented
            label={t("shell.agents")}
            value={filter}
            onValueChange={set}
            options={[
              { value: "all", label: t("agentHubWeb.all"), hint: agents.length },
              { value: "mine", label: t("agentHubWeb.personalFilter"), hint: mine },
              { value: "shared", label: t("agentHubWeb.sharedFilter"), hint: agents.length - mine },
            ]}
          />
        </Toolbar>
      </PageHeader>
      {all.isError && !all.data ? (
        <ErrorState error={all.error} onRetry={() => void all.refetch()} />
      ) : dir.loading ? (
        <LoadingList count={3} />
      ) : !shown.length ? (
        <EmptyState
          size="panel"
          title={needle ? t("agentPicker.empty", { q }) : t("agentHubWeb.emptyDirectory")}
          actions={
            (needle || filter !== "all") && (
              <Button
                onClick={() => {
                  set("all");
                  query("");
                }}
              >
                {t("agentHubWeb.resetSearch")}
              </Button>
            )
          }
        />
      ) : (
        <List aria-label={t("shell.agents")}>
          {shown.map((a) => {
            const x = connections.get(a.id);
            const problem =
              x && (externalReach(x) === "failing" || x.subscriptions.some((s) => s.lastError) || x.webhook?.lastError);
            const owner = dir.ownerName(a);
            const personal = isPersonalAgent(a);
            const audience = personal
              ? t("agentHubWeb.onlyYou")
              : audienceSummary(t, a, (id) => dir.memberById.get(id)?.name, dir.roleName);
            const params = { orgId: org.id, agentId: a.id };
            const delivery =
              x && !x.tokenHint && !x.connections.length && !x.webhook && !x.subscriptions.length
                ? t("externalAgents.facts.notConnected")
                : x?.webhook
                  ? t("agentHubWeb.webhook")
                  : x?.subscriptions.some((s) => s.active && s.verified)
                    ? t("agentHubWeb.mcp_events")
                    : x
                      ? t("agentHubWeb.poll")
                      : null;
            return (
              <div key={a.id} className="ac-list__row">
                <div className="agent-directory__entry">
                  <Link
                    className="agent-directory__profile ac-faceline"
                    to="/org/$orgId/agents/$agentId"
                    params={params}
                  >
                    <AgentAvatar agentId={a.id} name={a.name} size="md" />
                    <span className="agent-directory__copy">
                      <span className="ac-captop">
                        <strong>{a.name}</strong> <span className="small muted">@{a.handle}</span>
                      </span>
                      {a.role && <span className="small muted">{a.role}</span>}
                    </span>
                  </Link>
                  <div className="agent-directory__copy small">
                    <span className="ac-iconline">
                      <Icon name={personal ? "lock" : "members"} size={14} />
                      <span>
                        <span className="ac-visually-hidden">{t("agentHubWeb.accessLabel")} </span>
                        {audience}
                      </span>
                    </span>
                    <span className="muted">
                      {owner ? t("members.ownerLine", { name: owner }) : t("members.noOwner")}
                    </span>
                  </div>
                  <div className="agent-directory__copy small">
                    <span className="ac-iconline">
                      <Icon name={a.external ? "plug" : "agent"} size={14} />
                      <span>
                        <span className="ac-visually-hidden">{t("agentHubWeb.runsIn")} </span>
                        {a.external ? t("agentHubWeb.external") : brand.name}
                      </span>
                    </span>
                    {problem ? (
                      <Chip tone="waiting" icon="alert">
                        {t("agentHubWeb.attention")}
                      </Chip>
                    ) : (
                      delivery && <span className="muted">{delivery}</span>
                    )}
                  </div>
                  <div className="agent-directory__actions">
                    {!isRightHand(a) && seesDetails(a) && (personal || managesAgent(a)) && (
                      <Button asChild size="sm" icon="bolt">
                        <Link
                          to="/org/$orgId/agents/$agentId"
                          params={params}
                          search={{ tab: a.external ? "tools" : "access" }}
                        >
                          {t("agentHubWeb.tools")}
                        </Link>
                      </Button>
                    )}
                    <Button asChild size="sm" variant="ghost">
                      <Link to="/org/$orgId/agents/$agentId" params={params}>
                        {t("agentHubWeb.open")}
                        <Icon name="chevronRight" size={14} />
                      </Link>
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </List>
      )}
    </div>
  );
}

export function Start({
  onClose,
  onCreate,
  canCreate,
}: {
  onClose: () => void;
  onCreate: () => void;
  canCreate: boolean;
}) {
  const { t } = useTranslation();
  const [external, set] = useState(!canCreate);
  if (external) return <ExternalAgentsSection start onDone={onClose} />;
  return (
    <Dialog
      open
      title={t("sidebarAgents.newAgent")}
      closeLabel={t("common.close")}
      onOpenChange={(v) => !v && onClose()}
    >
      <DialogBody className="hub-stack">
        <Card className="hub-stack">
          <Button icon="plus" variant="primary" onClick={onCreate}>
            {t("agentHubWeb.create", { productName: brand.name })}
          </Button>
          <span className="small muted">{t("agentHubWeb.createHelp")}</span>
        </Card>
        <Card className="hub-stack">
          <Button icon="plug" onClick={() => set(true)}>
            {t("agentHubWeb.connect")}
          </Button>
          <span className="small muted">{t("agentHubWeb.connectHelp")}</span>
        </Card>
      </DialogBody>
    </Dialog>
  );
}
