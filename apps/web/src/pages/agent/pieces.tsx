import type { Channel, Run } from "@agenteschat/client";
import { useChannels, useDms } from "@agenteschat/client";
import { isPersonalAgent } from "@agenteschat/client/lib/personal-agents";
import { keeperKey } from "@agenteschat/client/lib/personal-view";
import { modeKey } from "@agenteschat/client/lib/workspace-mode";
import { Button, Chip, EmptyState, Icon } from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WorkingFace } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useOverflows } from "@/hooks/useOverflows";
import { useKeeperName } from "@/hooks/usePersonalView";
import type { Field } from "@/lib/agent-edit";
import { useAgentEdit } from "./context";

/**
 * Who edits here, for those who can't edit everything: members read; who edits how it works (its "Quem pode editar",
 * ADR 0085 addendum of 2026-11-17) changes its instructions, role and skills; the owner (responsável) those too, and
 * the look, audience and computer. Giving it more (what it may use) stays admins'.
 * `field`: only when that part is read-only for the viewer.
 * A personal workspace names who runs it instead of "admins" (`keeperKey`, ADR 0159).
 */
export function ReadOnlyNote({ field }: { field?: Field }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const keeper = useKeeperName();
  const { viewer, g, ownerLabel, can, agent } = useAgentEdit();
  if (viewer === "admin") return null;
  if (field && can(field)) return null;
  // A personal agent (ADR 0283 §2): its owner changes what it may; anyone else, admins included, only reads.
  if (isPersonalAgent(agent)) {
    if (viewer === "owner") return null;
    return (
      <p className="agp-readonly ac-iconline">
        <Icon name="lock" size={16} />
        <span>{t("errors.personalAgent.ownerOnly")}</span>
      </p>
    );
  }
  if (viewer === "editor") {
    if (field !== "levels") return null;
    return (
      <p className="agp-readonly ac-iconline">
        <Icon name="info" size={16} />
        <span>{t(keeperKey(org, keeper, "agentPage.readOnly.ownerAccess"), { keeper })}</span>
      </p>
    );
  }
  if (viewer === "owner") {
    if (field && field !== "levels") return null;
    return (
      <p className="agp-readonly ac-iconline">
        <Icon name="person" size={16} />
        <span>
          {field === "levels"
            ? t(keeperKey(org, keeper, "agentPage.readOnly.ownerAccess"), { keeper })
            : t(keeperKey(org, keeper, "agentPage.readOnly.owner"), { ...g, keeper })}
        </span>
      </p>
    );
  }
  return (
    <p className="agp-readonly ac-iconline">
      <Icon name="info" size={16} />
      <span>
        {ownerLabel
          ? t(modeKey(org, "agentPage.readOnly.memberOwner"), { ...g, owner: ownerLabel })
          : t(keeperKey(org, keeper, "agentPage.readOnly.member"), { ...g, keeper })}
      </span>
    </p>
  );
}

/** "#eng", "Mensagem direta" or nothing. */
export function runWhere(t: TFunction, run: Pick<Run, "channelId">, channels: Channel[]) {
  const c = channels.find((x) => x.id === run.channelId);
  return c ? `#${c.name}` : t("agentPage.activity.direct");
}

export function RunIcon({ run }: { run: Pick<Run, "status"> }) {
  const failed = run.status === "failed";
  const waiting = run.status === "waiting_approval" || run.status === "waiting_input";
  return (
    <span className="agp-ib" data-tone={failed ? "bad" : waiting ? "warn" : undefined}>
      <Icon name={failed ? "alert" : waiting ? "lock" : "check"} size={14} />
    </span>
  );
}

/** The run's state as a chip (icon and word): running, its agent's small face at work leads it (ADR 0084 §26). */
export function RunChip({ run }: { run: Pick<Run, "status"> & { agentId?: Run["agentId"] } }) {
  const { t } = useTranslation();
  if (run.status === "failed") return <Chip icon="alert">{t("agentPage.activity.failed")}</Chip>;
  if (run.status === "waiting_approval" || run.status === "waiting_input")
    return (
      <Chip icon="lock" tone="waiting">
        {t("agentPage.activity.waiting")}
      </Chip>
    );
  if (run.status === "running" || run.status === "queued")
    return (
      <Chip icon="spinner" lead={run.agentId ? <WorkingFace agentId={run.agentId} /> : undefined}>
        {t("agentPage.activity.running")}
      </Chip>
    );
  if (run.status === "canceled") return <Chip icon="stop">{t("agentPage.activity.canceled")}</Chip>;
  return <Chip icon="check">{t("agentPage.activity.done")}</Chip>;
}

/** Channels the viewer can pick for the agent: every channel they see, without DMs. */
export function useVisibleChannels() {
  const { org } = useOrg();
  const channels = useChannels(org.id);
  const dms = useDms(org.id);
  const dmIds = new Set((dms.data ?? []).map((d) => d.channelId));
  return {
    list: (channels.data ?? []).filter((c) => !dmIds.has(c.id)),
    ready: channels.isSuccess && !dms.isPending,
  };
}

/** An agent that isn't there (or that this person may not open), on its page and its memory's: what happened, and Team. */
export function AgentNotFound() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <EmptyState
      icon="agent"
      actions={
        <Button asChild>
          <Link to="/org/$orgId/team" params={{ orgId: org.id }}>
            {t("agent.notFoundTeam")}
          </Link>
        </Button>
      }
    >
      {t("agent.notFound")}
    </EmptyState>
  );
}

/**
 * The @handle and role under an agent's name: two lines at most (a long role took a phone's first screen), with
 * "Ver mais" when that cuts it, which shows it whole in place.
 */
export function HandleLine({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const box = useRef<HTMLSpanElement>(null);
  const [whole, setWhole] = useState(false);
  const cut = useOverflows(box, !whole) && !whole;
  return (
    <>
      <span ref={box} className="agp-handle" data-whole={whole || undefined}>
        {children}
      </span>
      {cut && (
        <Button variant="link" className="agp-handle__more" onClick={() => setWhole(true)}>
          {t("channel.long.more")}
        </Button>
      )}
    </>
  );
}
