import { type Machine, type Message, useMachines } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { usualConnectionRight } from "@agenteschat/client/lib/machines";
import { noInternetBack, noInternetOf } from "@agenteschat/client/lib/message-body";
import { can } from "@agenteschat/client/lib/permissions";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { Button, GroupedRow, useToast } from "@/ui";
import { AskDone } from "../chat/asks";
import { useDeviceMutation } from "../devices/queries";
import { useMeId, useOrgId } from "../shared/hooks";

type Lent = NonNullable<Machine["egressOffline"]>;

/**
 * "Use the usual connection" (ADR 0237, amendment 2026-12-10), as the web has it: turns "use only this computer's
 * internet" off at once, a toast with Desfazer for its owner alone (the one person who may turn it on again), and for
 * an admin the toast says who can. `may` is false for anyone the server would refuse.
 */
export function useUsualConnection(lent: Lent | null | undefined) {
  const { t } = useTranslation();
  const toast = useToast();
  const { org } = useOrg();
  const right = usualConnectionRight(lent, useMeId(), can(org, "configure"));
  const update = useDeviceMutation((api, orgId, input: { id: string; only: boolean }) =>
    api.devices.updateComputer(orgId, input.id, { internetOnly: input.only }),
  );
  const fail = (err: unknown) => toast({ title: errorText(t, err), icon: "x" });
  const press = () => {
    if (!lent) return;
    update.mutate(
      { id: lent.machineId, only: false },
      {
        onSuccess: () =>
          toast(
            right.undo
              ? {
                  title: t("chat.noInternet.usedUsual"),
                  action: {
                    label: t("chat.noInternet.undo"),
                    onPress: () => update.mutate({ id: lent.machineId, only: true }, { onError: fail }),
                  },
                }
              : {
                  title: t("chat.noInternet.usedUsual"),
                  // Whose it is unknown (they left): nobody to name.
                  ...(lent.userName
                    ? { subtitle: t("chat.noInternet.ownerTurnsOn", { owner: lent.userName, computer: lent.name }) }
                    : {}),
                },
          ),
        onError: fail,
      },
    );
  };
  return { may: Boolean(lent) && right.may, press, pending: update.isPending };
}

/** The workspace's computer whose agents use only `lenderId`'s internet, while it carries nothing (`egressOffline`). */
export function useLentCut(lenderId: string | null, enabled = true): Lent | null {
  const machines = useMachines(useOrgId(), enabled && Boolean(lenderId));
  return (
    machines.data?.find((m) => m.kind === "managed" && m.egressOffline?.machineId === lenderId)?.egressOffline ?? null
  );
}

/**
 * Under an agent's no-internet line: the ended card ("Internet de volta · 15:17") once a turn went through; while a
 * lent cause still holds it, the way out for who may use it. Its words above never change.
 */
export function NoInternetFoot({ message }: { message: Pick<Message, "meta"> }) {
  const { t, i18n } = useTranslation();
  const line = noInternetOf(message.meta);
  const lent = Boolean(line && !line.backAt && (line.cause === "lent_offline" || line.cause === "lent_stalled"));
  const cut = useLentCut(line?.computerId ?? null, lent);
  const usual = useUsualConnection(lent ? cut : null);
  if (!line) return null;
  const back = noInternetBack(t, line, i18n.language);
  if (back) return <AskDone done words={back} />;
  return usual.may ? (
    <Button
      variant="secondary"
      size="ask"
      wide
      label={t("chat.noInternet.useUsual")}
      loading={usual.pending}
      disabled={usual.pending}
      onPress={usual.press}
    />
  ) : null;
}

/** The workspace computer's page: "Use the usual connection" as a row, for who may use it. */
export function UsualConnectionRow({ lent }: { lent: Lent }) {
  const { t } = useTranslation();
  const usual = useUsualConnection(lent);
  return usual.may ? (
    <GroupedRow label={t("chat.noInternet.useUsual")} accent disabled={usual.pending} onPress={usual.press} />
  ) : null;
}
