import { useExternalAgents } from "@agenteschat/client";
import { hidesAgentPage } from "@agenteschat/client/lib/agent-facts";
import { audienceSummary } from "@agenteschat/client/lib/audience";
import { externalReach } from "@agenteschat/client/lib/external-agents";
import { isPersonalAgent } from "@agenteschat/client/lib/personal-agents";
import { brand } from "@agenteschat/i18n/brand";
import { Button, Card, Chip, Dialog, DialogBody, Input, Segmented, SettingNote } from "@agenteschat/ui";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { AgentAvatar } from "../AgentAvatar";
import { ExternalAgentsSection } from "../ExternalAgents";
import { LoadingList } from "../Loading";
import { useOrg } from "../org-context";
import "./hub.css";

export function Directory({ onClose, onNew }: { onClose: () => void; onNew: () => void }) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const dir = useDirectory(org.id);
  const list = useExternalAgents(org.id);
  const navigate = useNavigate();
  const [q, query] = useState("");
  const [filter, set] = useState("all");
  const agents = [...dir.ownAgents, ...dir.agents.filter((a) => !isPersonalAgent(a))].filter(
    (a) =>
      !a.former &&
      !hidesAgentPage(a) &&
      (filter === "all" || isPersonalAgent(a) === (filter === "mine")) &&
      `${a.name} ${a.handle} ${a.role}`.toLowerCase().includes(q.trim().toLowerCase()),
  );
  return (
    <Dialog
      open
      size="lg"
      title={t("shell.agents")}
      closeLabel={t("common.close")}
      onOpenChange={(v) => !v && onClose()}
    >
      <DialogBody className="hub-stack">
        <div className="hub-row">
          <div className="hub-grow">
            <Input
              aria-label={t("agentPicker.search")}
              placeholder={t("agentPicker.search")}
              value={q}
              onChange={(e) => query(e.target.value)}
            />
          </div>
          {!org.deletion && (
            <Button icon="plus" variant="primary" onClick={onNew}>
              {t("sidebarAgents.newAgent")}
            </Button>
          )}
        </div>
        <Segmented
          label={t("shell.agents")}
          value={filter}
          onValueChange={set}
          options={(["all", "mine", "shared"] as const).map((value) => ({ value, label: t(`agentHubWeb.${value}`) }))}
        />
        {dir.loading ? (
          <LoadingList count={3} />
        ) : !agents.length ? (
          <SettingNote icon="info">{t("agentPicker.empty", { q })}</SettingNote>
        ) : (
          agents.map((a) => {
            const x = list.data?.externalAgents.find((x) => x.agent.id === a.id);
            const problem =
              x && (externalReach(x) === "failing" || x.subscriptions.some((s) => s.lastError) || x.webhook?.lastError);
            return (
              <Card key={a.id} className="hub-row">
                <AgentAvatar agentId={a.id} name={a.name} size="md" />
                <div className="hub-grow">
                  <strong>{a.name}</strong> <span className="small muted">@{a.handle}</span>
                  <div className="small muted">
                    {dir.ownerName(a) ?? t("newAgent.noOwnerOption")} ·{" "}
                    {isPersonalAgent(a)
                      ? t("agentHubWeb.mine")
                      : audienceSummary(t, a, (id) => dir.memberById.get(id)?.name, dir.roleName)}
                  </div>
                </div>
                <Chip>
                  {problem
                    ? t("agentHubWeb.attention")
                    : x?.webhook
                      ? t("agentHubWeb.webhook")
                      : x?.subscriptions.some((s) => s.active && s.verified)
                        ? t("agentHubWeb.mcp_events")
                        : a.external
                          ? t("agentHubWeb.external")
                          : brand.name}
                </Chip>
                <Button
                  size="sm"
                  onClick={() => {
                    onClose();
                    void navigate({ to: "/org/$orgId/agents/$agentId", params: { orgId: org.id, agentId: a.id } });
                  }}
                >
                  {t("agentHubWeb.open")}
                </Button>
              </Card>
            );
          })
        )}
      </DialogBody>
    </Dialog>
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
