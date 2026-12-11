import { type AppNotification, type Machine, useMachines, useMe } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { usualConnectionRight } from "@agenteschat/client/lib/machines";
import { noInternetBack, noInternetOf } from "@agenteschat/client/lib/message-body";
import { can } from "@agenteschat/client/lib/permissions";
import { Button } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import { useUpdateComputer } from "@/components/devices/queries";
import { useOrg } from "@/components/org-context";
import { RequestDone } from "@/components/RequestCard";
import { useToast } from "@/lib/toast";

/**
 * "Use the usual connection" (ADR 0237, amendment 2026-12-10): turns "use only this computer's internet" off on the
 * computer the workspace's agents borrow from, at once, with a toast. Shown only to whom the server lets do it (its
 * owner, who configures the workspace); Undo only for its owner, the one person who may turn it on again.
 */
export function UsualConnectionButton({ lent }: { lent: NonNullable<Machine["egressOffline"]> }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const me = useMe().data?.user.id;
  const update = useUpdateComputer(org.id);
  const toast = useToast();
  const right = usualConnectionRight(lent, me, can(org, "configure"));
  if (!right.may) return null;
  const fail = (err: unknown) => toast.show(errorText(t, err), "error");
  const off = () =>
    update.mutate(
      { id: lent.machineId, internetOnly: false },
      {
        onSuccess: () =>
          right.undo
            ? toast.show(t("chat.noInternet.usedUsual"), "success", {
                label: t("chat.noInternet.undo"),
                run: () => update.mutate({ id: lent.machineId, internetOnly: true }, { onError: fail }),
              })
            : toast.show(
                t("chat.noInternet.usedUsual"),
                "success",
                undefined,
                // Whose it is unknown (they left): nobody to name.
                lent.userName
                  ? t("chat.noInternet.ownerTurnsOn", { owner: lent.userName, computer: lent.name })
                  : undefined,
              ),
        onError: fail,
      },
    );
  return (
    <Button size="sm" loading={update.isPending} disabled={update.isPending} onClick={off}>
      {t("chat.noInternet.useUsual")}
    </Button>
  );
}

/**
 * Under an agent's no-internet line: once a turn went through, the ended card ("Back online · 15:17"); while a lent
 * cause still holds it, the way out for who may use it. Its words above never change.
 */
export function NoInternetFoot({ meta }: { meta: Record<string, unknown> }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const line = noInternetOf(meta);
  const lent = line && !line.backAt && (line.cause === "lent_offline" || line.cause === "lent_stalled");
  const machines = useMachines(org.id, Boolean(lent));
  if (!line) return null;
  const back = noInternetBack(t, line, i18n.language);
  if (back)
    return (
      <RequestDone done label={back}>
        {back}
      </RequestDone>
    );
  // Still cut off now, as the workspace's computer says: a line from an outage that is over offers nothing.
  const cut = lent
    ? machines.data?.find((m) => m.kind === "managed" && m.egressOffline?.machineId === line.computerId)?.egressOffline
    : null;
  return cut ? (
    <div className="ac-acts">
      <UsualConnectionButton lent={cut} />
    </div>
  ) : null;
}

/** The inbox's "agents have no internet" for a lent cause: the same way out, while that computer still carries nothing. */
export function NoInternetNoticeActions({ n }: { n: AppNotification }) {
  const { org } = useOrg();
  const lent = n.kind === "agents_no_internet" && !n.doneAt && n.latest.reason?.startsWith("lent_");
  const machines = useMachines(org.id, Boolean(lent));
  const cut = lent
    ? machines.data?.find((m) => m.kind === "managed" && m.egressOffline?.machineId === n.source.machineId)
        ?.egressOffline
    : null;
  return cut ? (
    <div className="ac-acts">
      <UsualConnectionButton lent={cut} />
    </div>
  ) : null;
}
