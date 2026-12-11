import { useRoutineAction, useRoutines } from "@agenteschat/client";
import {
  connectRoutineAgents,
  connectRoutineFound,
  connectRoutineName,
  connectRoutineOf,
  suggestedAgent,
  todayYmd,
} from "@agenteschat/client/lib/connect-routines";
import type { ConnectedItem } from "@agenteschat/client/lib/connected";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { GroupedRow, useToast } from "@/ui";
import { fromApiRule, ruleSentence } from "../routines/rule";
import { useDirectory, useOrgId } from "../shared/hooks";
import { errorHaptic } from "../shared/parts";
import { useStartConnectRoutine } from "./connect";

/**
 * The routine the app brought (ADR 0242), as a row of its connection's screen: who runs it and when, with its switch.
 * Made when connecting, the switch pauses and resumes it; removed since (or never made), switching it on makes it
 * again with its first agent and time, as connecting does. Waiting on the routines, the row keeps its place.
 */
export function RoutineRow({ item }: { item: ConnectedItem }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const dir = useDirectory();
  const routines = useRoutines(orgId);
  const action = useRoutineAction(orgId);
  const start = useStartConnectRoutine();
  const [starting, setStarting] = useState(false);
  const found = connectRoutineOf(item.def?.id);
  if (!found) return null;
  const name = connectRoutineName(t, found);
  if (!routines.data || dir.loading) {
    return (
      <GroupedRow icon="clock" label={name} sub={t("connectFlow.routine.preparing")} media toggle={false} disabled />
    );
  }
  const made = connectRoutineFound(t, found, routines.data);
  const agentName = (id: string) => dir.agentById.get(id)?.name ?? "";
  const suggested = suggestedAgent(connectRoutineAgents(dir.agents));
  const rule = made?.trigger.type === "schedule" ? made.trigger.rule : null;
  const when = rule ? ruleSentence(t, i18n.language, fromApiRule(rule, todayYmd()), new Date(), false) : null;
  const line = made
    ? when
      ? t("connectorUse.routineWhen", {
          agent: agentName(made.agentId),
          when,
        })
      : agentName(made.agentId)
    : suggested
      ? t(`connectFlow.routine.${found.template}`, { name: suggested.name })
      : t("connectFlow.routine.noAgent");
  const on = made ? made.active : starting;
  const flip = () => {
    if (made) return action.mutate({ type: "active", id: made.id, active: !made.active });
    setStarting(true);
    void start(item).then((done) => {
      setStarting(false);
      if (done) return;
      errorHaptic();
      toast({ title: t("connectFlow.routine.notCreated"), icon: "x" });
    });
  };
  return (
    <GroupedRow
      icon="clock"
      label={name}
      sub={line}
      subLines={3}
      media
      toggle={on}
      disabled={action.isPending || starting || (!made && !suggested)}
      onPress={flip}
    />
  );
}
